/**
 * Results alert "Guidance & delivery" section (RESULTS_GUIDANCE_RECORD). Display only: built from the 2-year guidance history and
 * THIS filing's verified statement; legacy pacing items survive only for uncovered metrics and only when the audit passes them.
 */
import { describe, it, expect, vi } from 'vitest';
import { auditLegacyItems, buildResultsGuidanceRecord, loadResultsGuidanceRecord, resultsGuidanceRecordEnabled } from '../services/results-guidance-record.service.js';

const claim = (extra = {}) => ({ sourceQuote: 'we expect revenue growth of 15% to 20%', speakerRole: 'MANAGEMENT', metricKey: 'revenueGrowth', businessScope: 'overall',
  accountingScope: 'UNRESOLVED', targetPeriod: 'FY27', unit: 'percent', targetLow: 15, targetHigh: 20, comparison: 'RANGE', modality: 'FIRM', ...extra });
const callDoc = (date, claims, extra = {}) => ({ ticker: 'AAA', doc_kind: 'CALL', status: 'COMPLETE', filing_date: date, source_url: `https://example.test/${date.slice(0, 10)}.pdf`, claims, ...extra });
// H1 FY27: revenue 1,720 vs 1,500 (+14.67%), last full year 3,200
const h1 = { quarterEnded: '2026-09-30', ytdMonths: 6, ytdRevenue: 1720, ytdRevenuePrior: 1500, ytdRevenueYoYGrowthPct: 14.67, fyPriorRevenue: 3200,
  statementScope: 'CONSOLIDATED', revenue: 900 };
const filing = { id: 'f1', date: '2026-11-10T10:00:00Z', url: 'https://example.test/h1.pdf' };
const raised = [callDoc('2026-05-20T10:00:00Z', [claim()]),
  callDoc('2026-08-12T10:00:00Z', [claim({ targetLow: 18, targetHigh: 22, sourceQuote: 'we now expect revenue growth of 18% to 22%' })])];

describe('results guidance record: switch', () => {
  it('is off unless RESULTS_GUIDANCE_RECORD=on', () => {
    expect(resultsGuidanceRecordEnabled({})).toBe(false);
    expect(resultsGuidanceRecordEnabled({ RESULTS_GUIDANCE_RECORD: 'ON' })).toBe(true);
    expect(resultsGuidanceRecordEnabled({ RESULTS_GUIDANCE_RECORD: 'off' })).toBe(false);
  });
});

describe('results guidance record: in-year pacing on THIS filing', () => {
  it('paces the guide in force on this filing\'s half year, names the raise and links the filing that set it', () => {
    const r = buildResultsGuidanceRecord({ ticker: 'AAA', documents: raised, fin: h1, filing, asOf: filing.date });
    // guide 18-22% on 3,200 -> FY 3,776-3,904; H2 must deliver 2,056-2,184 vs 1,700 last H2 = +20.9% to +28.5%
    expect(r.lines[0]).toContain('FY27 Revenue growth guide 18–22% (raised 2026-08-12 from 15–20%)');
    expect(r.lines[0]).toContain('*STRETCH*');
    expect(r.lines[0]).toContain('H2 needs +20.9% to +28.5% YoY');
    expect(r.lines[0]).toContain('[source](https://example.test/2026-08-12.pdf)');
    expect(r.lines[0].match(/guide/g)).toHaveLength(1);   // the guide is named once, not repeated from the pacing text
    expect(r.lines[1]).toBe('• Track record: no full-year guide judged yet; 1 raise, 0 cuts in 2 years');
  });

  it('without verified numbers for this filing, nothing is paced (only the record can show)', () => {
    const r = buildResultsGuidanceRecord({ ticker: 'AAA', documents: raised, fin: null, filing, asOf: filing.date });
    expect(r.lines.some(l => /STRETCH|AHEAD|BEHIND|ON TRACK/.test(l))).toBe(false);
  });

  it('a record line that says nothing (no guide judged, no raise or cut) is not added; an empty section stays empty', () => {
    const r = buildResultsGuidanceRecord({ ticker: 'AAA', documents: [callDoc('2026-05-20T10:00:00Z', [claim({ targetPeriod: 'FY29' })])], fin: h1, filing, asOf: filing.date });
    expect(r.section).toBe('');
    expect(r.lines).toEqual([]);
  });

  it('the date shown is the filing the link opens: a restated (unchanged) guide says so', () => {
    const docs = [callDoc('2026-05-20T10:00:00Z', [claim()]), callDoc('2026-08-12T10:00:00Z', [claim({ sourceQuote: 'we maintain revenue growth of 15% to 20%' })])];
    const r = buildResultsGuidanceRecord({ ticker: 'AAA', documents: docs, fin: h1, filing, asOf: filing.date });
    expect(r.lines[0]).toContain('(first guided 2026-05-20, restated 2026-08-12)');
    expect(r.lines[0]).toContain('[source](https://example.test/2026-08-12.pdf)');
  });
});

describe('results guidance record: legacy pacing items', () => {
  const legacy = [
    { kind: 'EBITDA_MARGIN', fy: 'FY27', status: 'ON_TRACK', line: '✅ *ON TRACK* — EBITDA margin FY27 guide 17%: H1 17.4%', flags: [] },
    { kind: 'REVENUE_ABS', fy: 'FY27', status: 'BEHIND', line: '🟠 *BEHIND* — Revenue FY27 guide ₹4,000 Cr: H1 ...', flags: [] },
    { kind: 'PAT_GROWTH', fy: 'FY27', status: 'AHEAD', line: '🟢 *AHEAD* — Profit growth FY27 guide 39% growth', flags: ['NOT_A_FORWARD_GUIDE'] },
    { kind: 'REVENUE_GROWTH', fy: 'FY27', status: 'AHEAD', line: 'volume', flags: ['VOLUME_NOT_REVENUE', 'PERIOD_NOT_STATED'] }
  ];

  it('kept only for a metric the source-linked lines do not cover, labelled; a hard audit flag drops it', () => {
    const r = buildResultsGuidanceRecord({ ticker: 'AAA', documents: raised, fin: h1, filing, legacyItems: legacy, asOf: filing.date });
    expect(r.keptLegacy.map(i => i.kind)).toEqual(['EBITDA_MARGIN']);     // revenue (₹ and %) is covered by the source-linked line
    expect(r.droppedLegacy.map(i => i.kind)).toEqual(['PAT_GROWTH', 'REVENUE_GROWTH']);
    const kept = r.lines.find(l => l.includes('EBITDA margin'));
    expect(kept).toContain('not yet linked to a source quote');
    expect(kept).not.toMatch(/\*ON TRACK\*/);                             // inserted text carries no Markdown of its own
    expect(r.section).not.toContain('Profit growth');
  });

  it('the audit attaches the guidance-fulfilment flags (a past result is not a forward guide)', () => {
    const [item] = auditLegacyItems([{ kind: 'PAT_GROWTH', fy: 'FY27', status: 'AHEAD', statement: 'Profit after tax rose 40% in H1', guidedText: '39%' }], h1);
    expect(item.flags).toContain('NOT_A_FORWARD_GUIDE');
  });
});

describe('results guidance record: year end (March-quarter statement)', () => {
  it('judges the ORIGINAL guide: cut from 25-30% to 18-20%, delivered +19.2% = MISSED on the original, MET on the final', () => {
    const docs = [callDoc('2026-05-20T10:00:00Z', [claim({ targetLow: 25, targetHigh: 30 })]), callDoc('2026-11-10T10:00:00Z', [claim({ targetLow: 18, targetHigh: 20 })])];
    const fy = { quarterEnded: '2027-03-31', fyEnded: '2027-03-31', fyRevenue: 3100, fyRevenuePrior: 2600, fyRevenueYoYGrowthPct: 19.23, statementScope: 'CONSOLIDATED', revenue: 900 };
    const r = buildResultsGuidanceRecord({ ticker: 'AAA', documents: docs, fin: fy, filing: { id: 'fy', date: '2027-05-20T10:00:00Z', url: 'https://example.test/fy.pdf' }, asOf: '2027-05-20T10:00:00Z' });
    expect(r.lines[0]).toContain('FY27 Revenue growth, original guide 25–30% (guided 2026-05-20): *MISSED*');
    expect(r.lines[0]).toContain('final guide 18–20%: MET');
    expect(r.lines[1]).toContain('Track record: one original guide judged: missed');
  });
});

describe('results guidance record: loading never blocks the alert', () => {
  it('a failing or slow history lookup resolves to null (the worker keeps the legacy lines)', async () => {
    const log = vi.fn();
    expect(await loadResultsGuidanceRecord({ query: async () => { throw new Error('db down'); } }, { ticker: 'AAA', fin: h1, filing, log })).toBeNull();
    const slow = { query: () => new Promise(() => {}) };
    expect(await loadResultsGuidanceRecord(slow, { ticker: 'AAA', fin: h1, filing, timeoutMs: 20, log })).toBeNull();
    expect(log).toHaveBeenCalledTimes(2);
  });

  it('reads only this share\'s history', async () => {
    const calls = [];
    const database = { query: async (sql, params) => { calls.push(params); return { rows: /guidance_history_documents/.test(sql) ? raised : [] }; } };
    const r = await loadResultsGuidanceRecord(database, { ticker: 'AAA', fin: h1, filing, asOf: filing.date });
    expect(calls[0]).toEqual([['AAA']]);
    expect(r.lines[0]).toContain('*STRETCH*');
  });
});
