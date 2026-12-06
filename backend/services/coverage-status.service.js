/**
 * Two-year coverage status per share and quarter, for results statements and earnings calls. Every cell gets one status:
 *   AVAILABLE     the data is stored (exchange XBRL, a PDF read with a proven period, a written or transcribed call)
 *   STANDALONE_COMPARATIVE a later filing provides standalone figures for the quarter, separate from consolidated coverage
 *   PENDING       the pipeline still owes it (a filing unread, being retried, or due for the current reader)
 *   NOT_AVAILABLE the source does not exist: nothing was filed, the issuer removed the only file, or a reviewed disposition says so
 *                 (backend/config/coverage-dispositions.json). `confirmed` is true only when someone confirmed the disposition.
 *   NEEDS_REVIEW  the pipeline gave up, the exchange sources conflict, or a results quarter has no filing and no explanation
 * Pure: the caller loads the rows (read-only). No ticker-specific logic; dispositions are data.
 */
import { EXTRACTOR_VERSION, HISTORY, isResumableOcrDeferral } from './guidance-history.service.js';
import { quarterEndBefore } from './financial-validator.service.js';

export const COVERAGE_STATUSES = ['AVAILABLE', 'STANDALONE_COMPARATIVE', 'PENDING', 'NOT_AVAILABLE', 'NEEDS_REVIEW'];
const RETRYING = new Set(['PENDING', 'INCOMPLETE', 'FAILED']);
const RESULTS_REREAD = new Set(['NO_STATEMENT', 'UNREADABLE', 'COMPLETE', 'DUPLICATE']);
const QUARTER_ENDS = [[2, 31], [5, 30], [8, 30], [11, 31]];

/** The last `count` quarter ends whose results deadline (60 days, the longest: the audited year) has passed. */
export function coveragePeriods(now = new Date(), count = 8) {
  const ends = [];
  for (let y = now.getUTCFullYear() - Math.ceil(count / 4) - 1; y <= now.getUTCFullYear(); y++) {
    for (const [m, d] of QUARTER_ENDS) ends.push(Date.UTC(y, m, d));
  }
  return ends.filter(t => t + 60 * 86400000 <= now.getTime()).slice(-count).map(t => new Date(t).toISOString().slice(0, 10));
}

const isRecording = url => /\.(?:mp3|mp4|m4a|wav|aac|ogg)(?:[?#]|$)/i.test(String(url || ''));
const isAgm = ({ title, source_url, attachment_url }) =>
  /\bannual\s+general\s+meeting\b|(?:^|[^a-z])agm(?:[^a-z]|$)/i.test([title, source_url, attachment_url].filter(Boolean).join(' '));
const exhausted = d => RETRYING.has(d.status) && Number(d.attempts || 0) >= HISTORY.maxAttempts && !isResumableOcrDeferral(d.last_error);
const why = d => [d.status, d.skip_reason, d.last_error].filter(Boolean).join(': ').slice(0, 160);

function docStillOwed(d) {
  if (RETRYING.has(d.status)) return !exhausted(d);
  if (d.extractor_version === EXTRACTOR_VERSION) return false;
  if (d.doc_kind === 'RESULTS') return RESULTS_REREAD.has(d.status);   // an older reader's result is re-read by this one
  return d.doc_kind === 'CALL' && d.status === 'SKIPPED';               // an older reader's skipped cover is re-read once
}

function pendingReason(docs, unreadFilings) {
  const parts = [];
  if (unreadFilings) parts.push(`${unreadFilings} filing(s) not yet read`);
  const retrying = docs.filter(d => RETRYING.has(d.status) && docStillOwed(d));
  if (retrying.length) parts.push(`retrying: ${retrying.map(why).join('; ')}`);
  const reread = docs.filter(d => !RETRYING.has(d.status) && docStillOwed(d));
  if (reread.length) parts.push(`${reread.length} read(s) due for the current reader`);
  return parts.join(' | ');
}

const fromDisposition = disposition => ({ status: 'NOT_AVAILABLE', reason: disposition.reason, evidence: disposition.evidence || [],
  confirmed: Boolean(disposition.confirmedBy), disposition: true });

/**
 * One results quarter. `xbrl` is the latest consolidated exchange revision for the period ({ conflict }) or null; `docs` are the
 * history rows that report this quarter (by proven period or by the quarter before their filing date); `unreadFilings` counts
 * classified results filings of the quarter the history table has never read.
 */
export function resultQuarterStatus({ period, xbrl = null, docs = [], unreadFilings = 0, disposition = null }) {
  if (xbrl && !xbrl.conflict) return { status: 'AVAILABLE', source: 'EXCHANGE' };
  const proven = docs.find(d => d.status === 'COMPLETE' && d.statement?.quarterEnded === period &&
    d.statement?.statementScope === 'CONSOLIDATED' && Number.isFinite(d.statement?.revenue));
  if (proven) return { status: 'AVAILABLE', source: 'PDF', sourceUrl: proven.source_url };
  if (xbrl?.conflict) return { status: 'NEEDS_REVIEW', reason: 'exchange XBRL revisions disagree for this period' };
  if (disposition?.status === 'STANDALONE_COMPARATIVE') {
    return { status: disposition.status, reason: disposition.reason, evidence: disposition.evidence };
  }
  if (unreadFilings || docs.some(docStillOwed)) return { status: 'PENDING', reason: pendingReason(docs, unreadFilings) };
  if (disposition?.status === 'NOT_AVAILABLE') return fromDisposition(disposition);
  if (!docs.length) return { status: 'NEEDS_REVIEW', reason: 'no results filing for this quarter in the exchange feed' };
  return { status: 'NEEDS_REVIEW', reason: `reader gave up: ${docs.map(why).join('; ')}` };
}

/** One call quarter. `docs` are the history CALL rows filed in the quarter after `period`. */
export function callQuarterStatus({ period, docs = [], unreadFilings = 0, disposition = null }) {
  docs = docs.filter(d => !isAgm(d));
  const read = docs.find(d => d.status === 'COMPLETE');
  if (read) return { status: 'AVAILABLE', source: isRecording(read.source_url) ? 'RECORDING' : 'TRANSCRIPT', sourceUrl: read.source_url };
  if (unreadFilings || docs.some(docStillOwed)) return { status: 'PENDING', reason: pendingReason(docs, unreadFilings) };
  if (disposition?.status === 'NOT_AVAILABLE') return fromDisposition(disposition);
  const removed = docs.find(d => exhausted(d) && isRecording(d.source_url) && /\b(?:404|410)\b/.test(String(d.last_error || '')));
  if (removed) return { status: 'NOT_AVAILABLE', reason: 'the issuer removed the only recording (HTTP 404) and no transcript was filed',
    evidence: [removed.source_url], confirmed: false };
  const gaveUp = docs.filter(exhausted);
  if (gaveUp.length) return { status: 'NEEDS_REVIEW', reason: `reader gave up: ${gaveUp.map(why).join('; ')}` };
  return { status: 'NOT_AVAILABLE', reason: docs.length ? 'no transcript or recording in the stored exchange feed (only invitations or notices)'
    : 'no transcript or recording in the stored exchange feed', confirmed: false };
}

/** The disposition recorded for a share, kind and period ("*" covers every period). */
export function findDisposition(dispositions = [], ticker, kind, period) {
  return dispositions.find(d => d.ticker === ticker && d.kind === kind && d.period === period) ||
    dispositions.find(d => d.ticker === ticker && d.kind === kind && d.period === '*') || null;
}

/**
 * One share's matrix. `xbrlLatest` is latestConsolidatedRevisions() for the share; `docs` its guidance_history_documents rows;
 * `unread` its classified filings ({ doc_kind, filing_date }) without a history row.
 */
export function buildShareCoverage({ ticker, periods, xbrlLatest = new Map(), docs = [], unread = [], dispositions = [] }) {
  const reportedQuarter = d => quarterEndBefore(d.filing_date);
  const results = {}, calls = {};
  for (const period of periods) {
    const resultDocs = docs.filter(d => d.doc_kind === 'RESULTS' && (d.statement?.quarterEnded === period || reportedQuarter(d) === period));
    results[period] = resultQuarterStatus({ period, xbrl: xbrlLatest.get(period) || null, docs: resultDocs,
      unreadFilings: unread.filter(f => f.doc_kind === 'RESULTS' && reportedQuarter(f) === period).length,
      disposition: findDisposition(dispositions, ticker, 'RESULTS', period) });
    calls[period] = callQuarterStatus({ period, docs: docs.filter(d => d.doc_kind === 'CALL' && reportedQuarter(d) === period),
      unreadFilings: unread.filter(f => f.doc_kind === 'CALL' && reportedQuarter(f) === period && !isAgm(f)).length,
      disposition: findDisposition(dispositions, ticker, 'CALL', period) });
  }
  return { ticker, results, calls };
}

/** Counts per status and the open list (PENDING / NEEDS_REVIEW), results before calls, by share and period. */
export function summarizeCoverage(shares) {
  const count = () => Object.fromEntries(COVERAGE_STATUSES.map(s => [s, 0]));
  const out = { results: count(), calls: count(), open: [] };
  for (const share of shares) {
    for (const [kind, cells, tally] of [['RESULTS', share.results, out.results], ['CALL', share.calls, out.calls]]) {
      for (const [period, cell] of Object.entries(cells)) {
        tally[cell.status] = (tally[cell.status] || 0) + 1;
        if (cell.status === 'PENDING' || cell.status === 'NEEDS_REVIEW') out.open.push({ ticker: share.ticker, kind, period, status: cell.status, reason: cell.reason });
      }
    }
  }
  return out;
}
