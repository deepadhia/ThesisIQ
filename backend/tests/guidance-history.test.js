/**
 * Guidance history backfill + trajectory. The full-year statement is the existing synthetic five-column March-quarter fixture
 * (ytd-columns.test.js: FY27 revenue 3,100 vs 2,600 = +19.23%, fyEnded 2027-03-31). Guides are synthetic claims in the shape the
 * extractor returns (free-form metric keys, "overall" scope, UNRESOLVED accounting scope).
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { classifyHistoryFiling, compactStatement, readHistoryDocument, runGuidanceHistoryBackfill } from '../services/guidance-history.service.js';
import { buildShareTrajectory, deliveryRecord, statementsByPeriod, trajectoryMarkdown } from '../services/guidance-trajectory.service.js';
import { insideNightWindowIst } from '../scripts/guidance-history-backfill.js';

const fixture = name => fs.readFileSync(path.resolve(process.cwd(), 'backend/tests/fixtures', name), 'utf8');
const doc = (extra = {}) => ({ id: '11111111-1111-4111-8111-111111111111', stock_id: '22222222-2222-4222-8222-222222222222', ticker: 'AAA',
  title: 'Earnings Call Transcript', filing_date: '2026-05-20T10:00:00.000Z', attachment_url: 'https://example.test/a.pdf', doc_kind: 'CALL', ...extra });
const transcript = 'Moderator: Welcome.\nCFO: Thank you.\nAnalyst: A question.\nCFO: For this year we expect revenue growth of 15% to 20% for the company.\n' + 'x'.repeat(2600);
const claim = (extra = {}) => ({ sourceQuote: 'we expect revenue growth of 15% to 20%', speakerRole: 'MANAGEMENT', metricKey: 'revenueGrowth', businessScope: 'overall',
  accountingScope: 'UNRESOLVED', targetPeriod: 'FY27', unit: 'percent', targetLow: 15, targetHigh: 20, comparison: 'RANGE', modality: 'FIRM', ...extra });
const callDoc = (date, claims, extra = {}) => ({ ticker: 'AAA', doc_kind: 'CALL', status: 'COMPLETE', filing_date: date, source_url: `https://example.test/${date}.pdf`, claims, ...extra });

describe('which filings are read', () => {
  it('classifies by exchange title; XBRL and recordings are not read', () => {
    expect(classifyHistoryFiling({ title: 'Investor Presentation' })).toBe('DECK');
    expect(classifyHistoryFiling({ title: 'Analysts/Institutional Investor Meet/Con. Call Updates' })).toBe('CALL');
    expect(classifyHistoryFiling({ title: 'Announcement under Regulation 30 (LODR)-Earnings Call Transcript' })).toBe('CALL');
    expect(classifyHistoryFiling({ title: 'Outcome of Board Meeting' })).toBe('RESULTS');
    expect(classifyHistoryFiling({ title: 'XBRL Financial Results - FY26-Q4' })).toBeNull();
    expect(classifyHistoryFiling({ title: 'Audio recording of earnings call' })).toBeNull();
    expect(classifyHistoryFiling({ title: 'Pendency of Litigation(s)/dispute(s)' })).toBeNull();
  });

  it('an invitation is skipped without any AI call; a twin copy is a DUPLICATE; an image-only PDF is UNREADABLE', async () => {
    const callLlm = vi.fn();
    const invite = await readHistoryDocument(doc(), { extract: async () => 'The company will hold an earnings call on 20 May. Dial-in details below.', callLlm });
    expect(invite).toMatchObject({ status: 'SKIPPED', skipReason: 'NOT_A_TRANSCRIPT' });
    expect(callLlm).not.toHaveBeenCalled();
    expect((await readHistoryDocument(doc(), { extract: async () => '', callLlm })).status).toBe('UNREADABLE');
    const first = await readHistoryDocument(doc(), { extract: async () => transcript, callLlm: async () => JSON.stringify({ claims: [] }) });
    const twin = await readHistoryDocument(doc(), { extract: async () => transcript, callLlm, knownHashes: new Set([`CALL|${first.textSha256}`]) });
    expect(twin.status).toBe('DUPLICATE');
  });

  it('a results filing is read by the deterministic parser (no AI) and keeps the full-year columns, never raw text', async () => {
    const callLlm = vi.fn();
    const r = await readHistoryDocument(doc({ doc_kind: 'RESULTS', title: 'Outcome of Board Meeting', filing_date: '2027-05-20T10:00:00.000Z' }),
      { extract: async () => fixture('q4-five-column-synthetic.txt'), callLlm });
    expect(r.status).toBe('COMPLETE');
    expect(r.statement).toMatchObject({ fyEnded: '2027-03-31', fyRevenue: 3100, fyRevenuePrior: 2600 });
    expect(callLlm).not.toHaveBeenCalled();
    expect(Object.keys(compactStatement({ revenue: 1, _raw_text: 'x', nested: { a: 1 } }))).toEqual(['revenue']);
  });

  it('a full-year (March-quarter) statement with a scanned text layer is re-read with page OCR; other quarters are not', async () => {
    const extractDetailed = vi.fn(async () => ({ text: fixture('q4-five-column-synthetic.txt'), reason: null }));
    const scanned = 'Statement of Audited Financial Results for the quarter and year ended 31 March. Revenue o aperstans 9l2.4 Soptember';
    const r = await readHistoryDocument(doc({ doc_kind: 'RESULTS', title: 'Outcome of Board Meeting - Financial Results', filing_date: '2027-05-20T10:00:00.000Z' }),
      { extract: async () => scanned, extractDetailed, callLlm: vi.fn() });
    expect(extractDetailed).toHaveBeenCalledWith('https://example.test/a.pdf', expect.objectContaining({ forceOcr: true }));
    expect(r).toMatchObject({ status: 'COMPLETE', statement: { fyRevenue: 3100, figuresFromOcr: true } });
    const imageOnly = await readHistoryDocument(doc({ doc_kind: 'RESULTS', title: 'Financial Results', filing_date: '2027-05-20T10:00:00.000Z' }),
      { extract: async () => '', extractDetailed, callLlm: vi.fn() });
    expect(imageOnly.status).toBe('COMPLETE');
    const deferred = await readHistoryDocument(doc({ doc_kind: 'RESULTS', title: 'Financial Results', filing_date: '2027-05-20T10:00:00.000Z' }),
      { extract: async () => scanned, extractDetailed: async () => ({ text: '', reason: 'OCR_QUOTA' }), callLlm: vi.fn() });
    expect(deferred).toMatchObject({ status: 'INCOMPLETE', ocrDeferred: true });
    const q3 = vi.fn();
    const nov = await readHistoryDocument(doc({ doc_kind: 'RESULTS', title: 'Financial Results', filing_date: '2026-11-10T10:00:00.000Z' }),
      { extract: async () => scanned, extractDetailed: q3, callLlm: vi.fn() });
    expect(q3).not.toHaveBeenCalled();
    expect(nov.status).toBe('NO_STATEMENT');
  });

  it('a transcript claim survives only with its exact quote; a rate-limited AI run is INCOMPLETE and flags the stop', async () => {
    const ok = await readHistoryDocument(doc(), { extract: async () => transcript, callLlm: async () => JSON.stringify({ claims: [claim()] }) });
    expect(ok).toMatchObject({ status: 'COMPLETE', acceptedCount: 1, usedLlm: true });
    const limited = await readHistoryDocument(doc(), { extract: async () => transcript,
      callLlm: async () => { const e = new Error('all providers 429'); e.rateLimited = true; throw e; } });
    expect(limited).toMatchObject({ status: 'INCOMPLETE', rateLimited: true });
  });

  it('a run stops at the first rate-limit exhaustion and writes nothing in dry-run', async () => {
    const queries = [];
    const database = { query: async (sql, params) => {
      queries.push(sql);
      if (/FROM corporate_announcements/.test(sql)) return { rows: [doc({ title: 'Earnings Call Transcript' }), doc({ id: '33333333-3333-4333-8333-333333333333', title: 'Earnings Call Transcript' })] };
      return { rows: [] };
    } };
    const dry = await runGuidanceHistoryBackfill({ database, tickers: ['AAA'], callLlm: vi.fn(), apply: false });
    expect(dry.byStatus).toEqual({ WOULD_READ: 2 });
    expect(queries.some(sql => /INSERT|UPDATE/.test(sql))).toBe(false);
    const wet = await runGuidanceHistoryBackfill({ database, tickers: ['AAA'], apply: true, extract: async () => transcript,
      callLlm: async () => { const e = new Error('429'); e.rateLimited = true; throw e; }, log: () => {} });
    expect(wet).toMatchObject({ read: 1, stoppedBy: 'RATE_LIMITED' });
  });

  it('the PM2 entry runs on load (under PM2 argv[1] is the container, so an "executed directly" check would never run)', () => {
    const job = fs.readFileSync(path.resolve(process.cwd(), 'backend/scripts/guidance-history-job.js'), 'utf8');
    const code = job.replace(/\/\*[\s\S]*?\*\//g, '');
    expect(code).toMatch(/await main\(process\.argv\)/);
    expect(code).not.toMatch(/import\.meta\.url|process\.argv\[1\]/);
    expect(fs.readFileSync(path.resolve(process.cwd(), 'scripts/update-oracle-daemon.sh'), 'utf8')).toMatch(/pm2 start backend\/scripts\/guidance-history-job\.js/);
  });

  it('the nightly job only runs 00:00-07:30 IST', () => {
    expect(insideNightWindowIst(new Date('2026-12-01T20:00:00Z'))).toBe(true);   // 01:30 IST
    expect(insideNightWindowIst(new Date('2026-12-01T03:00:00Z'))).toBe(false);  // 08:30 IST
  });
});

describe('guidance trajectory and delivery', () => {
  const fyStatement = { ticker: 'AAA', doc_kind: 'RESULTS', status: 'COMPLETE', filing_date: '2027-05-20T10:00:00.000Z', source_url: 'https://example.test/fy27.pdf',
    statement: { quarterEnded: '2027-03-31', fyEnded: '2027-03-31', fyRevenue: 3100, fyRevenuePrior: 2600, fyRevenueYoYGrowthPct: 19.23, statementScope: 'CONSOLIDATED', revenue: 900 } };

  it('chains original → raised → maintained, and judges the ORIGINAL guide on the full-year statement', () => {
    const docs = [
      callDoc('2026-05-20T10:00:00Z', [claim({ targetPeriod: 'this year' })]),                 // relative wording in a May-26 call = FY27
      callDoc('2026-11-10T10:00:00Z', [claim({ targetLow: 18, targetHigh: 20, sourceQuote: 'we raise revenue growth to 18% to 20%' })]),
      callDoc('2026-11-10T11:00:00Z', [claim({ targetLow: 18, targetHigh: null, sourceQuote: 'revenue growth of at least 18%' })], { doc_kind: 'DECK' }),
      callDoc('2027-02-10T10:00:00Z', [claim({ targetLow: 18, targetHigh: 20, sourceQuote: 'revenue growth will stay at 18% to 20%' })]),
      fyStatement
    ];
    const t = buildShareTrajectory({ ticker: 'AAA', documents: docs, asOf: '2027-06-01T00:00:00Z' });
    expect(t.tracks).toHaveLength(1);
    const track = t.tracks[0];
    expect(track.versions.map(v => `${v.lo}-${v.hi}:${v.change}`)).toEqual(['15-20:INITIAL', '18-20:RAISED', '18-20:MAINTAINED']);
    expect(track.versions[0].flags).toContain('PERIOD_FROM_RELATIVE_WORDING');
    expect(track.outcomeOnOriginal.status).toBe('MET');     // +19.2% vs original floor 15%
    expect(track.outcomeOnFinal.status).toBe('MET');        // +19.2% vs raised floor 18%
    expect(t.delivery).toMatchObject({ judged: 1, met: 1, raises: 1, label: 'ONE_GUIDE_JUDGED_MET' });
  });

  it('a guide that was cut and then missed is MISSED on the original: the cut does not rescue it', () => {
    const docs = [callDoc('2026-05-20T10:00:00Z', [claim({ targetLow: 25, targetHigh: 30 })]),
      callDoc('2026-11-10T10:00:00Z', [claim({ targetLow: 18, targetHigh: 20 })]), fyStatement];
    const track = buildShareTrajectory({ ticker: 'AAA', documents: docs, asOf: '2027-06-01T00:00:00Z' }).tracks[0];
    expect(track.versions[1].change).toBe('CUT');
    expect(track.outcomeOnOriginal.status).toBe('MISSED');
    expect(track.outcomeOnFinal.status).toBe('MET');
  });

  it('a full-year figure confirmed by the next year\'s filing is CORROBORATED; one contradicted by it is not judged', () => {
    const docs = [callDoc('2026-05-20T10:00:00Z', [claim()]), fyStatement];
    const nextHalf = (prior) => ({ ticker: 'AAA', doc_kind: 'RESULTS', status: 'COMPLETE', filing_date: '2027-11-10T10:00:00Z', source_url: 'https://example.test/h1fy28.pdf',
      statement: { quarterEnded: '2027-09-30', ytdMonths: 6, ytdRevenue: 1700, ytdRevenuePrior: 1500, fyPriorRevenue: prior, statementScope: 'CONSOLIDATED', revenue: 900 } });
    const ok = buildShareTrajectory({ ticker: 'AAA', documents: [...docs, nextHalf(3100)], asOf: '2027-12-01T00:00:00Z' });
    expect(ok.tracks[0]).toMatchObject({ state: 'JUDGED', evidence: { status: 'CORROBORATED' } });
    expect(ok.delivery.corroborated).toBe(1);
    // within the 2% tolerance (a small regrouping) still corroborates
    expect(buildShareTrajectory({ ticker: 'AAA', documents: [...docs, nextHalf(3140)], asOf: '2027-12-01T00:00:00Z' }).tracks[0].evidence.status).toBe('CORROBORATED');
    const bad = buildShareTrajectory({ ticker: 'AAA', documents: [...docs, nextHalf(2410)], asOf: '2027-12-01T00:00:00Z' });
    expect(bad.tracks[0]).toMatchObject({ state: 'STATEMENT_CONFLICT', outcomeOnOriginal: null, evidence: { status: 'CONFLICT' } });
    expect(bad.delivery).toMatchObject({ judged: 0, conflicts: 1 });
    expect(trajectoryMarkdown([{ ...bad, job: null }]).join('\n')).toContain('statement conflict, not judged');
  });

  it('a standalone statement never corroborates a consolidated year, and an unconfirmed year is labelled SINGLE_STATEMENT', () => {
    const docs = [callDoc('2026-05-20T10:00:00Z', [claim()]), fyStatement];
    const standalone = { ticker: 'AAA', doc_kind: 'RESULTS', status: 'COMPLETE', filing_date: '2027-11-10T10:00:00Z', source_url: 'https://example.test/sa.pdf',
      statement: { quarterEnded: '2027-09-30', ytdMonths: 6, ytdRevenue: 10, ytdRevenuePrior: 9, fyPriorRevenue: 50, statementScope: 'STANDALONE', revenue: 5 } };
    const t = buildShareTrajectory({ ticker: 'AAA', documents: [...docs, standalone], asOf: '2027-12-01T00:00:00Z' });
    expect(t.tracks[0]).toMatchObject({ state: 'JUDGED', evidence: { status: 'SINGLE_STATEMENT' } });
  });

  it('a "guide" stated after its target year ended is history, not a promise (live: Aug-25 call "we had given guidance ... at the beginning of the year")', () => {
    const docs = [callDoc('2027-08-14T10:00:00Z', [claim({ targetPeriod: 'FY27' })]), fyStatement];
    expect(buildShareTrajectory({ ticker: 'AAA', documents: docs, asOf: '2027-12-01T00:00:00Z' }).tracks).toEqual([]);
  });

  it('a rupee figure far below the company\'s revenue is not a company revenue guide (live: one order\'s ₹335 Cr contribution)', () => {
    const order = claim({ metricKey: 'revenue', unit: 'INR crore', targetLow: 335, targetHigh: 335, sourceQuote: 'only INR335-odd crore will come in the P&L this year' });
    const company = claim({ metricKey: 'revenue', unit: 'INR crore', targetLow: 3000, targetHigh: 3200, sourceQuote: 'revenue of INR 3,000 to 3,200 crore this year' });
    const t = buildShareTrajectory({ ticker: 'AAA', documents: [callDoc('2026-05-20T10:00:00Z', [order, company]), fyStatement], asOf: '2027-06-01T00:00:00Z' });
    expect(t.tracks.map(x => `${x.kind}:${x.original.text}`)).toEqual(['REVENUE_ABS:₹3000–3200 Cr']);
  });

  it('one promise in two forms (₹ target and % growth for the same year) is counted once', () => {
    const docs = [callDoc('2026-05-20T10:00:00Z', [claim({ targetLow: 25, targetHigh: 30 }),
      claim({ metricKey: 'revenue', unit: 'INR crore', targetLow: 3300, targetHigh: 3400, sourceQuote: 'revenue of INR 3,300 to 3,400 crore' })]), fyStatement];
    const t = buildShareTrajectory({ ticker: 'AAA', documents: docs, asOf: '2027-06-01T00:00:00Z' });
    expect(t.tracks.filter(x => x.outcomeOnOriginal)).toHaveLength(2);
    expect(t.delivery).toMatchObject({ judged: 1, missed: 1 });
  });

  it('a consolidated filer is never judged on a standalone full-year statement', () => {
    const standaloneFy = { ...fyStatement, filing_date: '2027-05-21T10:00:00Z', statement: { ...fyStatement.statement, statementScope: 'STANDALONE' } };
    const consolidatedHalf = { ticker: 'AAA', doc_kind: 'RESULTS', status: 'COMPLETE', filing_date: '2026-11-10T10:00:00Z', source_url: 'https://example.test/h1.pdf',
      statement: { quarterEnded: '2026-09-30', ytdMonths: 6, ytdRevenue: 1500, ytdRevenuePrior: 1300, fyPriorRevenue: 2600, statementScope: 'CONSOLIDATED', revenue: 800 } };
    const t = buildShareTrajectory({ ticker: 'AAA', documents: [callDoc('2026-05-20T10:00:00Z', [claim()]), standaloneFy, consolidatedHalf], asOf: '2027-06-01T00:00:00Z' });
    expect(t.tracks[0]).toMatchObject({ state: 'ONLY_STANDALONE_STATEMENT_READ', outcomeOnOriginal: null });
  });

  it('labels delivery only from two or more judged original guides', () => {
    // distinct promises: different years of the same metric
    const t = (status, fy) => ({ kind: 'REVENUE_GROWTH', fy, original: { date: `20${fy.slice(2) - 1}-05-20` }, outcomeOnOriginal: { status }, cut: 0, raised: 0, state: 'JUDGED', pacing: [] });
    expect(deliveryRecord([t('MET', 'FY24'), t('MET', 'FY25'), t('PARTIAL', 'FY26')]).label).toBe('DELIVERS_ON_GUIDANCE');
    expect(deliveryRecord([t('MISSED', 'FY24'), t('MISSED', 'FY25'), t('MET', 'FY26')]).label).toBe('PROMISES_MORE_THAN_DELIVERS');
    expect(deliveryRecord([t('MET', 'FY25'), t('MISSED', 'FY26')]).label).toBe('MIXED_DELIVERY');
    expect(deliveryRecord([]).label).toBe('NO_NUMERIC_GUIDANCE_FOUND');
  });

  it('an ended year whose full-year statement was not read is said so, never judged', () => {
    const docs = [callDoc('2026-05-20T10:00:00Z', [claim()])];
    const track = buildShareTrajectory({ ticker: 'AAA', documents: docs, asOf: '2027-06-01T00:00:00Z' }).tracks[0];
    expect(track.state).toBe('FULL_YEAR_STATEMENT_NOT_READ');
    expect(track.outcomeOnOriginal).toBeNull();
  });

  it('a revised statement of the same period replaces the first; consolidated beats standalone', () => {
    const a = { ...fyStatement, filing_date: '2027-05-20T10:00:00Z', statement: { ...fyStatement.statement, statementScope: 'STANDALONE', fyRevenue: 1 } };
    const b = { ...fyStatement, filing_date: '2027-05-19T10:00:00Z' };
    expect(statementsByPeriod([a, b])[0].fin.fyRevenue).toBe(3100);
  });

  it('a statement whose header dates were unreadable takes the quarter that ended before its filing', () => {
    const noDate = { ...fyStatement, filing_date: '2026-11-10T10:00:00Z', statement: { ytdMonths: 6, ytdRevenue: 100, revenue: 50, statementScope: 'STANDALONE' } };
    const s = statementsByPeriod([noDate]);
    expect(s[0].fin).toMatchObject({ quarterEnded: '2026-09-30', quarterEndedInferred: true });
  });

  it('renders a per-share chain with the source link', () => {
    const docs = [callDoc('2026-05-20T10:00:00Z', [claim()]), fyStatement];
    const md = trajectoryMarkdown([{ ...buildShareTrajectory({ ticker: 'AAA', documents: docs, asOf: '2027-06-01T00:00:00Z' }), job: null }]).join('\n');
    expect(md).toContain('FY27 Revenue growth');
    expect(md).toContain('original guide **MET**');
    expect(md).toContain('https://example.test/2026-05-20T10:00:00Z.pdf');
  });
});
