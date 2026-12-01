/**
 * Guidance trajectory and management delivery, from the 2-year guidance history (guidance_history_documents).
 *
 * For each share, metric and fiscal year: the ORIGINAL guide, every later version (raised / cut / maintained) with its quote and
 * filing, the in-year pacing on each half-year / nine-month statement, and the year-end outcome on the full-year statement
 * (MET / PARTIAL / MISSED), judged on the ORIGINAL guide (the credibility test) and on the final one.
 * Then a per-share delivery record: does management deliver what it guides, or promise more than it delivers?
 *
 * Provisional: the guides are unreviewed, exact-quote-validated extractions; the outcomes come from the deterministic parser on
 * the filed statement (our EBITDA excludes other income). Pure; no ticker-specific logic.
 */
import { ledgerClaimToGuide } from './guidance-fulfilment.service.js';
import { paceStructuredGuide } from './guidance-pacing.service.js';
import { quarterEndBefore } from './financial-validator.service.js';

export const DELIVERY = { minJudged: 2, deliversShare: 0.75, overPromisesShare: 0.34, changeTolerancePct: 0.02 };
const KIND_TEXT = { REVENUE_GROWTH: 'Revenue growth', REVENUE_ABS: 'Revenue', EBITDA_MARGIN: 'EBITDA margin', EBITDA_GROWTH: 'EBITDA growth', PAT_GROWTH: 'Profit growth' };

const fyOfDate = date => {
  const d = new Date(date);
  if (Number.isNaN(d.getTime())) return null;
  const ist = new Date(d.getTime() + 5.5 * 3600000);
  return `FY${String(ist.getUTCMonth() + 1 >= 4 ? ist.getUTCFullYear() + 1 : ist.getUTCFullYear()).slice(2)}`;
};
const fyOfPeriodEnd = periodEnd => fyOfDate(`${String(periodEnd).slice(0, 10)}T12:00:00Z`);
const iso = date => new Date(date).toISOString().slice(0, 10);
const mid = g => (g.lo + g.hi) / 2;
const banded = g => g.hi > g.lo;

/** Statements by period (latest filing of a period wins: a revised statement replaces the first one). */
export function statementsByPeriod(documents = []) {
  const byKey = new Map();
  for (const d of documents) {
    if (d.doc_kind !== 'RESULTS' || d.status !== 'COMPLETE' || !d.statement) continue;
    // a layout whose header dates were unreadable still reports the quarter that ended before its filing (the parser's own hint)
    const s = d.statement.quarterEnded ? d.statement : { ...d.statement, quarterEnded: quarterEndBefore(d.filing_date), quarterEndedInferred: true };
    if (!s.quarterEnded) continue;
    const key = `${String(s.fyEnded || s.quarterEnded).slice(0, 10)}|${s.ytdMonths || (s.fyEnded ? 12 : 3)}`;
    const prev = byKey.get(key);
    const better = !prev || (s.statementScope === 'CONSOLIDATED' && prev.fin.statementScope !== 'CONSOLIDATED') ||
      (s.statementScope === prev.fin.statementScope && Date.parse(d.filing_date) > Date.parse(prev.filingDate));
    if (better) byKey.set(key, { fin: s, filingDate: d.filing_date, url: d.source_url });
  }
  return [...byKey.values()].sort((a, b) => String(a.fin.quarterEnded).localeCompare(String(b.fin.quarterEnded)));
}

/** Every paceable guide stated in the calls / decks, with the fiscal year it targets (relative wording = the filing's year). */
export function guidesFromDocuments(documents = []) {
  const guides = [];
  for (const d of documents) {
    if (d.doc_kind === 'RESULTS' || !['COMPLETE', 'INCOMPLETE'].includes(d.status)) continue;
    const filingFy = fyOfDate(d.filing_date);
    for (const claim of d.claims || []) {
      const g = ledgerClaimToGuide({ ...claim, tier: 'DISCOVERED_CANDIDATE', sourceUrl: claim.sourceUrl || d.source_url }, { currentFy: filingFy });
      if (g.skip) continue;
      guides.push({ kind: g.kind, fy: g.fy, lo: g.lo, hi: g.hi, filingDate: d.filing_date, docKind: d.doc_kind, quote: g.statement,
        url: claim.sourceUrl || d.source_url, flags: g.flags || [], readStatus: d.status });
    }
  }
  return guides.sort((a, b) => Date.parse(a.filingDate) - Date.parse(b.filingDate));
}

/** One version per filing day (a call and its deck on the same day are one statement of the guide); a band beats a bare floor. */
function versionsOf(guides) {
  const byDay = new Map();
  for (const g of guides) {
    const day = iso(g.filingDate);
    const prev = byDay.get(day);
    if (!prev || (banded(g) && !banded(prev))) byDay.set(day, g);
  }
  const versions = [];
  for (const g of [...byDay.values()].sort((a, b) => Date.parse(a.filingDate) - Date.parse(b.filingDate))) {
    const last = versions[versions.length - 1];
    let change = 'INITIAL';
    if (last) {
      const d = mid(g) - mid(last);
      change = Math.abs(d) <= Math.max(0.05, Math.abs(mid(last)) * DELIVERY.changeTolerancePct) ? 'MAINTAINED' : d > 0 ? 'RAISED' : 'CUT';
    }
    versions.push({ date: iso(g.filingDate), lo: g.lo, hi: g.hi, change, quote: g.quote, url: g.url, docKind: g.docKind, flags: g.flags });
  }
  return versions;
}

const band = (kind, lo, hi) => {
  const suffix = kind === 'REVENUE_ABS' ? ' Cr' : '%';
  const prefix = kind === 'REVENUE_ABS' ? '₹' : '';
  return hi > lo ? `${prefix}${lo}–${hi}${suffix}` : `${prefix}${lo}${suffix}`;
};

/** The trajectory of every (metric, fiscal year) guide of one share. */
export function buildShareTrajectory({ ticker, documents = [], asOf = new Date().toISOString() } = {}) {
  const statements = statementsByPeriod(documents);
  const guides = guidesFromDocuments(documents);
  const groups = new Map();
  for (const g of guides) (groups.get(`${g.kind}|${g.fy}`) || groups.set(`${g.kind}|${g.fy}`, []).get(`${g.kind}|${g.fy}`)).push(g);
  const currentFy = fyOfDate(asOf);
  const tracks = [];
  for (const [key, list] of groups) {
    const [kind, fy] = key.split('|');
    const versions = versionsOf(list);
    const original = versions[0], final = versions[versions.length - 1];
    const fyStatement = statements.find(s => s.fin.fyEnded && fyOfPeriodEnd(s.fin.fyEnded) === fy);
    const judge = v => fyStatement ? paceStructuredGuide({ kind, lo: v.lo, hi: v.hi, fy, fin: fyStatement.fin }) : null;
    const originalOutcome = judge(original), finalOutcome = final === original ? originalOutcome : judge(final);
    const pacing = statements.filter(s => !s.fin.fyEnded && [6, 9].includes(s.fin.ytdMonths) && fyOfPeriodEnd(s.fin.quarterEnded) === fy)
      .map(s => ({ s, item: paceStructuredGuide({ kind, lo: final.lo, hi: final.hi, fy, fin: s.fin }) }))
      .filter(x => x.item).map(x => ({ asOf: String(x.s.fin.quarterEnded).slice(0, 10), ytd: x.item.ytdLabel, status: x.item.status,
        line: String(x.item.line || '').replace(/\*/g, ''), url: x.s.url }));
    const fyNum = Number(fy.slice(2)), curNum = Number(String(currentFy).slice(2));
    let state;
    if (originalOutcome) state = 'JUDGED';
    else if (fyNum < curNum) state = fyStatement ? 'NOT_COMPARABLE' : 'FULL_YEAR_STATEMENT_NOT_READ';
    else if (fyNum === curNum) state = 'IN_PROGRESS';
    else state = 'FUTURE';
    tracks.push({ kind, fy, label: KIND_TEXT[kind] || kind, versions,
      original: { date: original.date, text: band(kind, original.lo, original.hi), quote: original.quote, url: original.url },
      final: { date: final.date, text: band(kind, final.lo, final.hi) },
      raised: versions.filter(v => v.change === 'RAISED').length, cut: versions.filter(v => v.change === 'CUT').length,
      state, outcomeOnOriginal: originalOutcome ? { status: originalOutcome.status, line: String(originalOutcome.line || '').replace(/\*/g, '') } : null,
      outcomeOnFinal: finalOutcome ? { status: finalOutcome.status, line: String(finalOutcome.line || '').replace(/\*/g, '') } : null,
      pacing, fullYearStatementUrl: fyStatement?.url || null });
  }
  tracks.sort((a, b) => a.fy.localeCompare(b.fy) || a.kind.localeCompare(b.kind));
  return { ticker, tracks, delivery: deliveryRecord(tracks), coverage: coverageOf(documents), statementsRead: statements.length };
}

/** Does management deliver the guides it gives? Judged on ORIGINAL full-year guides only. */
export function deliveryRecord(tracks = []) {
  const judged = tracks.filter(t => t.outcomeOnOriginal && ['MET', 'PARTIAL', 'MISSED'].includes(t.outcomeOnOriginal.status));
  const met = judged.filter(t => t.outcomeOnOriginal.status === 'MET').length;
  const partial = judged.filter(t => t.outcomeOnOriginal.status === 'PARTIAL').length;
  const missed = judged.filter(t => t.outcomeOnOriginal.status === 'MISSED').length;
  const cuts = tracks.reduce((n, t) => n + t.cut, 0), raises = tracks.reduce((n, t) => n + t.raised, 0);
  const inProgress = tracks.filter(t => t.state === 'IN_PROGRESS');
  const behindNow = inProgress.filter(t => ['BEHIND'].includes(t.pacing[t.pacing.length - 1]?.status)).length;
  const aheadNow = inProgress.filter(t => ['AHEAD', 'ON_TRACK'].includes(t.pacing[t.pacing.length - 1]?.status)).length;
  let label;
  if (judged.length >= DELIVERY.minJudged) {
    const share = (met + 0.5 * partial) / judged.length;
    label = share >= DELIVERY.deliversShare ? 'DELIVERS_ON_GUIDANCE' : share <= DELIVERY.overPromisesShare ? 'PROMISES_MORE_THAN_DELIVERS' : 'MIXED_DELIVERY';
  } else if (judged.length === 1) label = `ONE_GUIDE_JUDGED_${judged[0].outcomeOnOriginal.status}`;
  else if (tracks.length) label = 'NO_FULL_YEAR_GUIDE_JUDGED_YET';
  else label = 'NO_NUMERIC_GUIDANCE_FOUND';
  return { label, judged: judged.length, met, partial, missed, raises, cuts, inProgress: inProgress.length, aheadNow, behindNow };
}

function coverageOf(documents) {
  const out = { CALL: {}, DECK: {}, RESULTS: {} };
  for (const d of documents) out[d.doc_kind][d.status] = (out[d.doc_kind][d.status] || 0) + 1;
  return out;
}

const DELIVERY_ORDER = ['DELIVERS_ON_GUIDANCE', 'ONE_GUIDE_JUDGED_MET', 'MIXED_DELIVERY', 'ONE_GUIDE_JUDGED_PARTIAL', 'NO_FULL_YEAR_GUIDE_JUDGED_YET', 'ONE_GUIDE_JUDGED_MISSED', 'PROMISES_MORE_THAN_DELIVERS', 'NO_NUMERIC_GUIDANCE_FOUND'];
export function buildPortfolioTrajectory({ documents = [], jobs = [], asOf = new Date().toISOString() } = {}) {
  const byTicker = new Map();
  for (const d of documents) (byTicker.get(d.ticker) || byTicker.set(d.ticker, []).get(d.ticker)).push(d);
  const jobByTicker = new Map(jobs.map(j => [j.ticker, j]));
  const shares = [...new Set([...byTicker.keys(), ...jobByTicker.keys()])]
    .map(ticker => ({ ...buildShareTrajectory({ ticker, documents: byTicker.get(ticker) || [], asOf }), job: jobByTicker.get(ticker) || null }));
  return shares.sort((a, b) => DELIVERY_ORDER.indexOf(a.delivery.label) - DELIVERY_ORDER.indexOf(b.delivery.label) || a.ticker.localeCompare(b.ticker));
}

export function trajectoryMarkdown(shares = []) {
  if (!shares.length) return [];
  const lines = ['## Guidance trajectory and management delivery (2 years)', '',
    'Each full-year guide found in two years of calls and presentations: the original figure, later raises/cuts, in-year pacing, and the year-end outcome on the filed full-year statement. Delivery is judged on the ORIGINAL guide. Provisional: guides are unreviewed exact-quote extractions; outcomes use our parser (EBITDA excludes other income).', '',
    '| Share | Delivery record | Original guides judged (met / partial / missed) | Raised / cut | Current year now | Documents read (calls / decks / results) |', '|---|---|---|---|---|---|'];
  for (const s of shares) {
    const d = s.delivery, c = s.coverage;
    const read = k => `${c[k].COMPLETE || 0}${c[k].INCOMPLETE ? `+${c[k].INCOMPLETE} partial` : ''}`;
    lines.push(`| ${s.ticker} | ${d.label} | ${d.judged} (${d.met} / ${d.partial} / ${d.missed}) | ${d.raises} / ${d.cuts} | ${d.inProgress ? `${d.aheadNow} on track, ${d.behindNow} behind of ${d.inProgress}` : '—'} | ${read('CALL')} / ${read('DECK')} / ${read('RESULTS')}${s.job ? ` (job ${s.job.status})` : ''} |`);
  }
  lines.push('');
  for (const s of shares) {
    if (!s.tracks.length) continue;
    lines.push(`### ${s.ticker} guidance trajectory`, '');
    for (const t of s.tracks) {
      const chain = t.versions.map(v => `${v.date} ${band(t.kind, v.lo, v.hi)}${v.change === 'INITIAL' ? '' : ` (${v.change.toLowerCase()})`}`).join(' → ');
      const outcome = t.outcomeOnOriginal ? `original guide **${t.outcomeOnOriginal.status}** (${t.outcomeOnOriginal.line})${t.outcomeOnFinal && t.outcomeOnFinal !== t.outcomeOnOriginal ? `; final guide ${t.outcomeOnFinal.status}` : ''}` :
        t.pacing.length ? `in progress: ${t.pacing[t.pacing.length - 1].line}` : t.state.replace(/_/g, ' ').toLowerCase();
      lines.push(`- **${t.fy} ${t.label}:** ${chain}. ${outcome}. Original: “${String(t.original.quote).slice(0, 220)}”${t.original.url ? ` ([source](${t.original.url}))` : ''}.`);
    }
    lines.push('');
  }
  return lines;
}
