import { describe, it, expect, vi } from 'vitest';
vi.mock('../db/pool.js', () => ({ pool: { query: vi.fn() } }));
import { createOcrQuotaGate, geminiOcrCooldownUntil, ocrDeferred, ocrRetryAfterMs, runGeminiOcrWithFallback } from '../services/ocr-quota.service.js';

function harness() {
  let time = 1000000000;
  let state = {};
  const store = {
    async acquire(owner, busyUntil, now) {
      if ((state.until || 0) > now || (state.busyUntil || 0) > now) return null;
      state = { ...state, owner, busyUntil };
      return { ...state };
    },
    async get() { return { ...state }; },
    async finish(owner, value) { if (state.owner === owner) state = { ...value }; }
  };
  return { store, gate: () => createOcrQuotaGate({ store, now: () => time }), advance: ms => { time += ms; }, state: () => state };
}

describe('shared OCR quota', () => {
  it('uses the fallback after a 429 and keeps the primary cooldown after fallback success', async () => {
    const primary = harness();
    const secondary = harness();
    const work = vi.fn(key => {
      if (key === 'primary') throw ocrDeferred('OCR_RATE_LIMITED', 1200000, '429');
      return 'accepted';
    });
    const route = () => runGeminiOcrWithFallback({ primaryKey: 'primary',
      primaryGate: primary.gate(), fallbacks: [{ key: 'secondary', gate: secondary.gate() }], totalMs: 80000, minMs: 5000 }, work);
    await expect(route()).resolves.toBe('accepted');
    expect(primary.state().count).toBe(1);
    expect(secondary.state().count).toBe(0);
    await expect(route()).rejects.toMatchObject({ code: 'OCR_BUSY' });
    expect(work.mock.calls.map(([key]) => key)).toEqual(['primary', 'secondary']);
    secondary.advance(15001);
    await expect(route()).resolves.toBe('accepted');
    expect(work.mock.calls.map(([key]) => key)).toEqual(['primary', 'secondary', 'secondary']);
  });

  it('keeps fallback off for duplicate keys, a busy primary, or an exhausted total budget', async () => {
    let time = 100000;
    const failed = code => ({ run: vi.fn(async () => { throw ocrDeferred(code, 15000, code); }) });
    const secondary = { run: vi.fn() };
    const opts = { primaryKey: 'primary', fallbacks: [{ key: 'secondary', gate: secondary }],
      totalMs: 10000, minMs: 5000, now: () => time };
    const work = vi.fn();
    await expect(runGeminiOcrWithFallback({ ...opts, primaryGate: failed('OCR_BUSY') }, work)).rejects.toMatchObject({ code: 'OCR_BUSY' });
    await expect(runGeminiOcrWithFallback({ ...opts, primaryGate: failed('OCR_RATE_LIMITED'), fallbacks: [{ key: 'primary', gate: secondary }] }, work))
      .rejects.toMatchObject({ code: 'OCR_RATE_LIMITED' });
    const slow = { run: async () => { time += 7000; throw ocrDeferred('OCR_RATE_LIMITED', 15000, '429'); } };
    await expect(runGeminiOcrWithFallback({ ...opts, primaryGate: slow }, work)).rejects.toMatchObject({ code: 'OCR_RATE_LIMITED' });
    expect(secondary.run).not.toHaveBeenCalled();
  });

  it('lets backfill continue when a configured fallback is available', async () => {
    const secondary = 'gemini_ocr_quota_secondary';
    const third = 'gemini_ocr_quota_third';
    const cooldowns = { gemini_ocr_quota: 2000, [secondary]: 1100, [third]: 3000 };
    const db = { query: vi.fn(async (_sql, [key]) => ({ rows: [{ value: { until: cooldowns[key] } }] })) };
    await expect(geminiOcrCooldownUntil(db, { fallbackSlots: [], now: 1000 })).resolves.toBe(2000);
    await expect(geminiOcrCooldownUntil(db, { fallbackSlots: [secondary, third], now: 1000 })).resolves.toBe(1100);
    await expect(geminiOcrCooldownUntil(db, { fallbackSlots: [secondary, third], now: 1500 })).resolves.toBe(0);
    expect(db.query.mock.calls.map(([, [key]]) => key)).toContain(third);
  });

  it('uses the third project when the first is throttled and the second is being paced', async () => {
    const busy = code => ({ run: async () => { throw ocrDeferred(code, 60000, code); } });
    const third = harness();
    const work = vi.fn(key => key === 'third' ? 'accepted' : null);
    await expect(runGeminiOcrWithFallback({ primaryKey: 'primary', primaryGate: busy('OCR_RATE_LIMITED'),
      fallbacks: [{ key: 'secondary', gate: busy('OCR_BUSY') }, { key: 'third', gate: third.gate() }],
      totalMs: 80000, minMs: 5000 }, work)).resolves.toBe('accepted');
    expect(work.mock.calls.map(([key]) => key)).toEqual(['third']);
  });
  it('two processes cannot OCR together; a replacement process observes the persisted pacing window', async () => {
    const h = harness();
    let release;
    let started;
    const entered = new Promise(r => { started = r; });
    const work = h.gate().run(80000, async () => { started(); return new Promise(r => { release = r; }); });
    await entered;
    const other = vi.fn();
    await expect(h.gate().run(80000, other)).rejects.toMatchObject({ code: 'OCR_BUSY' });
    expect(other).not.toHaveBeenCalled();
    release('text');
    await work;
    await expect(h.gate().run(80000, other)).rejects.toMatchObject({ code: 'OCR_BUSY' });
    h.advance(15001);
    await h.gate().run(80000, other);
    expect(other).toHaveBeenCalledTimes(1);
  });

  it('429 persists a cooldown across processes, then escalates a repeated quota failure', async () => {
    const h = harness();
    const limited = () => { throw ocrDeferred('OCR_RATE_LIMITED', 1200000, '429'); };
    await expect(h.gate().run(80000, limited)).rejects.toMatchObject({ retryAfterMs: 1200000 });
    await expect(h.gate().run(80000, vi.fn())).rejects.toMatchObject({ code: 'OCR_RATE_LIMITED', retryAfterMs: 1200000 });
    h.advance(1200001);
    await expect(h.gate().run(80000, limited)).rejects.toMatchObject({ retryAfterMs: 1800000 });
    expect(h.state().count).toBe(2);
  });

  it('a successful accepted transcription clears escalation; a null response does not', async () => {
    const h = harness();
    await expect(h.gate().run(80, () => { throw ocrDeferred('OCR_RATE_LIMITED', 1000, '429'); })).rejects.toThrow();
    h.advance(600001);
    await h.gate().run(80, () => null);
    expect(h.state().count).toBe(1);
    h.advance(15001);
    await h.gate().run(80, () => 'accepted');
    expect(h.state().count).toBe(0);
  });

  it('a crashed process lease expires and its late release cannot unlock its replacement', async () => {
    const h = harness();
    let release;
    let started;
    const entered = new Promise(r => { started = r; });
    const work = h.gate().run(80, async () => { started(); return new Promise(r => { release = r; }); });
    await entered;
    h.advance(30081);
    const lease = await h.store.acquire('replacement', 2000000000, 1000030081);
    expect(lease.owner).toBe('replacement');
    release('late result');
    await work;
    expect(h.state().owner).toBe('replacement');
  });

  it('an unavailable shared store defers OCR instead of bursting without protection', async () => {
    const work = vi.fn();
    const gate = createOcrQuotaGate({ store: { acquire: async () => { throw new Error('offline'); } } });
    await expect(gate.run(80000, work)).rejects.toMatchObject({ code: 'OCR_UNAVAILABLE' });
    expect(work).not.toHaveBeenCalled();
  });

  it('honours RetryInfo, Retry-After seconds or dates, choosing the longest valid hint', () => {
    const body = JSON.stringify({ error: { details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '90.5s' }] } });
    expect(ocrRetryAfterMs({ get: () => '60' }, body)).toBe(90500);
    expect(ocrRetryAfterMs({ get: () => '120' }, body)).toBe(120000);
    const now = Date.parse('2026-11-08T00:00:00Z');
    expect(ocrRetryAfterMs({ get: () => 'Sun, 08 Nov 2026 00:02:00 GMT' }, '{}', now)).toBe(120000);
    expect(ocrRetryAfterMs({ get: () => 'invalid' }, 'bad')).toBe(0);
  });
});
