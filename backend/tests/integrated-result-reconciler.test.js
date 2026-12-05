/**
 * Exchange XBRL results (integrated_result_evidence) were written only by a hand-run script (recover-integrated-results.js), so a
 * new quarter's official consolidated figures arrived only when someone remembered to run it (2026-12-05 audit). The nightly
 * reconciliation now records the latest quarters' exchange results itself, idempotently.
 */
import { describe, expect, it, vi } from 'vitest';
import { deliveryYearEnds, expectedResultPeriods, reconcileIntegratedResults } from '../services/xbrl/integratedResultReconciler.js';

describe('which quarters are reconciled', () => {
  it('the last ended quarter, and the one before while its results and revisions can still arrive', () => {
    expect(expectedResultPeriods(new Date('2026-12-05T12:00:00Z'))).toEqual(['2026-09-30']);
    expect(expectedResultPeriods(new Date('2027-01-05T12:00:00Z'))).toEqual(['2026-09-30', '2026-12-31']);
    expect(expectedResultPeriods(new Date('2027-01-12T12:00:00Z'))).toEqual(['2026-12-31']);
    expect(expectedResultPeriods(new Date('2027-02-20T12:00:00Z'))).toEqual(['2026-12-31']);
    expect(expectedResultPeriods(new Date('2027-05-28T12:00:00Z'))).toEqual(['2027-03-31']);
  });

  // Guidance delivery is judged on full-year figures; on 2026-12-05 no March 2026 year-end was stored for 15 shares because only the
  // latest quarters were ever reconciled
  it('the last two fiscal year-ends whose annual results are due are kept recorded for delivery judgements', () => {
    expect(deliveryYearEnds(new Date('2026-12-05T12:00:00Z'))).toEqual(['2025-03-31', '2026-03-31']);
    expect(deliveryYearEnds(new Date('2027-04-20T12:00:00Z'))).toEqual(['2025-03-31', '2026-03-31']);   // FY27 results not due yet
    expect(deliveryYearEnds(new Date('2027-06-01T12:00:00Z'))).toEqual(['2026-03-31', '2027-03-31']);
  });
});

describe('reconciling exchange results', () => {
  const stocks = [{ id: 's1', ticker: 'AAA', nse_symbol: 'AAA', bse_scrip_code: '1' }, { id: 's2', ticker: 'BBB', nse_symbol: 'BBB', bse_scrip_code: '2' }];
  const filing = { xbrlUrl: 'https://exchange.example/a.xml', broadcastAt: '2026-11-10T10:00:00Z' };
  const statement = { contentSha256: 'f'.repeat(64), quarter: { ownersPatStatus: 'MATCHED' } };
  const setup = () => {
    const inserts = [];
    const database = { query: vi.fn(async (sql, params) => {
      if (/FROM stocks/.test(sql)) return { rows: stocks };
      if (/INSERT INTO integrated_result_evidence/.test(sql)) { inserts.push(params); return { rowCount: inserts.length === 1 ? 1 : 0 }; }
      return { rows: [] };
    }) };
    const discover = vi.fn(async ({ ticker }) => (ticker === 'BBB' ? [] : [filing]));
    const fetcher = vi.fn(async () => ({ ok: true, status: 200, text: async () => '<xbrl/>' }));
    const replay = vi.fn(() => statement);
    return { database, inserts, discover, fetcher, replay };
  };

  it('records each validated consolidated statement once and reports shares without a source', async () => {
    const s = setup();
    const summary = await reconcileIntegratedResults({ ...s, periodEnd: '2026-09-30', apply: true, log: () => {} });
    expect(summary).toMatchObject({ tracked: 2, sourcesValidated: 1, added: 1, noConsolidatedSource: 1, errors: 0, missing: ['BBB'] });
    expect(s.inserts[0].slice(0, 5)).toEqual(['s1', '2026-09-30', filing.xbrlUrl, statement.contentSha256, filing.broadcastAt]);
    // a second run adds nothing (ON CONFLICT DO NOTHING)
    const again = await reconcileIntegratedResults({ ...s, periodEnd: '2026-09-30', apply: true, log: () => {} });
    expect(again).toMatchObject({ added: 0, alreadyRecorded: 1 });
  });

  // a statement stored by an older replay (no other income) is replayed again from the same XML; a current one is left alone
  it('replaces a stored statement of an older replay version, and only that', async () => {
    const s = setup();
    const sql = [];
    s.database.query.mockImplementation(async (text, params) => {
      sql.push(text);
      if (/FROM stocks/.test(text)) return { rows: stocks };
      if (/INSERT INTO integrated_result_evidence/.test(text)) return { rowCount: 1, rows: [{ inserted: false }] };
      return { rows: [] };
    });
    const summary = await reconcileIntegratedResults({ ...s, periodEnd: '2026-03-31', apply: true, log: () => {} });
    expect(summary).toMatchObject({ added: 0, replayed: 1, alreadyRecorded: 0 });
    const insert = sql.find(text => /INSERT INTO integrated_result_evidence/.test(text));
    expect(insert).toMatch(/ON CONFLICT \(stock_id, source_url, content_sha256\) DO UPDATE SET statement = EXCLUDED\.statement/);
    expect(insert).toMatch(/replayVersion/);
  });

  it('a dry run writes nothing, and one share failing never stops the others', async () => {
    const s = setup();
    const dry = await reconcileIntegratedResults({ ...s, periodEnd: '2026-09-30', apply: false, log: () => {} });
    expect(s.inserts).toHaveLength(0);
    expect(dry.sourcesValidated).toBe(1);
    s.discover.mockImplementation(async ({ ticker }) => { if (ticker === 'AAA') throw new Error('NSE HTTP 503'); return [filing]; });
    const failed = await reconcileIntegratedResults({ ...s, periodEnd: '2026-09-30', apply: true, log: () => {} });
    expect(failed).toMatchObject({ errors: 1, sourcesValidated: 1 });
    expect(failed.failures).toEqual([expect.objectContaining({ ticker: 'AAA', error: 'NSE HTTP 503' })]);
  });
});
