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
import { ledgerClaimToGuide, readRelativeRevisionClaim } from './guidance-fulfilment.service.js';
import { paceStructuredGuide } from './guidance-pacing.service.js';
import { isPlausibleResultPeriod, quarterEndBefore } from './financial-validator.service.js';
import { latestConsolidatedRevisions } from './xbrl/integratedStatementReplay.js';

export const DELIVERY = { minJudged: 2, deliversShare: 0.75, overPromisesShare: 0.34, changeTolerancePct: 0.02 };
const KIND_TEXT = { REVENUE_GROWTH: 'Revenue growth', REVENUE_ABS: 'Revenue', EBITDA_MARGIN: 'EBITDA margin', EBITDA_GROWTH: 'EBITDA growth', PAT_GROWTH: 'Profit growth', PAT_ABS: 'Profit' };

const fyOfDate = date => {
  const d = new Date(date);
  if (Number.isNaN(d.getTime())) return null;
  const ist = new Date(d.getTime() + 5.5 * 3600000);
  return `FY${String(ist.getUTCMonth() + 1 >= 4 ? ist.getUTCFullYear() + 1 : ist.getUTCFullYear()).slice(2)}`;
};
const fyOfPeriodEnd = periodEnd => fyOfDate(`${String(periodEnd).slice(0, 10)}T12:00:00Z`);
const iso = date => new Date(date).toISOString().slice(0, 10);
const fyEndDate = fy => (/^FY\d{2}$/.test(String(fy)) ? `20${String(fy).slice(2)}-03-31` : null);
const mid = g => (g.lo + g.hi) / 2;
const banded = g => g.hi > g.lo;

/** Statements by period (latest filing of a period wins: a revised statement replaces the first one). */
export function statementsByPeriod(documents = []) {
  const byKey = new Map();
  for (const d of documents) {
    if (d.doc_kind !== 'RESULTS' || d.status !== 'COMPLETE' || !d.statement) continue;
    if (d.statement.figuresFromOcr && !d.statement.quarterEnded) continue;
    // Legacy native extracts can carry a filing-date estimate when their headers are unreadable.
    const s = d.statement.quarterEnded ? d.statement : { ...d.statement, quarterEnded: quarterEndBefore(d.filing_date), quarterEndedInferred: true };
    if (!s.quarterEnded || !isPlausibleResultPeriod(s.quarterEnded, d.filing_date)) continue;
    const key = `${String(s.fyEnded || s.quarterEnded).slice(0, 10)}|${s.ytdMonths || (s.fyEnded ? 12 : 3)}`;
    const prev = byKey.get(key);
    const better = !prev || (s.statementScope === 'CONSOLIDATED' && prev.fin.statementScope !== 'CONSOLIDATED') ||
      (s.statementScope === prev.fin.statementScope && Date.parse(d.filing_date) > Date.parse(prev.filingDate));
    if (better) byKey.set(key, { fin: s, filingDate: d.filing_date, url: d.source_url });
  }
  return [...byKey.values()].sort((a, b) => String(a.fin.quarterEnded).localeCompare(String(b.fin.quarterEnded)));
}

function exchangeAnnuals(records, cutoff) {
  const revisions = latestConsolidatedRevisions(records, cutoff);
  const annual = new Map();
  for (const [period, { record, conflict }] of revisions) {
    if (conflict || !/^\d{4}-03-31$/.test(period)) continue;
    const { ytd, ixbrlUrl, xbrlUrl } = record.statement;
    const year = Number(period.slice(0, 4));
    const url = ixbrlUrl || xbrlUrl;
    if (!url || ytd?.start !== `${year - 1}-04-01` || ytd?.end !== period ||
        !Number.isFinite(ytd.revenueCr) || ytd.revenueCr <= 0) continue;
    annual.set(year, { record, period, revenue: ytd.revenueCr, ebitda: Number.isFinite(ytd.ebitdaCr) ? ytd.ebitdaCr : null, url });
  }
  return annual;
}

function exchangeAnnualFallback(statements, records, cutoff) {
  const annual = exchangeAnnuals(records, cutoff);
  const consolidatedYears = new Set(statements.filter(s =>
    s.fin.statementScope === 'CONSOLIDATED' && s.fin.fyRevenue > 0).map(s => String(s.fin.fyEnded).slice(0, 10)));
  const recovered = [];
  for (const [year, { record, period, revenue, ebitda, url }] of annual) {
    if (consolidatedYears.has(period)) continue;
    // The exchange annual XML has no prior-year column, and years before the integrated filing (FY24) have no XML: last year's
    // revenue then comes from a consolidated statement that prints it (last year's annual, or this year's half / nine months).
    const prior = annual.get(year - 1) || filedPriorYearRevenue(statements, period);
    const ebitdaPrior = Number.isFinite(prior?.ebitda) ? prior.ebitda : null;
    recovered.push({ filingDate: record.published_at, url, sourceKind: 'EXCHANGE_XBRL', comparisonUrl: prior?.url || null,
      fin: { quarterEnded: period, fyEnded: period, statementScope: 'CONSOLIDATED', fyRevenue: revenue,
        fyOtherIncome: Number.isFinite(record.statement.ytd.otherIncomeCr) ? record.statement.ytd.otherIncomeCr : null,
        fyRevenuePrior: prior?.revenue ?? null,
        fyRevenueYoYGrowthPct: prior ? Number(((revenue - prior.revenue) / prior.revenue * 100).toFixed(9)) : null,
        fyEbitda: ebitda,
        fyEbitdaMarginPct: Number.isFinite(ebitda) && revenue > 0 ? Number((ebitda / revenue * 100).toFixed(2)) : null,
        fyEbitdaPrior: ebitdaPrior,
        fyEbitdaYoYGrowthPct: Number.isFinite(ebitda) && ebitdaPrior > 0 ? Number(((ebitda - ebitdaPrior) / ebitdaPrior * 100).toFixed(2)) : null } });
  }
  return recovered;
}

/** Enrich consolidated annual statements with corroborated XBRL EBITDA (when PDF omitted it) and prior-year EBITDA when missing. */
function enrichConsolidatedEbitda(statements, records, cutoff) {
  const annual = exchangeAnnuals(records, cutoff);
  const enriched = statements.map(s => {
    if (s.fin.statementScope !== 'CONSOLIDATED' || !s.fin.fyEnded || Number.isFinite(s.fin.fyEbitda)) return s;
    const year = Number(String(s.fin.fyEnded).slice(0, 4));
    const xbrl = annual.get(year);
    if (!xbrl || !Number.isFinite(xbrl.ebitda) || !(s.fin.fyRevenue > 0)) return s;
    if (Math.abs(xbrl.revenue - s.fin.fyRevenue) / s.fin.fyRevenue * 100 > CORROBORATION_TOLERANCE_PCT) return s;
    return { ...s, comparisonUrl: s.comparisonUrl || xbrl.url,
      fin: { ...s.fin, fyEbitda: xbrl.ebitda, fyEbitdaMarginPct: Number((xbrl.ebitda / s.fin.fyRevenue * 100).toFixed(2)) } };
  });
  return enriched.map(s => {
    if (s.fin.statementScope !== 'CONSOLIDATED' || !s.fin.fyEnded || !Number.isFinite(s.fin.fyEbitda) || Number.isFinite(s.fin.fyEbitdaPrior)) return s;
    const fy = fyOfPeriodEnd(s.fin.fyEnded);
    const prevFy = `FY${String(Number(fy.slice(2)) - 1).padStart(2, '0')}`;
    const consolidated = enriched.filter(row => row.fin.statementScope === 'CONSOLIDATED');
    const priorAnnual = consolidated.find(row => row.fin.fyEnded && fyOfPeriodEnd(row.fin.fyEnded) === prevFy && row.fin.fyEbitda > 0);
    const interim = !priorAnnual && [...consolidated].reverse().find(row => !row.fin.fyEnded && [6, 9].includes(row.fin.ytdMonths) &&
      fyOfPeriodEnd(row.fin.quarterEnded) === fy && row.fin.fyPriorEbitda > 0);
    const fyEbitdaPrior = priorAnnual ? Number(priorAnnual.fin.fyEbitda) : interim ? Number(interim.fin.fyPriorEbitda) : null;
    if (!(fyEbitdaPrior > 0)) return s;
    return { ...s, fin: { ...s.fin, fyEbitdaPrior, fyEbitdaYoYGrowthPct: Number(((s.fin.fyEbitda - fyEbitdaPrior) / fyEbitdaPrior * 100).toFixed(2)) } };
  });
}

/** Last year's consolidated revenue as a filed statement prints it, for the year ending `period`: its own annual, else this year's YTD. */
function filedPriorYearRevenue(statements, period) {
  const fy = fyOfPeriodEnd(period);
  const prevFy = `FY${String(Number(fy.slice(2)) - 1).padStart(2, '0')}`;
  const consolidated = statements.filter(s => s.fin.statementScope === 'CONSOLIDATED');
  const lastAnnual = consolidated.find(s => s.fin.fyEnded && fyOfPeriodEnd(s.fin.fyEnded) === prevFy && s.fin.fyRevenue > 0);
  if (lastAnnual) return { revenue: Number(lastAnnual.fin.fyRevenue), url: lastAnnual.url || null };
  const interim = [...consolidated].reverse().find(s => !s.fin.fyEnded && [6, 9].includes(s.fin.ytdMonths) &&
    fyOfPeriodEnd(s.fin.quarterEnded) === fy && s.fin.fyPriorRevenue > 0);
  return interim ? { revenue: Number(interim.fin.fyPriorRevenue), url: interim.url || null } : null;
}

// The figure each guide kind is judged on, and the names a LATER statement uses when it reprints that year as its prior year.
const CHECK_FIELDS = {
  REVENUE_GROWTH: [['fyRevenue', 'fyRevenuePrior', 'fyPriorRevenue']],
  REVENUE_ABS: [['fyRevenue', 'fyRevenuePrior', 'fyPriorRevenue']],
  EBITDA_MARGIN: [['fyEbitda', 'fyEbitdaPrior', 'fyPriorEbitda'], ['fyRevenue', 'fyRevenuePrior', 'fyPriorRevenue']],
  EBITDA_GROWTH: [['fyEbitda', 'fyEbitdaPrior', 'fyPriorEbitda']],
  PAT_GROWTH: [['fyPat', 'fyPatPrior', 'fyPriorPat']],
  PAT_ABS: [['fyPat', 'fyPatPrior', 'fyPriorPat']]
};
export const CORROBORATION_TOLERANCE_PCT = 2;

/**
 * Is a full-year statement's figure confirmed by a later filing? The next year's annual statement and its half-year / nine-month
 * statements reprint this year as their prior-year column. Same accounting scope only. Any disagreement beyond the tolerance
 * means one of the two reads is wrong (a misread column, a different basis): the year is not judged. A small restatement within
 * the tolerance is accepted. No later statement read yet: SINGLE_STATEMENT (judged, but labelled).
 */
export function corroborateFullYear(kind, fyStatement, statements = []) {
  const own = fyStatement.fin;
  const fields = CHECK_FIELDS[kind] || [];
  // A baseline taken from another annual filing is not a comparative column reprinted by this filing.
  const later = statements.filter(s => s !== fyStatement && s.sourceKind !== 'EXCHANGE_XBRL' && s.fin.statementScope === own.statementScope &&
    String(s.fin.fyEnded || s.fin.quarterEnded) > String(own.fyEnded));
  const checks = [];
  const nextFy = `FY${String(Number(fyOfPeriodEnd(own.fyEnded).slice(2)) + 1).padStart(2, '0')}`;
  for (const [field, ...priorNames] of fields) {
    const value = Number(own[field]);
    if (!(Math.abs(value) > 0)) continue;
    for (const s of later) {
      // only the statement whose prior year IS this year: the next fiscal year's annual or year-to-date statement
      if (fyOfPeriodEnd(s.fin.fyEnded || s.fin.quarterEnded) !== nextFy) continue;
      const other = priorNames.map(n => Number(s.fin[n])).find(v => Math.abs(v) > 0);
      if (!Number.isFinite(other)) continue;
      const diffPct = Math.abs(other - value) / Math.abs(value) * 100;
      checks.push({ field, value, other, diffPct: Math.round(diffPct * 100) / 100, from: String(s.fin.fyEnded || s.fin.quarterEnded).slice(0, 10), url: s.url || null });
    }
  }
  if (checks.some(c => c.diffPct > CORROBORATION_TOLERANCE_PCT)) return { status: 'CONFLICT', checks };
  if (checks.length) return { status: 'CORROBORATED', checks };
  return { status: 'SINGLE_STATEMENT', checks };
}

/** Last year's revenue for a target fiscal year, from any statement that prints it (the year before, or this year's prior columns). */
function priorYearRevenue(statements, fy) {
  const n = Number(fy.slice(2));
  const label = k => `FY${String(k).padStart(2, '0')}`;
  const prevFy = label(n - 1), nextFy = label(n + 1);
  const fyOf = s => fyOfPeriodEnd(s.fin.fyEnded || s.fin.quarterEnded);
  const pick = test => { for (const s of statements) { const v = test(s); if (v > 0) return v; } return null; };
  // last year's revenue, best first: its own annual statement, then this year's prior-year columns
  const exact = pick(s => (s.fin.fyEnded && fyOf(s) === prevFy ? Number(s.fin.fyRevenue) : 0)) ??
    pick(s => (s.fin.fyEnded && fyOf(s) === fy ? Number(s.fin.fyRevenuePrior) : 0)) ??
    pick(s => (!s.fin.fyEnded && fyOf(s) === fy ? Number(s.fin.fyPriorRevenue) : 0));
  if (exact) return exact;
  // the same order of magnitude is all the size check needs: this year's own revenue (reprinted by next year's filings), or a
  // quarter of this or the adjacent years times four
  return pick(s => (s.fin.fyEnded && fyOf(s) === fy ? Number(s.fin.fyRevenue) : 0)) ??
    pick(s => (fyOf(s) === nextFy ? Number(s.fin.fyRevenuePrior || s.fin.fyPriorRevenue) : 0)) ??
    pick(s => ([prevFy, fy, nextFy].includes(fyOf(s)) ? Number(s.fin.revenue) * 4 : 0));
}

const TIER_PRIORITY = { REVIEWED_LEDGER: 0, LEDGER_CANDIDATE: 1, DISCOVERED_CANDIDATE: 2 };
const round1 = v => Math.round(v * 10) / 10;

function collectFromSources(documents = [], claims = [], cutoff = Infinity, mapper) {
  const out = [];
  for (const d of documents) {
    if (d.doc_kind === 'RESULTS' || d.status !== 'COMPLETE') continue;
    const filingFy = fyOfDate(d.filing_date);
    for (const claim of d.claims || []) {
      const mapped = mapper({ ...claim, tier: 'DISCOVERED_CANDIDATE', sourceUrl: claim.sourceUrl || d.source_url }, {
        filingFy, filingDate: d.filing_date, docKind: d.doc_kind, status: d.status, url: claim.sourceUrl || d.source_url
      });
      if (mapped) out.push(mapped);
    }
  }
  for (const claim of claims) {
    const filingDate = claim.source_filing_date || claim.filing_date || claim.reviewed_at || claim.created_at;
    if (!filingDate || Date.parse(filingDate) > cutoff) continue;
    const mapped = mapper(claim, {
      filingFy: fyOfDate(filingDate), filingDate, docKind: 'LEDGER', status: 'COMPLETE', url: claim.source_url || claim.sourceUrl || null
    });
    if (mapped) out.push(mapped);
  }
  return out.sort((a, b) => Date.parse(a.filingDate) - Date.parse(b.filingDate));
}

/** Every paceable guide stated in calls / decks / source-linked ledger claims, with target fiscal year. */
export function guidesFromDocuments(documents = [], claims = [], cutoff = Infinity, { companyName = null } = {}) {
  return collectFromSources(documents, claims, cutoff, (claim, ctx) => {
    const g = ledgerClaimToGuide(claim, { currentFy: ctx.filingFy, companyName });
    if (g.skip) return null;
    // said after its target year had ended: a description of the past, not a promise ("we had given guidance of ...")
    if (fyEndDate(g.fy) && Date.parse(ctx.filingDate) > Date.parse(`${fyEndDate(g.fy)}T23:59:59+05:30`)) return null;
    return {
      kind: g.kind, fy: g.fy, lo: g.lo, hi: g.hi, filingDate: ctx.filingDate, docKind: ctx.docKind, quote: g.statement,
      url: ctx.url, accountingScope: g.accountingScope, flags: g.flags || [], readStatus: ctx.status,
      measureBasis: g.measureBasis ?? null, ytdAnchorCr: g.ytdAnchorCr ?? null, tier: g.source?.tier || 'DISCOVERED_CANDIDATE'
    };
  });
}

function relativeRevisionsFromDocuments(documents = [], claims = [], cutoff = Infinity, { companyName = null } = {}) {
  return collectFromSources(documents, claims, cutoff, (claim, ctx) => {
    const r = readRelativeRevisionClaim(claim, { currentFy: ctx.filingFy, companyName });
    if (!r) return null;
    if (fyEndDate(r.fy) && Date.parse(ctx.filingDate) > Date.parse(`${fyEndDate(r.fy)}T23:59:59+05:30`)) return null;
    return {
      kind: r.kind, fy: r.fy, scale: r.scale, direction: r.direction, deltaLo: r.deltaLo, deltaHi: r.deltaHi,
      modality: r.modality, filingDate: ctx.filingDate, docKind: ctx.docKind, quote: r.statement,
      url: ctx.url, accountingScope: r.accountingScope, flags: r.flags || [], ytdAnchorCr: r.ytdAnchorCr ?? null,
      tier: r.source?.tier || 'DISCOVERED_CANDIDATE'
    };
  });
}

function dedupeByDay(items, preferBetterBand = false) {
  const byDay = new Map();
  const rankOf = g => TIER_PRIORITY[g.tier] ?? 9;
  for (const g of items) {
    const day = iso(g.filingDate);
    const prev = byDay.get(day);
    const betterTier = prev && rankOf(g) < rankOf(prev);
    const sameTierBetterBand = preferBetterBand && prev && rankOf(g) === rankOf(prev) && banded(g) && !banded(prev);
    if (!prev || betterTier || sameTierBetterBand) byDay.set(day, g);
  }
  return byDay;
}

function applyRelativeDelta(prev, rev) {
  let lo, hi;
  if (rev.scale === 'PCT_RELATIVE') {
    lo = rev.direction === 'CUT' ? round1(prev.lo * (1 - rev.deltaHi / 100)) : round1(prev.lo * (1 + rev.deltaLo / 100));
    hi = rev.direction === 'CUT' ? round1(prev.hi * (1 - rev.deltaLo / 100)) : round1(prev.hi * (1 + rev.deltaHi / 100));
  } else {
    lo = rev.direction === 'CUT' ? round1(prev.lo - rev.deltaHi) : round1(prev.lo + rev.deltaLo);
    hi = rev.direction === 'CUT' ? round1(prev.hi - rev.deltaLo) : round1(prev.hi + rev.deltaHi);
  }
  if (!(lo > 0) || hi < lo) return null;
  return { lo, hi: Math.max(lo, hi) };
}

/** One version per filing day; relative percentage/pp revisions chain only onto an earlier guide of the same track. */
function versionsOf(guides, relativeRevisions = []) {
  const byDay = dedupeByDay(guides, true);
  const relByDay = dedupeByDay(relativeRevisions, false);
  const events = [...byDay.entries()].map(([day, g]) => ({ day, type: 'FIRM', item: g }));
  for (const [day, rev] of relByDay.entries()) {
    if (!byDay.has(day)) events.push({ day, type: 'REL', item: rev });
  }
  events.sort((a, b) => Date.parse(a.item.filingDate) - Date.parse(b.item.filingDate));
  const versions = [];
  for (const { day, type, item } of events) {
    const last = versions[versions.length - 1];
    if (type === 'REL') {
      if (!last) continue;
      const derived = applyRelativeDelta(last, item);
      if (!derived) continue;
      versions.push({
        date: day, lo: derived.lo, hi: derived.hi, change: item.direction === 'CUT' ? 'CUT' : 'RAISED',
        quote: item.quote, url: item.url, docKind: item.docKind, accountingScope: item.accountingScope,
        flags: item.flags, measureBasis: last.measureBasis ?? null, ytdAnchorCr: item.ytdAnchorCr ?? null,
        tier: item.tier, derived: true, modality: item.modality,
        relativeDelta: { direction: item.direction, scale: item.scale, deltaLo: item.deltaLo, deltaHi: item.deltaHi }
      });
      continue;
    }
    let change = 'INITIAL';
    if (last) {
      const d = mid(item) - mid(last);
      change = Math.abs(d) <= Math.max(0.05, Math.abs(mid(last)) * DELIVERY.changeTolerancePct) ? 'MAINTAINED' : d > 0 ? 'RAISED' : 'CUT';
    }
    versions.push({ date: day, lo: item.lo, hi: item.hi, change, quote: item.quote, url: item.url, docKind: item.docKind,
      accountingScope: item.accountingScope, flags: item.flags, measureBasis: item.measureBasis ?? null, ytdAnchorCr: item.ytdAnchorCr ?? null, tier: item.tier });
  }
  return versions;
}

// a cited year-to-date figure within this share of a filed figure is that figure ("around INR 971 crores" for 971.2)
const ANCHOR_MATCH_PCT = 1.5;

/**
 * The measure a rupee revenue guide is judged on, like-for-like with what management named: the measure the quote states, else
 * the one its cited year-to-date figure matches on the latest half-year / nine-month statement filed by then, else revenue from
 * operations (the reported top line). UNCLEAR when the cited figure is not revenue and the statement cannot test total income.
 */
export function measureOfGuide(version, statements, fy) {
  if (version.measureBasis) return version.measureBasis;
  const anchor = Number(version.ytdAnchorCr);
  if (!(anchor > 0)) return 'REVENUE';
  const ytd = statements.filter(s => !s.fin.fyEnded && [6, 9].includes(s.fin.ytdMonths) && s.fin.ytdRevenue > 0 &&
    fyOfPeriodEnd(s.fin.quarterEnded) === fy && iso(s.filingDate) <= version.date).at(-1);
  if (!ytd) return 'REVENUE';
  const near = figure => Math.abs(anchor - figure) / figure * 100 <= ANCHOR_MATCH_PCT;
  if (near(ytd.fin.ytdRevenue)) return 'REVENUE';
  const otherIncome = ytd.fin.ytdOtherIncome;
  if (!Number.isFinite(otherIncome)) return 'UNCLEAR';
  return near(ytd.fin.ytdRevenue + otherIncome) ? 'TOTAL_INCOME' : 'REVENUE';
}

/** A statement's revenue figures restated as total income (revenue + other income); null when any needed other income is unknown. */
export function onTotalIncome(fin) {
  const add = (a, b) => (Number.isFinite(a) && Number.isFinite(b) ? a + b : null);
  if (fin.fyEnded) {
    const year = add(fin.fyRevenue, fin.fyOtherIncome);
    if (year === null) return null;
    // last year's figure only sizes the target; revenue stands in when last year's other income is unknown
    return { ...fin, measureLabel: 'Total income', fyRevenue: year, fyRevenuePrior: add(fin.fyRevenuePrior, fin.fyOtherIncomePrior) ?? fin.fyRevenuePrior };
  }
  const ytd = add(fin.ytdRevenue, fin.ytdOtherIncome), ytdPrior = add(fin.ytdRevenuePrior, fin.ytdOtherIncomePrior);
  const fyPrior = add(fin.fyPriorRevenue, fin.fyPriorOtherIncome);
  if (ytd === null || ytdPrior === null || fyPrior === null) return null;
  return { ...fin, measureLabel: 'Total income', ytdRevenue: ytd, ytdRevenuePrior: ytdPrior, fyPriorRevenue: fyPrior,
    ytdRevenueYoYGrowthPct: (ytd / ytdPrior - 1) * 100 };
}

const band = (kind, lo, hi) => {
  const isRupee = kind === 'REVENUE_ABS' || kind === 'PAT_ABS';
  const suffix = isRupee ? ' Cr' : '%';
  const prefix = isRupee ? '₹' : '';
  return hi > lo ? `${prefix}${lo}–${hi}${suffix}` : `${prefix}${lo}${suffix}`;
};

/** The trajectory of every (metric, fiscal year) guide of one share. */
export function buildShareTrajectory({ ticker, companyName = null, documents = [], integratedResults = [], claims = [], asOf = new Date().toISOString() } = {}) {
  const cutoff = Date.parse(asOf);
  const knownDocuments = documents.filter(document => Date.parse(document.filing_date) <= cutoff);
  const storedStatements = statementsByPeriod(knownDocuments);
  const recovered = exchangeAnnualFallback(storedStatements, integratedResults, cutoff);
  const recoveredYears = new Set(recovered.map(s => s.fin.fyEnded));
  const combinedStatements = [...storedStatements.filter(s => s.fin.statementScope !== 'CONSOLIDATED' ||
    !recoveredYears.has(String(s.fin.fyEnded).slice(0, 10))), ...recovered];
  const allStatements = enrichConsolidatedEbitda(combinedStatements, integratedResults, cutoff);
  // A company that files consolidated results guides on the consolidated business: a standalone statement would judge its
  // promise on a different (often much smaller) entity. Standalone is used only by a company with no consolidated statement.
  const filesConsolidated = allStatements.some(s => s.fin.statementScope === 'CONSOLIDATED');
  const statements = filesConsolidated ? allStatements.filter(s => s.fin.statementScope === 'CONSOLIDATED') : allStatements;
  const primaryScope = filesConsolidated ? 'CONSOLIDATED' : statements.some(s => s.fin.statementScope === 'STANDALONE') ? 'STANDALONE' : null;
  const matchesScope = (guide, scope) => guide.accountingScope === 'UNRESOLVED' || guide.accountingScope === scope;
  const guides = guidesFromDocuments(knownDocuments, claims, cutoff, { companyName }).filter(guide => !primaryScope || matchesScope(guide, primaryScope));
  const relativeRevisions = relativeRevisionsFromDocuments(knownDocuments, claims, cutoff, { companyName }).filter(rev => !primaryScope || matchesScope(rev, primaryScope));
  const groups = new Map();
  for (const g of guides) (groups.get(`${g.kind}|${g.fy}`) || groups.set(`${g.kind}|${g.fy}`, []).get(`${g.kind}|${g.fy}`)).push(g);
  const relGroups = new Map();
  for (const r of relativeRevisions) (relGroups.get(`${r.kind}|${r.fy}`) || relGroups.set(`${r.kind}|${r.fy}`, []).get(`${r.kind}|${r.fy}`)).push(r);
  const currentFy = fyOfDate(asOf);
  const tracks = [];
  for (const [key, list] of groups) {
    const [kind, fy] = key.split('|');
    // A rupee "revenue" far from the company's own revenue is an order, a segment or one product's contribution, not a
    // company-wide guide (real: "INR 335-odd crore will come in FY26 P&L" from one order, against ~₹4,900 Cr company revenue).
    if (kind === 'REVENUE_ABS') {
      const ref = priorYearRevenue(statements, fy);
      const plausible = g => !ref || (g.hi >= 0.5 * ref && g.lo <= 3 * ref);
      list.splice(0, list.length, ...list.filter(plausible));
      if (!list.length) continue;
    }
    const relList = relGroups.get(key) || [];
    const versions = versionsOf(list, relList);
    const original = versions[0], final = versions[versions.length - 1];
    // The original guide of a year is given by its first quarter (or earlier, in the previous year's last calls). A guide first
    // seen after 31 July of its year means the original was not captured (outside the history window, or never given): judging
    // management on that later, better-informed version would flatter it, so it is shown but kept out of the delivery record.
    const fyStartYear = Number(`20${fy.slice(2)}`) - 1;
    const originalTiming = original.date <= `${fyStartYear}-07-31` ? 'START_OF_YEAR' : 'FIRST_SEEN_MID_YEAR';
    const fyStatement = statements.find(s => s.fin.fyEnded && fyOfPeriodEnd(s.fin.fyEnded) === fy);
    const onlyStandaloneFy = !fyStatement && filesConsolidated &&
      allStatements.some(s => s.fin.fyEnded && fyOfPeriodEnd(s.fin.fyEnded) === fy && s.fin.statementScope !== 'CONSOLIDATED');
    // a full-year figure contradicted by the next year's filing is not trusted: no verdict rather than a wrong one
    const corroboration = fyStatement ? corroborateFullYear(kind, fyStatement, statements) : null;
    // a rupee revenue guide is judged on the measure management named; no verdict when that measure is unclear or unread
    const measureOf = v => (kind === 'REVENUE_ABS' ? measureOfGuide(v, statements, fy) : null);
    const onMeasure = (v, fin) => {
      const measure = measureOf(v);
      if (measure === 'UNCLEAR') return null;
      return measure === 'TOTAL_INCOME' ? onTotalIncome(fin) : fin;
    };
    const judge = v => {
      if (!fyStatement || corroboration.status === 'CONFLICT' || !matchesScope(v, fyStatement.fin.statementScope)) return null;
      const fin = onMeasure(v, fyStatement.fin);
      return fin ? paceStructuredGuide({ kind, lo: v.lo, hi: v.hi, fy, fin }) : null;
    };
    const originalOutcome = judge(original), finalOutcome = final === original ? originalOutcome : judge(final);
    const pacing = statements.filter(s => !s.fin.fyEnded && [6, 9].includes(s.fin.ytdMonths) && fyOfPeriodEnd(s.fin.quarterEnded) === fy)
      .map(s => {
        const guide = versionsOf(list.filter(g => matchesScope(g, s.fin.statementScope) &&
          Date.parse(g.filingDate) <= Date.parse(s.filingDate)),
          relList.filter(r => matchesScope(r, s.fin.statementScope) && Date.parse(r.filingDate) <= Date.parse(s.filingDate))).at(-1);
        const fin = guide && onMeasure(guide, s.fin);
        return { s, guide, item: fin && paceStructuredGuide({ kind, lo: guide.lo, hi: guide.hi, fy, fin }) };
      })
      .filter(x => x.item).map(x => ({ asOf: String(x.s.fin.quarterEnded).slice(0, 10), ytd: x.item.ytdLabel, status: x.item.status,
        line: String(x.item.line || '').replace(/\*/g, ''), url: x.s.url, guideDate: x.guide.date, guideUrl: x.guide.url,
        guideText: band(kind, x.guide.lo, x.guide.hi) }));
    const fyNum = Number(fy.slice(2)), curNum = Number(String(currentFy).slice(2));
    let state;
    if (originalOutcome) state = 'JUDGED';
    else if (corroboration?.status === 'CONFLICT') state = 'STATEMENT_CONFLICT';
    else if (fyNum < curNum) state = fyStatement ? 'NOT_COMPARABLE' : onlyStandaloneFy ? 'ONLY_STANDALONE_STATEMENT_READ' : 'FULL_YEAR_STATEMENT_NOT_READ';
    else if (fyNum === curNum) state = 'IN_PROGRESS';
    else state = 'FUTURE';
    tracks.push({ kind, fy, label: KIND_TEXT[kind] || kind, versions, originalTiming, ...(kind === 'REVENUE_ABS' ? { measure: measureOf(original) } : {}),
      original: { date: original.date, text: band(kind, original.lo, original.hi), quote: original.quote, url: original.url },
      final: { date: final.date, text: band(kind, final.lo, final.hi) },
      raised: versions.filter(v => v.change === 'RAISED').length, cut: versions.filter(v => v.change === 'CUT').length,
      state, outcomeOnOriginal: originalOutcome ? { status: originalOutcome.status, line: String(originalOutcome.line || '').replace(/\*/g, '') } : null,
      outcomeOnFinal: finalOutcome ? { status: finalOutcome.status, line: String(finalOutcome.line || '').replace(/\*/g, '') } : null,
      pacing, fullYearStatementUrl: fyStatement?.url || null,
      evidence: corroboration ? { status: corroboration.status, checks: corroboration.checks,
        figuresFromOcr: Boolean(fyStatement.fin.figuresFromOcr), sourceKind: fyStatement.sourceKind || null,
        comparisonUrl: fyStatement.comparisonUrl || null } : null });
  }
  tracks.sort((a, b) => a.fy.localeCompare(b.fy) || a.kind.localeCompare(b.kind));
  return { ticker, tracks, delivery: deliveryRecord(tracks), coverage: coverageOf(knownDocuments), statementsRead: statements.length };
}

/** Does management deliver the guides it gives? Judged on ORIGINAL full-year guides only. */
export function deliveryRecord(tracks = []) {
  // One promise is counted once: "₹2,650 Cr" and "19% growth" for the same year are the same revenue promise in two forms.
  // The earliest-stated form is the original promise; on the same day the growth form wins.
  const family = t => (t.kind === 'REVENUE_ABS' || t.kind === 'REVENUE_GROWTH' ? 'REVENUE' : t.kind);
  const byPromise = new Map();
  const outcomes = tracks.filter(t => t.outcomeOnOriginal && ['MET', 'PARTIAL', 'MISSED'].includes(t.outcomeOnOriginal.status));
  // a guide first seen mid-year is not the original promise: it is shown, but never counted in the delivery record
  const lateJudged = outcomes.filter(t => t.originalTiming === 'FIRST_SEEN_MID_YEAR').length;
  for (const t of outcomes.filter(t => t.originalTiming !== 'FIRST_SEEN_MID_YEAR')) {
    const key = `${family(t)}|${t.fy}`, prev = byPromise.get(key);
    if (!prev || t.original.date < prev.original.date || (t.original.date === prev.original.date && t.kind === 'REVENUE_GROWTH')) byPromise.set(key, t);
  }
  const judged = [...byPromise.values()];
  const met = judged.filter(t => t.outcomeOnOriginal.status === 'MET').length;
  const partial = judged.filter(t => t.outcomeOnOriginal.status === 'PARTIAL').length;
  const missed = judged.filter(t => t.outcomeOnOriginal.status === 'MISSED').length;
  const cuts = tracks.reduce((n, t) => n + t.cut, 0), raises = tracks.reduce((n, t) => n + t.raised, 0);
  const inProgress = tracks.filter(t => t.state === 'IN_PROGRESS');
  const latestComparable = t => {
    const checkpoint = t.pacing.at(-1);
    return checkpoint?.guideText === t.final?.text ? checkpoint?.status : null;
  };
  const behindNow = inProgress.filter(t => latestComparable(t) === 'BEHIND').length;
  const aheadNow = inProgress.filter(t => ['AHEAD', 'ON_TRACK'].includes(latestComparable(t))).length;
  let label;
  if (judged.length >= DELIVERY.minJudged) {
    const share = (met + 0.5 * partial) / judged.length;
    label = share >= DELIVERY.deliversShare ? 'DELIVERS_ON_GUIDANCE' : share <= DELIVERY.overPromisesShare ? 'PROMISES_MORE_THAN_DELIVERS' : 'MIXED_DELIVERY';
  } else if (judged.length === 1) label = `ONE_GUIDE_JUDGED_${judged[0].outcomeOnOriginal.status}`;
  else if (lateJudged) label = 'ONLY_MID_YEAR_GUIDES_JUDGED';
  else if (tracks.length) label = 'NO_FULL_YEAR_GUIDE_JUDGED_YET';
  else label = 'NO_NUMERIC_GUIDANCE_FOUND';
  const corroborated = judged.filter(t => t.evidence?.status === 'CORROBORATED').length;
  const conflicts = tracks.filter(t => t.state === 'STATEMENT_CONFLICT').length;
  return { label, judged: judged.length, lateJudged, corroborated, conflicts, met, partial, missed, raises, cuts, inProgress: inProgress.length, aheadNow, behindNow };
}

function coverageOf(documents) {
  const out = { CALL: {}, DECK: {}, RESULTS: {} };
  for (const d of documents) out[d.doc_kind][d.status] = (out[d.doc_kind][d.status] || 0) + 1;
  return out;
}

const DELIVERY_ORDER = ['DELIVERS_ON_GUIDANCE', 'ONE_GUIDE_JUDGED_MET', 'MIXED_DELIVERY', 'ONE_GUIDE_JUDGED_PARTIAL', 'ONLY_MID_YEAR_GUIDES_JUDGED', 'NO_FULL_YEAR_GUIDE_JUDGED_YET', 'ONE_GUIDE_JUDGED_MISSED', 'PROMISES_MORE_THAN_DELIVERS', 'NO_NUMERIC_GUIDANCE_FOUND'];
export function buildPortfolioTrajectory({ documents = [], jobs = [], stocks = [], integratedResults = [], claims = [], asOf = new Date().toISOString() } = {}) {
  const byTicker = new Map();
  for (const d of documents) (byTicker.get(d.ticker) || byTicker.set(d.ticker, []).get(d.ticker)).push(d);
  const jobByTicker = new Map(jobs.map(j => [j.ticker, j]));
  const tickerById = new Map(stocks.map(stock => [stock.id, stock.ticker]));
  const companyByTicker = new Map(stocks.map(stock => [stock.ticker, stock.company_name || stock.companyName || null]));
  const claimsByTicker = new Map();
  for (const claim of claims) {
    const ticker = claim.ticker || tickerById.get(claim.stock_id);
    if (ticker) (claimsByTicker.get(ticker) || claimsByTicker.set(ticker, []).get(ticker)).push(claim);
  }
  const exchangeByTicker = new Map();
  for (const record of integratedResults) {
    const ticker = tickerById.get(record.stock_id);
    if (ticker) (exchangeByTicker.get(ticker) || exchangeByTicker.set(ticker, []).get(ticker)).push(record);
  }
  const shares = [...new Set([...byTicker.keys(), ...jobByTicker.keys(), ...claimsByTicker.keys()])]
    .map(ticker => ({ ...buildShareTrajectory({ ticker, companyName: companyByTicker.get(ticker) || null,
      documents: byTicker.get(ticker) || [],
      integratedResults: exchangeByTicker.get(ticker) || [], claims: claimsByTicker.get(ticker) || [], asOf }), job: jobByTicker.get(ticker) || null }));
  return shares.sort((a, b) => DELIVERY_ORDER.indexOf(a.delivery.label) - DELIVERY_ORDER.indexOf(b.delivery.label) || a.ticker.localeCompare(b.ticker));
}

export function trajectoryMarkdown(shares = []) {
  if (!shares.length) return [];
  const lines = ['## Guidance trajectory and management delivery (2 years)', '',
    'Each full-year guide found in two years of calls and presentations: the original figure, later raises/cuts, in-year pacing, and the year-end outcome on the filed full-year statement. Delivery is judged on the ORIGINAL guide. Provisional: guides are unreviewed exact-quote extractions; outcomes use our parser (EBITDA excludes other income).', '',
    '| Share | Delivery record | Original guides judged (met / partial / missed) | Confirmed by a later filing | Raised / cut | Current year now | Documents read (calls / decks / results) |', '|---|---|---|---|---|---|---|'];
  for (const s of shares) {
    const d = s.delivery, c = s.coverage;
    const read = k => `${c[k].COMPLETE || 0}${c[k].INCOMPLETE ? `+${c[k].INCOMPLETE} partial` : ''}`;
    lines.push(`| ${s.ticker} | ${d.label} | ${d.judged} (${d.met} / ${d.partial} / ${d.missed}) | ${d.corroborated} of ${d.judged}${d.conflicts ? `; ${d.conflicts} conflict(s) not judged` : ''} | ${d.raises} / ${d.cuts} | ${d.inProgress ? `${d.aheadNow} on track, ${d.behindNow} behind of ${d.inProgress}` : '—'} | ${read('CALL')} / ${read('DECK')} / ${read('RESULTS')}${s.job ? ` (job ${s.job.status})` : ''} |`);
  }
  lines.push('');
  for (const s of shares) {
    if (!s.tracks.length) continue;
    lines.push(`### ${s.ticker} guidance trajectory`, '');
    for (const t of s.tracks) {
      const chain = t.versions.map(v => v.derived
        ? `${v.date} ~${band(t.kind, v.lo, v.hi)} (derived ${v.modality === 'CONDITIONAL' ? 'conditional ' : ''}${v.change.toLowerCase()})`
        : `${v.date} ${band(t.kind, v.lo, v.hi)}${v.change === 'INITIAL' ? '' : ` (${v.change.toLowerCase()})`}`).join(' → ');
      const ev = t.evidence;
      const evText = !ev ? '' : ev.status === 'CORROBORATED' ? ` [full-year figure confirmed by the ${ev.checks[0].from} filing]`
        : ev.status === 'SINGLE_STATEMENT' ? ' [single statement: no later filing read yet to confirm the figure]' : '';
      const conflict = ev?.status === 'CONFLICT' ? `statement conflict, not judged: ${ev.checks.filter(c => c.diffPct > CORROBORATION_TOLERANCE_PCT)
        .map(c => `${c.field} ${c.value} vs ${c.other} in the ${c.from} filing (${c.diffPct}% apart)`).join('; ')}` : null;
      const outcome = t.outcomeOnOriginal ? `${t.originalTiming === 'FIRST_SEEN_MID_YEAR' ? 'first guide seen mid-year (original not captured; not counted in the record)' : 'original guide'} **${t.outcomeOnOriginal.status}** (${t.outcomeOnOriginal.line})${t.outcomeOnFinal && t.outcomeOnFinal !== t.outcomeOnOriginal ? `; final guide ${t.outcomeOnFinal.status}` : ''}${evText}${ev?.figuresFromOcr ? ' [figures read by OCR]' : ''}` :
        conflict || (t.pacing.length
          ? (t.state === 'IN_PROGRESS' ? `in progress: ${t.pacing[t.pacing.length - 1].line}`
            : `${t.state.replace(/_/g, ' ').toLowerCase()}; last in-year reading (${t.pacing[t.pacing.length - 1].ytd}): ${t.pacing[t.pacing.length - 1].line}`)
          : t.state.replace(/_/g, ' ').toLowerCase());
      lines.push(`- **${t.fy} ${t.label}:** ${chain}. ${outcome}. Original: “${String(t.original.quote).slice(0, 220)}”${t.original.url ? ` ([source](${t.original.url}))` : ''}.`);
    }
    lines.push('');
  }
  return lines;
}
