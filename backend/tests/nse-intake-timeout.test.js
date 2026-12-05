/**
 * 2026-12-05, measured on the Oracle scanner: an NSE API request that carries the session cookie is held open ~74 s and then fails,
 * while the same request without the cookie answers in 0.2 s. With no timeout and the cookie always sent, every stock spent ~148 s
 * on NSE and got nothing back, the 150 s scan budget covered one or two of 20 stocks per 5-minute cycle (a full sweep took over an
 * hour), no NSE filing was stored for three weeks, and the run summary still said "NSE fetch errors: 0".
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../db/pool.js', () => ({ pool: { query: vi.fn(async () => ({ rows: [] })) } }));
vi.mock('child_process', async importOriginal => {
  const actual = await importOriginal();
  const execFileSync = vi.fn(() => { throw new Error('curl unavailable in tests'); });
  return { ...actual, default: { ...actual, execFileSync }, execFileSync };
});

const { fetchNseAnnouncements, resetNseCookies } = await import('../services/announcement.service.js');

const nowIso = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
const row = (symbol, n = 1) => ({ symbol, desc: 'Updates', dt: nowIso(), an_dt: nowIso(), sort_date: nowIso(), seq_id: `${symbol}-${n}`,
  attchmntFile: `https://nsearchives.nseindia.com/corporate/${symbol}_051220261200${n}_x.pdf`, attchmntText: 'text' });
const landing = { ok: true, status: 200, headers: { getSetCookie: () => ['nsit=session; Path=/'], get: () => 'nsit=session; Path=/' } };
const answer = body => ({ ok: true, status: 200, headers: { get: () => null }, json: async () => body });
const isApi = url => String(url).includes('/api/');

describe('NSE intake never stalls the scan', () => {
  let calls;
  beforeEach(() => { calls = []; resetNseCookies(); vi.spyOn(console, 'warn').mockImplementation(() => {}); });
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it('every NSE request carries a timeout', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url, opts) => {
      calls.push({ url: String(url), opts });
      return isApi(url) ? answer([row('CCL')]) : landing;
    }));
    await fetchNseAnnouncements('CCL');
    expect(calls.length).toBeGreaterThan(1);
    for (const c of calls) expect(c.opts?.signal).toBeInstanceOf(AbortSignal);
  });

  it('a request with the session cookie that hangs is retried without it, and the cookie is not sent again for a while', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url, opts) => {
      calls.push({ url: String(url), cookie: opts?.headers?.Cookie || '' });
      if (!isApi(url)) return landing;
      if (opts?.headers?.Cookie) throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
      return answer(String(url).includes('NextApi') ? [row('GHCL', 9)] : [row('CCL', 1), row('CCL', 2)]);
    }));
    expect((await fetchNseAnnouncements('CCL')).map(a => a.NEWS_ID)).toEqual(['CCL-1', 'CCL-2']);
    const withCookie = calls.filter(c => isApi(c.url) && c.cookie).length;
    expect(withCookie).toBe(1);
    calls = [];
    expect(await fetchNseAnnouncements('SJS')).toEqual([]);
    expect(calls.filter(c => isApi(c.url) && c.cookie)).toHaveLength(0);
  });

  it('when no NSE endpoint answers, the fetch fails loudly instead of reporting an empty feed', async () => {
    vi.stubGlobal('fetch', vi.fn(async url => {
      if (!isApi(url)) return landing;
      throw Object.assign(new Error('fetch failed'), { name: 'TypeError' });
    }));
    await expect(fetchNseAnnouncements('CCL')).rejects.toThrow(/NSE.*(no answer|unreachable)/i);
    // an endpoint that answers with nothing for the symbol is an empty feed, not a failure
    vi.stubGlobal('fetch', vi.fn(async url => (isApi(url) ? answer([]) : landing)));
    expect(await fetchNseAnnouncements('CCL')).toEqual([]);
  });
});
