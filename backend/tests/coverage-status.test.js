/**
 * Two-year coverage status: every share-quarter is AVAILABLE, PENDING (the pipeline still owes it), NOT_AVAILABLE (the source does
 * not exist: never filed, removed by the issuer, or a reviewed disposition) or NEEDS_REVIEW (the pipeline gave up, or sources
 * conflict). Cases are the 2026-12-05 audit gaps.
 */
import { describe, expect, it } from 'vitest';
import { EXTRACTOR_VERSION } from '../services/guidance-history.service.js';
import { callQuarterStatus, coveragePeriods, resultQuarterStatus, summarizeCoverage } from '../services/coverage-status.service.js';

const doc = (extra = {}) => ({ doc_kind: 'RESULTS', filing_date: '2025-02-10T10:00:00Z', status: 'COMPLETE', attempts: 1,
  extractor_version: EXTRACTOR_VERSION, source_url: 'https://exchange.example/a.pdf', skip_reason: null, last_error: null, statement: null, ...extra });
const period = '2024-12-31';

describe('the quarters covered', () => {
  it('ends at the latest quarter whose results deadline has passed', () => {
    expect(coveragePeriods(new Date('2026-12-05T00:00:00Z'))).toEqual(['2024-12-31', '2025-03-31', '2025-06-30', '2025-09-30',
      '2025-12-31', '2026-03-31', '2026-06-30', '2026-09-30']);
    expect(coveragePeriods(new Date('2026-11-20T00:00:00Z')).at(-1)).toBe('2026-06-30');
  });
});

describe('results quarter status', () => {
  it('shows filed standalone comparatives separately and prefers a valid consolidated result', () => {
    const disposition = { status: 'STANDALONE_COMPARATIVE', reason: 'Prior-year comparative', evidence: ['https://exchange.example/later.pdf'] };
    const incomplete = doc({ statement: { quarterEnded: period, statementScope: 'CONSOLIDATED', revenue: null } });
    expect(resultQuarterStatus({ period, docs: [incomplete], disposition })).toMatchObject({
      status: 'STANDALONE_COMPARATIVE', evidence: disposition.evidence,
    });
    expect(resultQuarterStatus({ period, xbrl: { conflict: false }, disposition }).status).toBe('AVAILABLE');
    expect(resultQuarterStatus({ period, xbrl: { conflict: true }, disposition }).status).toBe('NEEDS_REVIEW');
  });

  it('available from exchange XBRL, or from a PDF read whose period is proven', () => {
    expect(resultQuarterStatus({ period, xbrl: { conflict: false }, docs: [] })).toMatchObject({ status: 'AVAILABLE', source: 'EXCHANGE' });
    const pdf = doc({ statement: { quarterEnded: period, statementScope: 'CONSOLIDATED', revenue: 450.56 } });
    expect(resultQuarterStatus({ period, docs: [pdf] })).toMatchObject({ status: 'AVAILABLE', source: 'PDF' });
    // a figure without its period is not available (HBL Dec 2024 before the fix)
    const unproven = doc({ statement: { statementScope: 'CONSOLIDATED', revenue: 45055.7 }, extractor_version: 'old' });
    expect(resultQuarterStatus({ period, docs: [unproven] }).status).toBe('PENDING');
  });

  it('pending while a filing is unread, being retried, or due for the current reader', () => {
    expect(resultQuarterStatus({ period, docs: [], unreadFilings: 1 })).toMatchObject({ status: 'PENDING' });
    expect(resultQuarterStatus({ period, docs: [doc({ status: 'INCOMPLETE', attempts: 2, last_error: 'results statement OCR deferred: OCR_BUSY' })] }))
      .toMatchObject({ status: 'PENDING' });
    expect(resultQuarterStatus({ period, docs: [doc({ status: 'NO_STATEMENT', extractor_version: 'old' })] })).toMatchObject({ status: 'PENDING' });
    // attempts spent while OCR was rate-limited are not a source failure (SHAKTIPUMP Mar 2025)
    expect(resultQuarterStatus({ period, docs: [doc({ status: 'INCOMPLETE', attempts: 5, last_error: 'full-year statement OCR deferred: OCR_RATE_LIMITED' })] }))
      .toMatchObject({ status: 'PENDING' });
  });

  it('needs review when the reader has given up or the exchange sources conflict', () => {
    const exhausted = resultQuarterStatus({ period, docs: [doc({ status: 'NO_STATEMENT', skip_reason: 'CONSOLIDATED_STATEMENT_UNREADABLE' })] });
    expect(exhausted).toMatchObject({ status: 'NEEDS_REVIEW' });
    expect(exhausted.reason).toMatch(/CONSOLIDATED_STATEMENT_UNREADABLE/);
    expect(resultQuarterStatus({ period, xbrl: { conflict: true }, docs: [] })).toMatchObject({ status: 'NEEDS_REVIEW' });
  });

  it('not available only with evidence: nothing filed for the quarter, or a reviewed disposition', () => {
    // a listed company always files results, so "nothing in the feed" needs review unless a disposition explains it
    expect(resultQuarterStatus({ period, docs: [] })).toMatchObject({ status: 'NEEDS_REVIEW' });
    const disposition = { status: 'NOT_AVAILABLE', reason: 'Reported half-yearly before migrating to the main board', evidence: ['https://exchange.example/fy25.pdf'], confirmedBy: null };
    expect(resultQuarterStatus({ period, docs: [], disposition }))
      .toMatchObject({ status: 'NOT_AVAILABLE', reason: disposition.reason, confirmed: false, evidence: disposition.evidence });
    // data that arrives later wins over a disposition
    expect(resultQuarterStatus({ period, xbrl: { conflict: false }, docs: [], disposition })).toMatchObject({ status: 'AVAILABLE' });
  });
});

describe('call quarter status', () => {
  const call = (extra = {}) => doc({ doc_kind: 'CALL', filing_date: '2025-02-12T10:00:00Z', ...extra });
  it('keeps AGM transcripts out of earnings-call coverage', () => {
    const agm = call({ source_url: 'https://issuer.example/reports/agm/hbl_engi_ltd_agm_transcript_2025.pdf' });
    expect(callQuarterStatus({ period, docs: [agm] })).toMatchObject({ status: 'NOT_AVAILABLE', confirmed: false });
    expect(callQuarterStatus({ period, docs: [agm, call()] })).toMatchObject({ status: 'AVAILABLE', sourceUrl: call().source_url });
  });

  it('available from a written transcript or a transcribed recording', () => {
    expect(callQuarterStatus({ period, docs: [call()] })).toMatchObject({ status: 'AVAILABLE', source: 'TRANSCRIPT' });
    expect(callQuarterStatus({ period, docs: [call({ source_url: 'https://issuer.example/q3.mp3' })] })).toMatchObject({ status: 'AVAILABLE', source: 'RECORDING' });
  });

  it('pending while a call document or recording is still owed', () => {
    expect(callQuarterStatus({ period, docs: [], unreadFilings: 1 })).toMatchObject({ status: 'PENDING' });
    expect(callQuarterStatus({ period, docs: [call({ status: 'SKIPPED', skip_reason: 'NOT_A_TRANSCRIPT', extractor_version: 'old' })] }))
      .toMatchObject({ status: 'PENDING' });
    expect(callQuarterStatus({ period, docs: [call({ status: 'INCOMPLETE', attempts: 1, last_error: 'recording transcription: 429' })] }))
      .toMatchObject({ status: 'PENDING' });
  });

  it('not available when nothing was filed, or the issuer removed the only recording', () => {
    const invites = [call({ status: 'SKIPPED', skip_reason: 'NOT_A_TRANSCRIPT' })];
    expect(callQuarterStatus({ period, docs: invites })).toMatchObject({ status: 'NOT_AVAILABLE', confirmed: false });
    expect(callQuarterStatus({ period, docs: [] }).reason).toMatch(/no transcript or recording/i);
    const removed = call({ status: 'INCOMPLETE', attempts: 5, source_url: 'https://issuer.example/q1.mp3',
      last_error: 'recording transcription: Failed to download audio stream: 404 Not Found' });
    expect(callQuarterStatus({ period, docs: [removed] })).toMatchObject({ status: 'NOT_AVAILABLE' });
    expect(callQuarterStatus({ period, docs: [removed] }).reason).toMatch(/removed/i);
    // an unreachable host is not proof the file is gone
    const timeout = call({ status: 'INCOMPLETE', attempts: 5, source_url: 'https://issuer.example/q1.mp3', last_error: 'recording transcription: fetch failed: ETIMEDOUT' });
    expect(callQuarterStatus({ period, docs: [timeout] })).toMatchObject({ status: 'NEEDS_REVIEW' });
  });

  it('a reviewed disposition explains a quarter without calls, and is marked confirmed only once someone confirmed it', () => {
    const disposition = { status: 'NOT_AVAILABLE', reason: 'The company holds no quarterly earnings calls', confirmedBy: 'owner', evidence: [] };
    expect(callQuarterStatus({ period, docs: [], disposition })).toMatchObject({ status: 'NOT_AVAILABLE', confirmed: true, reason: disposition.reason });
    const removed = call({ status: 'INCOMPLETE', attempts: 5, source_url: 'https://issuer.example/q1.mp3',
      last_error: 'recording transcription: Failed to download audio stream: 404 Not Found' });
    expect(callQuarterStatus({ period, docs: [removed], disposition })).toMatchObject({ status: 'NOT_AVAILABLE', confirmed: true });
  });
});

describe('summary', () => {
  it('counts each status and lists only what the pipeline still owes or needs a decision on', () => {
    const shares = [{ ticker: 'AAA', results: { [period]: { status: 'AVAILABLE' }, '2025-03-31': { status: 'PENDING', reason: 'r' } },
      calls: { [period]: { status: 'NOT_AVAILABLE', reason: 'n' }, '2025-03-31': { status: 'NEEDS_REVIEW', reason: 'x' } } }];
    const s = summarizeCoverage(shares);
    expect(s.results).toMatchObject({ AVAILABLE: 1, PENDING: 1 });
    expect(s.calls).toMatchObject({ NOT_AVAILABLE: 1, NEEDS_REVIEW: 1 });
    expect(s.open.map(o => `${o.ticker} ${o.kind} ${o.period} ${o.status}`)).toEqual(['AAA RESULTS 2025-03-31 PENDING', 'AAA CALL 2025-03-31 NEEDS_REVIEW']);
  });
});
