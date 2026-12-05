/**
 * Prior-quarter alert audit (pure). The exchange's own record of what each share filed (the NSE dated archive) is matched to what the
 * pipeline stored, decided and sent, so a results season can be replayed without sending anything: every material filing ends up
 * alerted, folded into a digest, suppressed with a stored reason, still processing, or missing, with its intake and alert delays.
 */
import { classifyHistoryFiling } from './guidance-history.service.js';
import { alertState } from './dashboard.service.js';

const EVENT_RE = /order|contract|letter of award|\bLoA\b|acquisition|acquire|merger|amalgamation|demerger|scheme of arrangement|credit rating|commissioning|commercial (?:production|operation)|capacity|expansion|capex|preferential|\bqip\b|rights issue|fund ?rais|press release|\bmou\b|memorandum of understanding|joint venture|resignation of (?:the )?(?:ceo|cfo|managing director|chief)|change in management|litigation|penalty|show cause|search|inspection|fraud|default/i;
const PROCEDURAL_RE = /board meeting intimation|intimation of (?:the )?board meeting|prior intimation|newspaper|trading window|shareholders? meeting|postal ballot|esop|esos|esps|loss of share|duplicate share|investor complaint|compliance certificate|scrutini[sz]er|voting result|record date|book closure|change in (?:registered office|rta)|xbrl/i;
const SENT_STATES = new Set(['SENT', 'FOLDED_INTO_DIGEST']);
const STUCK_STATES = new Set(['PROCESSING', 'NEEDS_REVIEW', 'FAILED_RETRYING', 'PARKED_RETRYING']);
const TWIN_WINDOW_MS = 3 * 3600000;
const BACKFILL_MINUTES = 24 * 60;   // stored a day or more after filing: a backfill, not live intake

/** RESULTS | CALL | DECK | EVENT, or null for a procedural notice. */
export function auditKind({ title = '', attachment_url = '', summary = '', filing_category = '' } = {}) {
  const t = String(title);
  if (PROCEDURAL_RE.test(t)) return null;
  const history = classifyHistoryFiling({ title: t, attachment_url, filing_category, summary });
  if (history) return history;
  if (EVENT_RE.test(`${t} ${summary}`) || ['ORDER_WIN', 'CAPEX_COMMISSIONING', 'CREDIT_EVENT', 'REGULATORY_ACTION', 'SCHEME_OF_ARRANGEMENT', 'CAPITAL_RAISE'].includes(filing_category)) return 'EVENT';
  return null;
}

const fileName = url => String(url || '').split(/[?#]/)[0].split('/').pop()?.toLowerCase() || '';
const minutesBetween = (from, to) => (from && to ? Math.round((Date.parse(to) - Date.parse(from)) / 60000) : null);
const stateOf = r => alertState({ ...r, foreign: r.foreign ?? (r.event_analysis?.foreign_filing ? String(r.event_analysis.foreign_filing) : undefined) });
const STATE_RANK = ['SENT', 'FOLDED_INTO_DIGEST', 'WAITING_FOR_DIGEST', 'ON_EVENING_BOARD', 'PROCESSING', 'PARKED_RETRYING', 'FAILED_RETRYING', 'NEEDS_REVIEW', 'NO_ALERT', 'BACKFILLED', 'FOREIGN_SET_ASIDE'];

function percentile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(p * (sorted.length - 1) + 0.5))];
}
const spread = values => ({ n: values.length, median: percentile(values, 0.5), p90: percentile(values, 0.9), max: values.length ? Math.max(...values) : null });

/**
 * @param {{ expected: {ticker, filedAt, title, url, ids?: string[], text?: string}[], stored: object[], now?: Date }} input
 *   expected: material and non-material NSE filings of the window; stored: corporate_announcements rows of the same window, with
 *   alert_sent_at / digest_sent_at / alert_pending / digest_folded ... lifted from event_analysis.
 */
export function auditQuarterAlerts({ expected = [], stored = [], now = new Date() }) {
  const used = new Set();
  const items = [];
  const byTicker = new Map();
  for (const r of stored) {
    if (!byTicker.has(r.ticker)) byTicker.set(r.ticker, []);
    byTicker.get(r.ticker).push(r);
  }
  const gap = (r, filing) => Math.abs(Date.parse(r.filing_date) - Date.parse(filing.filedAt));
  const kindOf = r => auditKind({ title: r.title, attachment_url: r.attachment_url, summary: r.summary, filing_category: r.filing_category });
  const material = expected.map(filing => ({ ...filing, kind: auditKind({ title: filing.title, attachment_url: filing.url, summary: filing.text }) }))
    .filter(filing => filing.kind);
  // 1. the filing's own stored rows (its NSE id or file name)
  const exact = material.map(filing => {
    const ids = new Set((filing.ids || []).map(String));
    const name = fileName(filing.url);
    const rows = (byTicker.get(filing.ticker) || []).filter(r => !used.has(r.id) && (ids.has(String(r.source_id)) || (name && fileName(r.attachment_url) === name)));
    rows.forEach(r => used.add(r.id));
    return rows;
  });
  // 2. at most one copy from the other exchange per filing, nearest in time first (several same-day notices stay separate)
  const twin = material.map(() => null);
  const pairs = [];
  material.forEach((filing, i) => {
    for (const r of byTicker.get(filing.ticker) || []) {
      if (!used.has(r.id) && gap(r, filing) <= TWIN_WINDOW_MS && kindOf(r) === filing.kind) pairs.push({ i, r, d: gap(r, filing) });
    }
  });
  for (const { i, r } of pairs.sort((a, b) => a.d - b.d)) {
    if (twin[i] || used.has(r.id)) continue;
    twin[i] = r;
    used.add(r.id);
  }
  material.forEach((filing, i) => {
    // 3. a copy the scanner skipped as a content duplicate names the copy it processed: that copy's outcome is this filing's
    const own = [...exact[i], ...(twin[i] ? [twin[i]] : [])];
    const originals = own.map(r => (r.summary || '').match(/^Duplicate of an already processed filing \((.+)\)\.?$/)?.[1]).filter(Boolean);
    const followed = (byTicker.get(filing.ticker) || []).filter(r => !used.has(r.id) && originals.includes(r.title) && gap(r, filing) <= TWIN_WINDOW_MS);
    followed.forEach(r => used.add(r.id));
    // every copy was skipped as a duplicate of a filing another item already reports (several NSE filings of one outcome)
    const copyOf = own.length > 0 && !followed.length && originals.length === own.length &&
      (byTicker.get(filing.ticker) || []).some(r => used.has(r.id) && !own.includes(r) && originals.includes(r.title) && gap(r, filing) <= TWIN_WINDOW_MS);
    items.push(describe({ ticker: filing.ticker, kind: filing.kind, filedAt: filing.filedAt, title: filing.title, url: filing.url,
      matchedBy: exact[i].length ? 'id' : twin[i] ? 'twin' : 'none', matches: [...own, ...followed], copyOf, now }));
  });
  for (const r of stored) {
    if (used.has(r.id)) continue;
    const kind = auditKind({ title: r.title, attachment_url: r.attachment_url, summary: r.summary, filing_category: r.filing_category });
    if (!kind || /^Duplicate of an already processed filing/.test(r.summary || '')) continue;
    items.push(describe({ ticker: r.ticker, kind, filedAt: new Date(r.filing_date).toISOString(), title: r.title, url: r.attachment_url,
      matchedBy: 'stored-only', matches: [r], now }));
  }

  const exceptions = { MISSED_INTAKE: [], LATE_INTAKE: [], ARCHIVED_UNREAD: [], STUCK: [], DUPLICATE_ALERT: [], RESULTS_NOT_ALERTED: [] };
  for (const item of items) {
    if (item.matchedBy === 'none') { exceptions.MISSED_INTAKE.push(item); continue; }
    if (item.intakeMinutes > 60) exceptions.LATE_INTAKE.push(item);
    if (item.archivedUnread) exceptions.ARCHIVED_UNREAD.push(item);
    if (STUCK_STATES.has(item.state) && Date.parse(now) - Date.parse(item.filedAt) > 24 * 3600000) exceptions.STUCK.push(item);
    if (item.sentCount > 1) exceptions.DUPLICATE_ALERT.push(item);
    if (item.kind === 'RESULTS' && item.state === 'NO_ALERT' && !item.archivedUnread) exceptions.RESULTS_NOT_ALERTED.push(item);
  }
  const live = items.filter(i => i.intakeMinutes !== null && i.intakeMinutes >= 0 && i.intakeMinutes < BACKFILL_MINUTES);
  return {
    items,
    exceptions,
    latency: {
      intakeMinutes: spread(live.map(i => i.intakeMinutes)),
      alertMinutes: spread(live.filter(i => i.alertMinutes !== null).map(i => i.alertMinutes)),
    },
  };
}

function describe({ ticker, kind, filedAt, title, url, matchedBy, matches, copyOf = false, now }) {
  // a row a history load stored a day or more after filing with the sent flag but no alert time was never sent
  const effective = r => {
    const s = stateOf(r);
    const late = Date.parse(r.created_at) - Date.parse(filedAt) >= BACKFILL_MINUTES * 60000;
    return SENT_STATES.has(s) && !(r.alert_sent_at || r.digest_sent_at) && late ? 'BACKFILLED' : s;
  };
  const states = matches.map(effective);
  const archived = r => /^Archived without alert/.test(r.summary || '');
  const rank = r => STATE_RANK.indexOf(effective(r)) * 2 + (archived(r) ? 1 : 0);   // within a state, a copy that was read wins
  const best = matches.length ? [...matches].sort((a, b) => rank(a) - rank(b))[0] : null;
  const state = copyOf ? 'COPY_OF_PROCESSED' : best ? effective(best) : 'NOT_STORED';
  const createdAt = matches.length ? matches.map(r => new Date(r.created_at).toISOString()).sort()[0] : null;
  const sentAt = best?.alert_sent_at || best?.digest_sent_at || null;
  return {
    ticker, kind, filedAt, title, url, matchedBy, state,
    storedRows: matches.length,
    copies: matches.map((r, i) => ({ id: r.id, exchange: /bseindia/i.test(r.attachment_url || '') ? 'BSE' : 'NSE', title: r.title, state: states[i],
      createdAt: new Date(r.created_at).toISOString(), alertSentAt: r.alert_sent_at || r.digest_sent_at || null })),
    sentCount: states.filter(s => SENT_STATES.has(s)).length,
    intakeMinutes: minutesBetween(filedAt, createdAt),
    alertMinutes: SENT_STATES.has(state) ? minutesBetween(filedAt, sentAt) : null,
    archivedUnread: matches.length > 0 && matches.every(archived),
    reason: best ? String(best.summary || '').slice(0, 160) : null,
    ageDays: Math.round((Date.parse(now) - Date.parse(filedAt)) / 86400000),
  };
}
