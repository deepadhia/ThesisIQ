/**
 * Guidance progress and management delivery record for the RESULTS alert (display only).
 *
 * Built from the 2-year guidance history (guidance_history_documents: exact-quote guides from calls / decks, statements from
 * filed results) through guidance-trajectory.service.js, with THIS filing's verified statement added so the in-year pacing (or the
 * year-end outcome on a March-quarter statement) is read on the numbers being alerted.
 *
 * It never changes the verdict, conviction, gate or allocation decision (AGENTS.md I7, I21): it replaces only the legacy
 * "guidance pacing" / "track record" lines, which come from the noisy management_commitments table. Behind the switch
 * RESULTS_GUIDANCE_RECORD=on (default off); any failure or timeout leaves the legacy section in place.
 */
import { buildShareTrajectory } from './guidance-trajectory.service.js';
import { compactStatement, loadGuidanceHistory } from './guidance-history.service.js';
import { auditLegacyPacingRow } from './guidance-fulfilment.service.js';

/** Legacy pacing items ({ kind, fy, status, line, statement, guidedText }) with the guidance-fulfilment audit flags attached. */
export function auditLegacyItems(items = [], fin = null) {
  return items.map(item => {
    let flags;
    try {
      flags = auditLegacyPacingRow({ statement: item.statement, kind: item.kind, status: item.status, guided_text: item.guidedText, fiscal_year: item.fy }, { fin });
    } catch { flags = ['AUDIT_FAILED']; }
    return { ...item, flags };
  });
}

export const resultsGuidanceRecordEnabled = (env = process.env) => String(env.RESULTS_GUIDANCE_RECORD || 'off').toLowerCase() === 'on';
export const RECORD_LIMITS = { maxCurrentLines: 3, maxNextYearLines: 1, loadTimeoutMs: 5000 };

const fyOfPeriodEnd = (periodEnd) => {
  const s = String(periodEnd || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const [y, m] = s.split('-').map(Number);
  return `FY${String(m >= 4 ? y + 1 : y).slice(2)}`;
};
const nextFy = fy => (fy ? `FY${String(Number(fy.slice(2)) + 1).padStart(2, '0')}` : null);
// inserted text must not open Markdown entities in the Telegram message (the plain-text fallback would still deliver it)
const plain = s => String(s ?? '').replace(/[*_`[\]]/g, '').replace(/\s+/g, ' ').trim();
const link = url => (/^https?:\/\/\S+$/.test(String(url || '')) ? ` [source](${url})` : '');

const DELIVERY_TEXT = {
  DELIVERS_ON_GUIDANCE: 'delivers on its guidance',
  MIXED_DELIVERY: 'mixed delivery',
  PROMISES_MORE_THAN_DELIVERS: 'promises more than it delivers',
  ONE_GUIDE_JUDGED_MET: 'one original guide judged: met',
  ONE_GUIDE_JUDGED_PARTIAL: 'one original guide judged: partly met',
  ONE_GUIDE_JUDGED_MISSED: 'one original guide judged: missed',
  ONLY_MID_YEAR_GUIDES_JUDGED: 'only mid-year guides judged (originals not captured)',
  NO_FULL_YEAR_GUIDE_JUDGED_YET: 'no full-year guide judged yet',
  NO_NUMERIC_GUIDANCE_FOUND: 'no source-linked full-year guide found yet'
};
// a record line that would only say "nothing judged" adds a line to the alert and no information
const EMPTY_RECORD = new Set(['NO_FULL_YEAR_GUIDE_JUDGED_YET', 'NO_NUMERIC_GUIDANCE_FOUND']);

/** When the guide in force was set, and how; the date shown is always the filing the source link opens. */
function changeNote(track) {
  const latest = track.versions[track.versions.length - 1];
  const moves = track.versions.filter(v => v.change === 'RAISED' || v.change === 'CUT');
  const lastMove = moves[moves.length - 1];
  if (lastMove === latest) {
    const before = track.versions[track.versions.indexOf(lastMove) - 1];
    return `${lastMove.change === 'RAISED' ? 'raised' : 'cut'} ${lastMove.date} from ${plain(trackBand(track, before))}`;
  }
  return latest.date === track.original.date ? `guided ${latest.date}` : `first guided ${track.original.date}, restated ${latest.date}`;
}
// "🟢 AHEAD — Revenue growth FY27 guide 20–25% growth: H1 +33.7%; ..." -> "H1 +33.7%; ..." (the guide is already named)
const resultPart = (line) => {
  const s = String(line || '');
  const dash = s.indexOf('—');
  const colon = s.indexOf(': ', dash < 0 ? 0 : dash);
  return plain(colon >= 0 ? s.slice(colon + 2) : s);
};
const family = kind => (kind === 'REVENUE_ABS' || kind === 'REVENUE_GROWTH' ? 'REVENUE' : kind);
// legacy pacing (from management_commitments) flags that make an item wrong, not merely unlinked (guidance-fulfilment audit)
const HARD_LEGACY_FLAGS = /^(?:NOT_A_FORWARD_GUIDE|VOLUME_NOT_REVENUE|STATEMENT_SCOPE_|MARGIN_BASIS_DIFFERS|REJECTED_BY_CURRENT_GUARDS)/;
function trackBand(track, v) {
  const abs = track.kind === 'REVENUE_ABS';
  const lo = abs ? `₹${v.lo}` : `${v.lo}`;
  return v.hi > v.lo ? `${lo}–${v.hi}${abs ? ' Cr' : '%'}` : `${lo}${abs ? ' Cr' : '%'}`;
}

/**
 * Pure. documents: guidance_history_documents rows of ONE share; fin: this filing's statement when its numbers are verified
 * (null otherwise: only the record line is shown, never a pacing read on unverified figures); filing: { id, date, url };
 * legacyItems: the legacy pacing items of this filing ({ kind, fy, status, line, statement, guidedText }) with their audit flags
 * ({ ...item, flags }): kept only for a metric the source-linked lines do not cover and only without a hard flag, labelled as
 * not yet linked to a source quote. Returns { section, lines, delivery, periodFy, keptLegacy, droppedLegacy }.
 */
export function buildResultsGuidanceRecord({ ticker, documents = [], fin = null, filing = null, legacyItems = [], asOf = new Date().toISOString() } = {}) {
  const statement = fin ? compactStatement(fin) : null;
  const usable = statement && Number(statement.revenue) > 0 && (statement.ytdMonths || statement.fyEnded);
  const docs = usable
    ? [...documents.filter(d => !filing?.id || d.announcement_id !== filing.id),
      { ticker, announcement_id: filing?.id || null, doc_kind: 'RESULTS', status: 'COMPLETE', filing_date: filing?.date || asOf, source_url: filing?.url || null, statement }]
    : documents;
  const share = buildShareTrajectory({ ticker, documents: docs, asOf });
  const periodFy = usable ? fyOfPeriodEnd(statement.fyEnded || statement.quarterEnded) : null;
  const periodEnd = usable ? String(statement.quarterEnded || statement.fyEnded || '').slice(0, 10) : null;
  const lines = [];
  const covered = new Set();

  if (periodFy) {
    const current = share.tracks.filter(t => t.fy === periodFy);
    if (statement.fyEnded) {
      // March quarter: the year has ended; the outcome is judged on the ORIGINAL guide (the credibility test)
      for (const t of current.filter(t => t.outcomeOnOriginal).slice(0, RECORD_LIMITS.maxCurrentLines)) {
        const late = t.originalTiming === 'FIRST_SEEN_MID_YEAR' ? ' (first guide seen mid-year; not counted in the record)' : '';
        const fin2 = t.outcomeOnFinal && t.outcomeOnFinal.status !== t.outcomeOnOriginal.status ? `; final guide ${plain(t.final.text)}: ${t.outcomeOnFinal.status}` : '';
        lines.push(`• ${t.fy} ${t.label}, original guide ${plain(t.original.text)} (guided ${t.original.date})${late}: *${t.outcomeOnOriginal.status}* — ${resultPart(t.outcomeOnOriginal.line)}${fin2}${link(t.original.url)}`);
        covered.add(`${family(t.kind)}|${t.fy}`);
      }
    } else {
      for (const t of current.filter(t => t.state === 'IN_PROGRESS')) {
        if (lines.length >= RECORD_LIMITS.maxCurrentLines) break;
        const read = t.pacing.find(p => p.asOf === periodEnd);
        if (!read) continue;
        lines.push(`• ${t.fy} ${t.label} guide ${plain(t.final.text)} (${changeNote(t)}): *${read.status.replace(/_/g, ' ')}* — ${resultPart(read.line)}${link(t.versions[t.versions.length - 1].url)}`);
        covered.add(`${family(t.kind)}|${t.fy}`);
      }
    }
    const ahead = share.tracks.filter(t => t.fy === nextFy(periodFy)).slice(0, RECORD_LIMITS.maxNextYearLines);
    for (const t of ahead) lines.push(`• Next year: ${t.fy} ${t.label} guide ${plain(t.final.text)} (${changeNote(t)})${link(t.versions[t.versions.length - 1].url)}`);
  }

  // legacy pacing items for metrics the source-linked lines do not cover yet (the 2-year backfill is still reading)
  const keptLegacy = [], droppedLegacy = [];
  for (const item of legacyItems) {
    const hard = (item.flags || []).filter(f => HARD_LEGACY_FLAGS.test(f));
    if (hard.length) { droppedLegacy.push({ kind: item.kind, fy: item.fy, flags: hard }); continue; }
    if (covered.has(`${family(item.kind)}|${item.fy}`)) continue;
    if (keptLegacy.some(k => `${family(k.kind)}|${k.fy}` === `${family(item.kind)}|${item.fy}`)) continue;
    keptLegacy.push(item);
  }
  for (const item of keptLegacy.slice(0, RECORD_LIMITS.maxCurrentLines)) {
    lines.push(`• ${plain(item.line)} _(from our commitments table; not yet linked to a source quote)_`);
  }

  const d = share.delivery;
  const judgedText = d.judged ? `${d.met} met, ${d.partial} partly, ${d.missed} missed of ${d.judged} original full-year guide${d.judged === 1 ? '' : 's'}` : null;
  const moves = d.raises || d.cuts ? `; ${d.raises} raise${d.raises === 1 ? '' : 's'}, ${d.cuts} cut${d.cuts === 1 ? '' : 's'} in 2 years` : '';
  const informative = !EMPTY_RECORD.has(d.label) || d.raises || d.cuts;
  const recordLine = (share.tracks.length || lines.length) && informative
    ? `• Track record: ${DELIVERY_TEXT[d.label] || plain(d.label).toLowerCase()}${judgedText ? ` (${judgedText})` : ''}${moves}`
    : null;
  if (!lines.length && !recordLine) return { section: '', lines: [], delivery: d, periodFy, keptLegacy, droppedLegacy };
  const all = [...lines, ...(recordLine ? [recordLine] : [])];
  const section = `\n🧭 *GUIDANCE & DELIVERY (from filed calls and presentations; provisional):*\n${all.join('\n')}\n`;
  return { section, lines: all, delivery: d, periodFy, keptLegacy, droppedLegacy };
}

/** Load the share's stored history (bounded) and build the section. Resolves to null on any failure or timeout. */
export async function loadResultsGuidanceRecord(database, { ticker, fin = null, filing = null, legacyItems = [], asOf, timeoutMs = RECORD_LIMITS.loadTimeoutMs, log = console.warn } = {}) {
  let timer;
  try {
    const history = await Promise.race([
      loadGuidanceHistory(database, { tickers: [ticker] }),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`guidance history load exceeded ${timeoutMs} ms`)), timeoutMs); })
    ]);
    return buildResultsGuidanceRecord({ ticker, documents: history.documents, fin, filing, legacyItems, asOf });
  } catch (err) {
    log(`[GUIDANCE RECORD] ${ticker}: ${err.message}; the legacy guidance section is used`);
    return null;
  } finally { clearTimeout(timer); }
}
