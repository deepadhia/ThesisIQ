/**
 * Guidance fulfilment and outlook: for each tracked share, is management's CURRENT full-year guide being delivered on the
 * year-to-date statement, and is the forward guidance promising, raised or cut?
 *
 * In-year pacing is a provisional reading (half-year or nine-month statement against the full-year guide). It is NOT a
 * reviewed MET/MISSED promise verdict; that still needs the year-end statement and the source-linked ledger review.
 *
 * Guide sources, best first (one per metric kind):
 *   REVIEWED_LEDGER   management_guidance_claims, review_status REVIEWED, firm, consolidated/company scope, stated fiscal year
 *   LEDGER_CANDIDATE  the same table, unreviewed CANDIDATE rows
 *   FILING_HIGHLIGHT  grounded annual_guidance / guidance_changes bullets of a completed call, deck or press release, with
 *                     filing ID and URL; the fiscal year must be stated in the bullet (or "full year"/"for the year", which
 *                     resolves to the fiscal year in which that filing was made)
 * The legacy guidance_pacing_history rows were computed from management_commitments (no source ID, duplicates, mislabels).
 * They are shown only as an audited "legacy reading" with explicit flags, never used for a fulfilment label.
 *
 * Pure, except loadGuidanceFulfilmentInputs (read-only SELECTs). No ticker-specific logic.
 */
import { computeGuidancePacing, paceStructuredGuide, pacingSeverity } from './guidance-pacing.service.js';
import { QUOTE_MUST_SAY, claimMetricKind, normaliseClaimUnit as normaliseUnit, parseRelativeRevision, statedRevenueBasis } from './guidance-measure-basis.service.js';
import { latestConsolidatedRevisions } from './xbrl/integratedStatementReplay.js';

/** Outlook thresholds (percent growth guided for the company as a whole). One documented, generic config. */
export const OUTLOOK = { strongGrowthPct: 20, growthPct: 12, lookbackDays: 200 };

// DISCOVERED_CANDIDATE: an exact-quote-validated claim from an offline discovery JSON that has not been imported into the ledger
const TIER_RANK = { REVIEWED_LEDGER: 0, LEDGER_CANDIDATE: 1, DISCOVERED_CANDIDATE: 2, FILING_HIGHLIGHT: 3 };
const asList = value => Array.isArray(value) ? value : [];
const num = value => value === null || value === undefined || value === '' ? null : (Number.isFinite(Number(value)) ? Number(value) : null);
const dayMs = 86400000;

const fiscalYearOfDate = date => {
  const d = new Date(date);
  if (Number.isNaN(d.getTime())) return null;
  // exchange filing dates are IST calendar dates; a UTC timestamp a few hours earlier must not cross a fiscal-year edge
  const ist = new Date(d.getTime() + 5.5 * 3600000);
  const fy = ist.getUTCMonth() + 1 >= 4 ? ist.getUTCFullYear() + 1 : ist.getUTCFullYear();
  return fy;
};
const fyLabel = fy => (fy ? `FY${String(fy).slice(2)}` : null);

/** Typographic dashes and spaced "top line" break the shared numeric/metric patterns; normalise only the characters. */
export function normaliseGuidanceText(text) {
  return String(text || '').replace(/[‐-―−]/g, '-').replace(/\btop[\s-]line\b/gi, 'topline')
    .replace(/\bfull-year\b/gi, m => m.replace('-', ' '))
    // "35%-40%" / "35% to 40%" is one band: the shared range pattern expects "35-40%"
    .replace(/(\d+(?:\.\d+)?)\s*%\s*(-|to)\s*(\d+(?:\.\d+)?\s*%)/gi, '$1 $2 $3').replace(/\s+/g, ' ').trim();
}

const statedFiscalYears = text => [...normaliseGuidanceText(text).matchAll(/\bFY\s*'?\s*(\d{2}|20\d{2})\b/gi)].map(m => `FY${m[1].slice(-2)}`);

/**
 * One grounded call/deck/press bullet as a commitment-like row for computeGuidancePacing, or null with no stated period.
 * "Label: 12-14% -> 20-25% (raised), reason" contributes the guide now in force (20-25%) and the direction.
 */
export function bulletToGuide(text, { filing, index, list }) {
  const raw = normaliseGuidanceText(typeof text === 'string' ? text : text?.text || text?.statement || '');
  if (!raw) return null;
  let statement = raw, direction = null;
  const change = /^(.*?):\s*(.+?)\s*->\s*(.+?)\s*\((raised|cut|reduced|lowered|increased|upgraded|downgraded|maintained|reaffirmed)\)/i.exec(raw);
  if (change) {
    statement = `${change[1]}: ${change[3]}`;
    direction = /raised|increased|upgraded/i.test(change[4]) ? 'RAISED' : /cut|reduced|lowered|downgraded/i.test(change[4]) ? 'CUT' : 'REAFFIRMED';
  } else if (list === 'guidance_changes') {
    const marker = /\((raised|cut|reduced|lowered|maintained|reaffirmed)\)/i.exec(raw);
    if (marker) direction = /raised/i.test(marker[1]) ? 'RAISED' : /maintained|reaffirmed/i.test(marker[1]) ? 'REAFFIRMED' : 'CUT';
  }
  const colon = statement.indexOf(':');
  const targetValue = colon > 0 ? statement.slice(colon + 1) : '';
  const years = [...new Set(statedFiscalYears(statement))];
  const filingFy = fiscalYearOfDate(filing.filingDate);
  // An explicitly stated single fiscal year is the period; two different years (a blended FY27-FY28 figure) is not one year.
  // ...and a quarter or half-year figure ("Q3 FY27 revenue") is not a full-year guide even when it names the year.
  const partPeriod = /\b(?:q[1-4]|h[12]|quarter|half|9m|nine months)\b/i.test(statement) && !/\bfull[- ]year\b/i.test(statement);
  const timeline = years.length === 1 && !partPeriod ? years[0] : '';
  const quarter = filingFy ? `Q1 ${fyLabel(filingFy)}` : '';
  return { id: `${filing.id}#${list}#${index}`, statement, metric: '', target_value: targetValue, timeline: years.length > 1 ? 'MULTI' : timeline,
    quarter: years.length > 1 ? '' : quarter, created_at: filing.filingDate, direction, rawText: raw,
    source: { tier: 'FILING_HIGHLIGHT', filingId: filing.id, url: filing.url || null, kind: filing.kind || null, filingDate: filing.filingDate } };
}

/**
 * A bullet that states two metrics ("FY27: 20%-25% growth and EBITDA margin between 35%-40%") is split into one clause per
 * figure, each keeping the bullet's label and stated fiscal year; otherwise the first figure would be read as the second metric.
 */
export function bulletToGuides(text, ctx) {
  // the stored bullet verbatim is what the board quotes; the normalised form is only for matching
  const original = String(typeof text === 'string' ? text : text?.text || text?.statement || '').trim();
  const raw = normaliseGuidanceText(original);
  const figures = raw.match(/\d+(?:\.\d+)?\s*%/g) || [];
  const isChange = /->/.test(raw);
  const single = () => { const g = bulletToGuide(raw, ctx); return g ? [{ ...g, displayText: original }] : []; };
  if (isChange || figures.length < 2) return single();
  const colon = raw.indexOf(':');
  const label = colon > 0 ? raw.slice(0, colon) : '';
  const body = colon > 0 ? raw.slice(colon + 1) : raw;
  const parts = body.split(/\s*(?:;|,?\s+and\s+|,\s+while\s+)\s*/i).filter(part => /\d\s*%/.test(part));
  // "20 and 25%" or a single range is one figure, not two clauses
  if (parts.length < 2) return single();
  const years = [...new Set(statedFiscalYears(raw))];
  return parts.map((part, i) => {
    let clause = label ? `${label}: ${part.trim()}` : part.trim();
    if (years.length === 1 && !statedFiscalYears(clause).length) clause = `${clause} (${years[0]})`;
    const g = bulletToGuide(clause, { ...ctx, index: `${ctx.index}.${i}` });
    return g ? { ...g, rawText: raw, displayText: original } : null;
  }).filter(Boolean);
}

const COMPANY_SCOPE = /\b(?:COMPANY|CONSOLIDATED|GROUP|OVERALL|TOTAL|ENTITY|WHOLE|ENTIRE)\b/;
// words in the QUOTE that make a figure a part of the business, whatever scope the extractor assigned
const PART_OF_BUSINESS = /\b(?:segment|division|vertical|subsidiary|subsidiaries|jv|jvc|joint venture|brand|export|domestic|aftermarket|business unit|plant|facility)\b/i;
const CURRENT_YEAR_WORDS = /^(?:THISYEAR|CURRENTYEAR|CURRENTFY|THISFY|YEAREND|YEAR-END|FULLYEAR|FORTHEYEAR|THEYEAR|CURRENTFISCALYEAR|THISFISCALYEAR|FY|ANNUAL)$/;
const NEXT_YEAR_WORDS = /^(?:NEXTYEAR|NEXTFISCALYEAR|NEXTFY|FOLLOWINGYEAR)$/;

const stripLegalSuffix = value => String(value || '').toUpperCase()
  .replace(/\bSHARE\s+PRICE\b/g, '')
  .replace(/\b(?:PRIVATE|PVT\.?|PUBLIC)?\s*(?:LIMITED|LTD\.?|INC\.?|CORP\.?)\b/g, '')
  .replace(/[^A-Z0-9]+/g, ' ').trim();

function isListedCompanyScope(businessScope, companyName) {
  if (!businessScope || !companyName) return false;
  const a = stripLegalSuffix(businessScope);
  const b = stripLegalSuffix(companyName);
  return Boolean(a && b && a.length >= 4 && a === b);
}

/** Parse a single fiscal year label (`FY26`, `FY 2026-27`, `FY '25-'26`), or relative current/next year when allowed. */
function parseFiscalYearPeriod(rawPeriod, quote, { allowRelative = false, currentFy = null } = {}) {
  const compact = String(rawPeriod || '').toUpperCase().replace(/[\u2018\u2019']/g, '').replace(/[\u2013\u2014]/g, '-').replace(/[\s_]+/g, '');
  let fy = /^FY(\d{2}|20\d{2})$/.exec(compact)?.[1];
  let relative = false;
  if (!fy && !/\bblended\b/i.test(String(quote || ''))) {
    const m4 = /^FY(20\d{2})-(\d{2}|20\d{2})$/.exec(compact);
    const m2 = !m4 && /^FY(\d{2})-(\d{2})$/.exec(compact);
    if (m4) {
      const y1 = Number(m4[1]), y2 = m4[2].length === 4 ? Number(m4[2]) : 2000 + Number(m4[2]);
      if (y2 === y1 + 1) fy = String(y2);
    } else if (m2) {
      const y1 = 2000 + Number(m2[1]), y2 = 2000 + Number(m2[2]);
      if (y2 === y1 + 1) fy = String(y2);
    }
  }
  if (!fy && allowRelative && currentFy) {
    if (CURRENT_YEAR_WORDS.test(compact)) { fy = currentFy.slice(2); relative = true; }
    else if (NEXT_YEAR_WORDS.test(compact)) { fy = String(Number(currentFy.slice(2)) + 1).padStart(2, '0'); relative = true; }
  }
  return fy ? { fy: `FY${fy.slice(-2)}`, relative } : null;
}

/**
 * Shared reading of a ledger/discovery claim: fiscal year, company-wide or not, and the inferences made to get there.
 * A REVIEWED claim must state CONSOLIDATED/STANDALONE, a company-wide business scope and an explicit fiscal year. An unreviewed
 * (candidate or discovered) claim is display-only, so two inferences are allowed and recorded as flags: an UNRESOLVED accounting
 * scope when the business scope is company-wide, the listed parent name, or unstated and the quote names no part of the business
 * (SCOPE_INFERRED), and relative current/next year wording resolved against the filing fiscal year (PERIOD_FROM_RELATIVE_WORDING).
 */
function readClaim(c, { currentFy = null, companyName = null, allowConditional = false } = {}) {
  const status = String(c.review_status ?? c.reviewStatus ?? 'CANDIDATE').toUpperCase();
  const reviewed = status === 'REVIEWED' && !c.tier;
  const flags = [];
  if (status === 'REJECTED') return { skip: 'REJECTED_IN_REVIEW' };
  const modality = String(c.modality || '').toUpperCase();
  if (modality !== 'FIRM' && !(allowConditional && modality === 'CONDITIONAL')) return { skip: 'NOT_FIRM' };
  const quote = String(c.source_quote ?? c.sourceQuote ?? '');
  let scope = String(c.accounting_scope ?? c.accountingScope ?? '').toUpperCase();
  const business = String(c.business_scope ?? c.businessScope ?? '').toUpperCase().replace(/_/g, ' ').trim();
  const businessCompany = COMPANY_SCOPE.test(business) || (!reviewed && !PART_OF_BUSINESS.test(quote) && isListedCompanyScope(business, companyName));
  const businessUnstated = !business || /^(?:UNRESOLVED|UNKNOWN|N\/?A|NULL)$/.test(business);
  if (!['CONSOLIDATED', 'STANDALONE'].includes(scope)) {
    if (reviewed || scope === 'SEGMENT' || !(businessCompany || businessUnstated) || PART_OF_BUSINESS.test(quote)) return { skip: 'SCOPE_NOT_COMPANY' };
    scope = 'UNRESOLVED';
    flags.push('SCOPE_INFERRED');
  } else if (!businessCompany) {
    if (reviewed || !businessUnstated || PART_OF_BUSINESS.test(quote)) return { skip: 'BUSINESS_SCOPE_NOT_COMPANY_WIDE' };
    flags.push('SCOPE_INFERRED');
  }
  const period = parseFiscalYearPeriod(c.target_period ?? c.targetPeriod, quote, { allowRelative: !reviewed, currentFy });
  if (!period) return { skip: 'PERIOD_NOT_A_SINGLE_FISCAL_YEAR' };
  if (period.relative) flags.push('PERIOD_FROM_RELATIVE_WORDING');
  return { status, modality, scope, fy: period.fy, flags, quote };
}

/** A relative percentage or percentage-point revision against an earlier company guide, or null. */
export function readRelativeRevisionClaim(claim, { currentFy = null, companyName = null } = {}) {
  const c = claim || {};
  const rev = parseRelativeRevision(c);
  if (!rev) return null;
  const read = readClaim(c, { currentFy, companyName, allowConditional: true });
  if (read.skip) return null;
  return {
    ...rev,
    fy: read.fy,
    accountingScope: read.scope,
    modality: read.modality,
    statement: read.quote,
    flags: read.flags,
    ytdAnchorCr: num(c.ytdAnchorCr ?? c.ytd_anchor_cr),
    source: {
      tier: c.tier || (read.status === 'REVIEWED' ? 'REVIEWED_LEDGER' : 'LEDGER_CANDIDATE'),
      claimId: c.id ?? null,
      filingId: c.source_announcement_id ?? c.sourceAnnouncementId ?? null,
      url: c.source_url ?? c.sourceUrl ?? null
    }
  };
}

/** A ledger claim as a structured guide, or {skip: reason}. Only firm, issuer-attributed, company-wide, single-year claims are paced. */
export function ledgerClaimToGuide(claim, { currentFy = null, companyName = null } = {}) {
  const c = claim || {};
  const read = readClaim(c, { currentFy, companyName });
  if (read.skip) return read;
  const kind = claimMetricKind(c);
  if (!kind) return { skip: 'METRIC_NOT_PACEABLE' };
  const reviewed = String(c.review_status ?? c.reviewStatus ?? '').toUpperCase() === 'REVIEWED' && !c.tier;
  if (!reviewed && kind === 'EBITDA_MARGIN' && parseRelativeRevision(c)) return { skip: 'RELATIVE_DELTA_NOT_ABSOLUTE_TARGET' };
  if (!reviewed && kind === 'REVENUE_GROWTH' && /\bvolume\b/i.test(read.quote)) return { skip: 'VOLUME_NOT_REVENUE' };
  if (!reviewed && kind === 'REVENUE_ABS' &&
      /\b(?:if|assuming|provided that|subject to|you can (?:consider|take))\b/i.test(read.quote)) {
    return { skip: 'CONDITIONAL_REVENUE_ESTIMATE' };
  }
  const metricConfirmed = Boolean(c.metricConfirmedInContext ?? c.metric_confirmed_in_context);
  if (!reviewed && !metricConfirmed && !QUOTE_MUST_SAY[kind].test(read.quote)) return { skip: 'QUOTE_DOES_NOT_STATE_THE_METRIC' };
  const lo = num(c.target_low ?? c.targetLow), hi = num(c.target_high ?? c.targetHigh);
  const low = lo ?? hi;
  if (!(low > 0)) return { skip: 'NO_NUMERIC_TARGET' };
  // a rupee revenue target keeps the measure it names and the year-to-date figure cited beside it (judged like-for-like)
  const measure = kind === 'REVENUE_ABS' ? { measureBasis: c.measureBasis ?? statedRevenueBasis({ quote: read.quote, metricKey: c.metric_key ?? c.metricKey }),
    ytdAnchorCr: num(c.ytdAnchorCr ?? c.ytd_anchor_cr) } : {};
  return { kind, lo: low, hi: hi ?? low, fy: read.fy, accountingScope: read.scope, statement: read.quote, flags: read.flags, ...measure,
    source: { tier: c.tier || (read.status === 'REVIEWED' ? 'REVIEWED_LEDGER' : 'LEDGER_CANDIDATE'), claimId: c.id ?? null,
      filingId: c.source_announcement_id ?? c.sourceAnnouncementId ?? null, url: c.source_url ?? c.sourceUrl ?? null } };
}

const GROWTH_SUBJECT = /\b(?:revenue|sales|topline|turnover|pat|profit|ebitda|earnings)\b/i;
const NOT_COMPANY = /\b(?:volume|segment|brand|division|vertical|subsidiary|jv|joint venture|industry|market|sector|export|domestic|category|region|order (?:inflow|intake))\b/i;
// "full year" is a period, not a scope: "segment growth ... for the full year" is still a segment
const COMPANY_WORDS = /\b(?:company|consolidated|overall|group|total|topline)\b/i;

/**
 * Forward growth guides for the outlook (current or next fiscal year), from grounded bullets. Volume, segment, subsidiary,
 * industry and order-intake figures are not company growth guidance. A "next year" phrase is resolved against the filing year.
 */
export function forwardGrowthGuides(guides, { currentFy }) {
  const out = [];
  const seen = new Set();
  for (const g of guides) {
    const text = g.statement;
    if (!/%/.test(text) || !/\bgrowth\b|\bgrow\b|\bcagr\b|\bincrease\b/i.test(text)) continue;
    const body = text.includes(':') ? text.slice(text.indexOf(':') + 1) : text;
    // a margin clause under a "growth guidance" label is a margin, not growth
    if (/\bmargin\b|\bmaintain an ebitda\b/i.test(body) && !/\bgrowth\b|\bgrow\b/i.test(body)) continue;
    if (NOT_COMPANY.test(text) && !COMPANY_WORDS.test(text)) continue;
    if (/\b(?:cagr|next (?:two|three|four|five|\d+) years|medium[- ]term|long[- ]term)\b/i.test(text)) continue;
    const filingFy = fiscalYearOfDate(g.source?.filingDate);
    let fy = g.timeline && g.timeline !== 'MULTI' ? g.timeline : null;
    if (!fy && /\bnext (?:fiscal )?year\b/i.test(g.rawText || text)) fy = fyLabel(filingFy ? filingFy + 1 : null);
    if (!fy && /\b(?:full[- ]year|for the year|this year|current year)\b/i.test(text)) fy = fyLabel(filingFy);
    if (!fy) continue;
    const fyNum = Number(fy.slice(2));
    const cur = Number(String(currentFy || '').slice(2));
    if (cur && (fyNum < cur || fyNum > cur + 1)) continue;
    const m = /(\d{1,3}(?:\.\d+)?)\s*%?\s*(?:-|to)\s*(\d{1,3}(?:\.\d+)?)\s*%/.exec(text.replace(/\(at worst[^)]*\)/i, '')) ||
      /(?:at least|more than|over|above|around|about|approximately|~|>|of|:)\s*(\d{1,3}(?:\.\d+)?)\s*%/i.exec(text);
    if (!m) continue;
    const lo = Number(m[1]), hi = m[2] ? Number(m[2]) : lo;
    if (!(lo > 0) || lo > 200) continue;
    // the subject is the metric written next to the matched figure; a margin mentioned in the same sentence is not a growth subject
    const near = text.slice(Math.max(0, m.index - 40), m.index + m[0].length + 25).replace(/\b(?:ebitda|operating|pat|profit)\s+margins?\b/gi, '');
    // a growth figure with no metric named ("20%-25% growth") is kept as UNSPECIFIED: outlook context, never paced as revenue
    const subject = /\b(?:pat|profit|earnings)\b/i.test(near) ? 'PROFIT' : /\bebitda\b/i.test(near) ? 'EBITDA' : GROWTH_SUBJECT.test(near) ? 'REVENUE' : 'UNSPECIFIED';
    // ...and an unnamed growth figure must at least be the issuer's own guidance ("Expected growth in FY27 for <end market>" is not)
    if (subject === 'UNSPECIFIED' && !/\b(?:company|consolidated|overall|group|total|guidance|guide|guiding|we|our)\b/i.test(text)) continue;
    const key = `${fy}|${lo}|${hi}|${subject}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ fy, lo, hi, subject, text: g.displayText || g.rawText || text, source: g.source, direction: g.direction || null });
  }
  return out;
}

const FORWARD_WORDS = /\b(?:expect|expecting|target|targeting|guid|guidance|aim|aiming|plan|will|maintain|project|projecting|outlook|going forward|committed|should|anticipate|envisage)/i;
const PAST_RESULT = /\b(?:grew|rose|increased|declined|fell|was|were|reported|delivered|achieved)\b/i;

/** Why a legacy pacing row (computed from management_commitments) should not be trusted as-is. */
export function auditLegacyPacingRow(row, { fin = null, sourceItems = [] } = {}) {
  const flags = [];
  const statement = normaliseGuidanceText(row?.statement);
  if (!FORWARD_WORDS.test(statement) && PAST_RESULT.test(statement)) flags.push('NOT_A_FORWARD_GUIDE');
  if (/\bvolume\b/i.test(statement)) flags.push('VOLUME_NOT_REVENUE');
  if (!/\bfy\s*'?\d{2}|full[- ]year|for the year|annual/i.test(statement)) flags.push('PERIOD_NOT_STATED');
  if (fin?.statementScope && fin.statementScope !== 'CONSOLIDATED') flags.push(`STATEMENT_SCOPE_${fin.statementScope}`);
  if (row?.kind === 'EBITDA_MARGIN' && ['BEHIND', 'STRETCH'].includes(row.status)) {
    const lo = num(/(\d{1,2}(?:\.\d+)?)\s*%?\s*(?:-|to)\s*\d{1,2}(?:\.\d+)?\s*%/.exec(statement)?.[1]);
    const quoted = [...statement.matchAll(/(\d{1,2}(?:\.\d+)?)\s*%/g)].map(m => Number(m[1]));
    if (lo !== null && quoted.some(v => v >= lo && v !== lo)) flags.push('MARGIN_BASIS_DIFFERS_FROM_COMPANY_REPORTED');
  }
  const current = computeGuidancePacing({ commitments: [{ statement: row?.statement || '', metric: '', target_value: row?.guided_text || '', timeline: row?.fiscal_year || '', created_at: row?.created_at || null }], fin });
  if (fin && !current.items.some(item => item.kind === row?.kind)) flags.push('REJECTED_BY_CURRENT_GUARDS');
  const linked = sourceItems.find(item => item.kind === row?.kind);
  if (linked && linked.guidedText !== row?.guided_text) flags.push('DIFFERS_FROM_SOURCE_LINKED_GUIDE');
  return [...new Set(flags)];
}

const summariseFulfilment = items => {
  if (!items.length) return 'NO_SOURCE_LINKED_GUIDE';
  const statuses = items.map(item => item.status);
  const good = statuses.filter(s => ['AHEAD', 'ON_TRACK', 'MET'].includes(s)).length;
  const bad = statuses.filter(s => ['BEHIND', 'MISSED'].includes(s)).length;
  if (bad && good) return 'MIXED';
  if (bad) return 'BEHIND';
  if (statuses.some(s => ['STRETCH', 'PARTIAL'].includes(s))) return good ? 'MIXED' : 'STRETCH';
  return statuses.every(s => s === 'AHEAD' || s === 'MET') ? 'AHEAD' : 'ON_TRACK';
};

const summariseOutlook = ({ directions, growth }) => {
  const raised = directions.includes('RAISED'), cut = directions.includes('CUT');
  if (raised && cut) return 'MIXED_REVISION';
  if (cut) return 'CUT';
  if (raised) return 'RAISED';
  const best = growth.reduce((max, g) => Math.max(max, g.lo), -Infinity);
  if (best >= OUTLOOK.strongGrowthPct) return 'STRONG_GROWTH_GUIDE';
  if (best >= OUTLOOK.growthPct) return 'GROWTH_GUIDE';
  if (best > 0) return 'LOW_GROWTH_GUIDE';
  return 'NO_NUMERIC_GROWTH_GUIDE';
};

export const VERDICT_ORDER = ['FULFILLING_AND_PROMISING', 'FULFILLING', 'PARTLY_FULFILLING', 'PROMISING_NOT_YET_PROVEN', 'AT_RISK', 'NO_TRACKABLE_GUIDANCE'];
export const VERDICT_TEXT = {
  FULFILLING_AND_PROMISING: 'Guidance being fulfilled, with raised or strong forward guidance',
  FULFILLING: 'Guidance being fulfilled',
  PARTLY_FULFILLING: 'Some guides on track, others behind',
  PROMISING_NOT_YET_PROVEN: 'Promising guidance, delivery not yet shown',
  AT_RISK: 'Guidance behind or cut',
  NO_TRACKABLE_GUIDANCE: 'No source-linked full-year guide to track'
};

const verdictFor = (fulfilment, outlook) => {
  const promising = ['RAISED', 'STRONG_GROWTH_GUIDE'].includes(outlook);
  if (fulfilment === 'BEHIND' || outlook === 'CUT') return 'AT_RISK';
  if (['AHEAD', 'ON_TRACK'].includes(fulfilment)) return promising ? 'FULFILLING_AND_PROMISING' : 'FULFILLING';
  if (fulfilment === 'MIXED') return 'PARTLY_FULFILLING';
  if (promising || outlook === 'GROWTH_GUIDE' || outlook === 'MIXED_REVISION') return 'PROMISING_NOT_YET_PROVEN';
  return 'NO_TRACKABLE_GUIDANCE';
};

/**
 * @param {{ticker, fin, finFiling, filings, claims, legacyPacing, asOf}} input
 *   fin: verified_financials of the latest statement with year-to-date columns; finFiling: {id,url,filingDate}
 *   filings: [{id, filingDate, url, kind, annualGuidance[], guidanceChanges[]}] completed calls/decks/press releases
 */
/** Company-wide growth claims (firm, single stated fiscal year) as outlook entries; same shape as forwardGrowthGuides. */
export function claimGrowthGuides(claims, { currentFy, companyName = null }) {
  const out = [];
  const cur = Number(String(currentFy || '').slice(2));
  for (const c of asList(claims)) {
    const metric = String(c.metric_key ?? c.metricKey ?? '').toUpperCase();
    if (!/GROWTH/.test(metric) || /VOLUME|SEGMENT|ORDER|INDUSTRY|MARKET|CAGR|CONTENT/.test(metric) || normaliseUnit(c.unit) !== 'PCT') continue;
    const read = readClaim(c, { currentFy, companyName });
    if (read.skip) continue;
    const fy = [null, read.fy.slice(2)];
    const fyNum = Number(fy[1].slice(-2));
    if (cur && (fyNum < cur || fyNum > cur + 1)) continue;
    const lo = num(c.target_low ?? c.targetLow) ?? num(c.target_high ?? c.targetHigh);
    if (!(lo > 0) || lo > 200) continue;
    const hi = num(c.target_high ?? c.targetHigh) ?? lo;
    const subject = /PAT|PROFIT|EARNINGS|EPS/.test(metric) ? 'PROFIT' : /EBITDA/.test(metric) ? 'EBITDA' : /REVENUE|SALES|TOPLINE|TURNOVER/.test(metric) ? 'REVENUE' : 'UNSPECIFIED';
    out.push({ fy: `FY${fy[1].slice(-2)}`, lo, hi, subject, text: c.source_quote ?? c.sourceQuote ?? '',
      source: { tier: c.tier || 'LEDGER_CANDIDATE', url: c.source_url ?? c.sourceUrl ?? null }, direction: null });
  }
  return out;
}

export function buildGuidanceFulfilment({ ticker, companyName = null, fin = null, finFiling = null, filings = [], claims = [], discovered = [], discoveryCoverage = null, legacyPacing = [], asOf = new Date().toISOString() } = {}) {
  claims = [...asList(claims), ...asList(discovered).map(c => ({ ...c, tier: 'DISCOVERED_CANDIDATE' }))];
  const cutoff = Date.parse(asOf) - OUTLOOK.lookbackDays * dayMs;
  const recent = asList(filings).filter(f => Date.parse(f.filingDate) >= cutoff)
    .sort((a, b) => Date.parse(b.filingDate) - Date.parse(a.filingDate));
  const bulletGuides = [];
  for (const filing of recent) {
    asList(filing.annualGuidance).forEach((text, index) => bulletGuides.push(...bulletToGuides(text, { filing, index, list: 'annual_guidance' })));
    asList(filing.guidanceChanges).forEach((text, index) => bulletGuides.push(...bulletToGuides(text, { filing, index, list: 'guidance_changes' })));
  }

  // 1. pacing from each tier; the best tier per metric kind is the guide in force
  const items = [];
  const skipped = [];
  const statementFy = fin?.quarterEnded ? fyLabel(fiscalYearOfDate(`${String(fin.quarterEnded).slice(0, 10)}T12:00:00Z`)) : fyLabel(fiscalYearOfDate(asOf));
  for (const claim of asList(claims)) {
    const guide = ledgerClaimToGuide(claim, { currentFy: statementFy, companyName });
    if (guide.skip) { skipped.push({ tier: claim.tier || 'LEDGER', reason: guide.skip, quote: String(claim.source_quote ?? claim.sourceQuote ?? '').slice(0, 160) }); continue; }
    // an explicitly scoped claim must match the statement; an inferred (UNRESOLVED) scope is paced on the statement shown, and flagged
    if (fin?.statementScope && guide.accountingScope !== 'UNRESOLVED' && guide.accountingScope !== fin.statementScope) { skipped.push({ tier: guide.source.tier, reason: 'STATEMENT_SCOPE_DIFFERS', quote: guide.statement.slice(0, 160) }); continue; }
    const item = paceStructuredGuide({ ...guide, fin });
    if (item) items.push({ ...item, source: guide.source, quote: guide.statement, flags: guide.flags || [] });
  }
  if (fin) {
    const byId = new Map(bulletGuides.map(g => [g.id, g]));
    // computeGuidancePacing keeps the NEWEST guide per kind; run it on the bullets alone so its guards and order apply unchanged
    const paced = computeGuidancePacing({ commitments: bulletGuides.filter(g => g.timeline !== 'MULTI'), fin });
    for (const item of paced.items) {
      const g = byId.get(item.commitmentId);
      items.push({ ...item, source: g?.source || { tier: 'FILING_HIGHLIGHT' }, quote: g?.displayText || g?.rawText || item.statement });
    }
    // EBITDA growth is not paced by the alert path; read it here from a bullet that names EBITDA growth and a full-year period
    for (const g of [...bulletGuides].sort((a, b) => Date.parse(b.source.filingDate) - Date.parse(a.source.filingDate))) {
      const body = g.statement.includes(':') ? g.statement.slice(g.statement.indexOf(':') + 1) : g.statement;
      if (!/\bebitda\b/i.test(g.statement) || !/\bgrowth\b|\bgrow\b/i.test(g.statement) || /\bmargin\b/i.test(body)) continue;
      if (PART_OF_BUSINESS.test(g.statement) || g.timeline === 'MULTI') continue;
      const fy = g.timeline || (/\b(?:full year|for the year)\b/i.test(g.statement) ? statementFy : null);
      const m = /(\d{1,3}(?:\.\d+)?)\s*(?:-|to)\s*(\d{1,3}(?:\.\d+)?)\s*%/.exec(g.statement) || /(\d{1,3}(?:\.\d+)?)\s*%/.exec(g.statement);
      if (!fy || !m) continue;
      const item = paceStructuredGuide({ kind: 'EBITDA_GROWTH', lo: Number(m[1]), hi: Number(m[2] ?? m[1]), fy, fin, statement: g.statement });
      if (item) { items.push({ ...item, source: g.source, quote: g.displayText || g.rawText, flags: g.timeline ? [] : ['PERIOD_FROM_RELATIVE_WORDING'] }); break; }
    }
  }
  const bestByKind = new Map();
  const banded = item => /[–-]/.test(String(item.guidedText || '')) ? 0 : 1;
  for (const item of items) {
    const prev = bestByKind.get(item.kind);
    // best tier wins; within a tier an explicit band ("20-25%") beats a bare floor quoted earlier in the same answer
    if (!prev || TIER_RANK[item.source.tier] < TIER_RANK[prev.source.tier] ||
      (TIER_RANK[item.source.tier] === TIER_RANK[prev.source.tier] && banded(item) < banded(prev))) bestByKind.set(item.kind, item);
  }
  const fulfilmentItems = [...bestByKind.values()].sort((a, b) => pacingSeverity(b.status) - pacingSeverity(a.status));

  // 2. outlook: explicit revisions in the latest 120 days of calls/decks, and the best company-wide growth guide
  const currentFy = fin?.quarterEnded ? fyLabel(fiscalYearOfDate(`${String(fin.quarterEnded).slice(0, 10)}T12:00:00Z`)) : fyLabel(fiscalYearOfDate(asOf));
  const revisionCutoff = Date.parse(asOf) - 120 * dayMs;
  const revisions = bulletGuides.filter(g => g.direction && g.direction !== 'REAFFIRMED' && Date.parse(g.source.filingDate) >= revisionCutoff);
  // one call often repeats in the deck and press release: keep each distinct revision sentence once
  const seenRevision = new Set();
  const uniqueRevisions = revisions.filter(g => { const key = `${g.direction}|${g.statement.toLowerCase()}`; if (seenRevision.has(key)) return false; seenRevision.add(key); return true; });
  const growthSeen = new Set();
  const growth = [...claimGrowthGuides(claims, { currentFy, companyName }), ...forwardGrowthGuides(bulletGuides, { currentFy })]
    .filter(g => { const key = `${g.fy}|${g.lo}|${g.hi}|${g.subject}`; if (growthSeen.has(key)) return false; growthSeen.add(key); return true; });
  const outlook = summariseOutlook({ directions: uniqueRevisions.map(g => g.direction), growth });
  const fulfilment = summariseFulfilment(fulfilmentItems);
  const verdict = verdictFor(fulfilment, outlook);

  // 3. legacy readings: shown with flags only
  const latestAsOf = asList(legacyPacing).reduce((max, row) => (String(row.as_of) > max ? String(row.as_of) : max), '');
  const legacy = asList(legacyPacing).filter(row => String(row.as_of) === latestAsOf)
    .map(row => ({ kind: row.kind, fiscalYear: row.fiscal_year, status: row.status, guidedText: row.guided_text, statement: row.statement,
      flags: auditLegacyPacingRow(row, { fin, sourceItems: fulfilmentItems }) }));

  // A legacy reading with no hard flag is still unverified (no source ID), but worth showing where no source-linked guide exists.
  const HARD = new Set(['NOT_A_FORWARD_GUIDE', 'VOLUME_NOT_REVENUE', 'REJECTED_BY_CURRENT_GUARDS', 'MARGIN_BASIS_DIFFERS_FROM_COMPANY_REPORTED', 'DIFFERS_FROM_SOURCE_LINKED_GUIDE']);
  for (const l of legacy) l.usableAsLead = !l.flags.some(flag => HARD.has(flag)) && !fulfilmentItems.some(item => item.kind === l.kind);
  const fy = fulfilmentItems[0]?.fy || currentFy;
  return {
    ticker, verdict, verdictText: VERDICT_TEXT[verdict], fulfilment, outlook, fiscalYear: fy,
    statement: fin ? { quarterEnded: fin.quarterEnded || null, ytdMonths: fin.ytdMonths || null, scope: fin.statementScope || null,
      evidenceTier: fin.isVerified === true ? 'VERIFIED' : 'PARSER_STATEMENT_UNFLAGGED', filingId: finFiling?.id || null, url: finFiling?.url || null } : null,
    items: fulfilmentItems.map(item => ({ kind: item.kind, fy: item.fy, status: item.status, guidedText: item.guidedText, basis: item.basis || null,
      ytdLabel: item.ytdLabel, ytdGrowthPct: num(item.ytdGrowthPct), requiredLowPct: num(item.requiredLowPct), gapPts: num(item.gapPts),
      line: String(item.line || '').replace(/\*/g, ''), quote: item.quote, source: item.source, flags: item.flags || [] })),
    revisions: uniqueRevisions.map(g => ({ direction: g.direction, text: g.displayText || g.rawText, source: g.source })),
    growthGuides: growth, skipped, legacy, discoveryCoverage,
    caveat: 'In-year pacing of the full-year guide on the latest year-to-date statement; provisional, not a reviewed year-end MET/MISSED verdict.'
  };
}

const VERDICT_RANK = Object.fromEntries(VERDICT_ORDER.map((v, i) => [v, i]));
export const sortByVerdict = rows => [...rows].sort((a, b) => (VERDICT_RANK[a.verdict] - VERDICT_RANK[b.verdict]) || String(a.ticker).localeCompare(String(b.ticker)));

/** Build a consolidated 6M/9M fin statement from integrated_result_evidence XBRL when PDFs omit cumulative columns. */
export function xbrlRecordsToYtdFin(records = [], { asOf = Date.now() } = {}) {
  const cutoff = typeof asOf === 'number' ? asOf : Date.parse(asOf);
  const revisions = latestConsolidatedRevisions(records, cutoff);
  const ytdMonthsOf = (ytd, periodEnd) => {
    const start = String(ytd?.start || '');
    const end = String(ytd?.end || periodEnd || '').slice(0, 10);
    const y = Number(end.slice(0, 4));
    if (end.endsWith('-09-30') && start === `${y}-04-01`) return 6;
    if (end.endsWith('-12-31') && start === `${y}-04-01`) return 9;
    return null;
  };
  const valid = [...revisions.entries()]
    .filter(([, entry]) => !entry.conflict && Number.isFinite(entry.record?.statement?.ytd?.revenueCr) && entry.record.statement.ytd.revenueCr > 0)
    .map(([periodEnd, entry]) => ({ periodEnd, record: entry.record, ytdMonths: ytdMonthsOf(entry.record.statement.ytd, periodEnd) }))
    .filter((row) => row.ytdMonths)
    .sort((a, b) => b.periodEnd.localeCompare(a.periodEnd));
  const cur = valid[0];
  if (!cur) return null;
  const year = Number(cur.periodEnd.slice(0, 4));
  const priorYtdRec = revisions.get(`${year - 1}-${cur.periodEnd.slice(5)}`)?.conflict ? null : revisions.get(`${year - 1}-${cur.periodEnd.slice(5)}`)?.record;
  const priorFyRec = revisions.get(`${year}-03-31`)?.conflict ? null : revisions.get(`${year}-03-31`)?.record;
  const ytd = cur.record.statement.ytd;
  const pYtd = priorYtdRec?.statement?.ytd || null;
  const pFy = priorFyRec?.statement?.ytd || null;
  const rev = Number(ytd.revenueCr);
  const revPrior = Number.isFinite(pYtd?.revenueCr) ? Number(pYtd.revenueCr) : null;
  const fyPriorRev = Number.isFinite(pFy?.revenueCr) ? Number(pFy.revenueCr) : null;
  // Use one consistent PAT basis (owners' if reconciled across periods, else group); never mix bases.
  const patBasis = Number.isFinite(ytd.ownersPatCr) ? 'ownersPatCr' : Number.isFinite(ytd.groupPatCr) ? 'groupPatCr' : null;
  const ytdPat = patBasis && Number.isFinite(ytd[patBasis]) ? Number(ytd[patBasis]) : null;
  const ytdPatPrior = patBasis && Number.isFinite(pYtd?.[patBasis]) ? Number(pYtd[patBasis]) : null;
  const fyPriorPat = patBasis && Number.isFinite(pFy?.[patBasis]) ? Number(pFy[patBasis]) : null;
  const pctDiff = (a, b) => (a != null && b > 0 ? Number(((a - b) / b * 100).toFixed(2)) : null);
  return {
    fin: {
      quarterEnded: cur.periodEnd, ytdMonths: cur.ytdMonths, statementScope: 'CONSOLIDATED', isVerified: true,
      ytdRevenue: rev, ytdRevenuePrior: revPrior, fyPriorRevenue: fyPriorRev, ytdRevenueYoYGrowthPct: pctDiff(rev, revPrior),
      ytdPat, ytdPatPrior, fyPriorPat, ytdPatYoYGrowthPct: pctDiff(ytdPat, ytdPatPrior)
    },
    finFiling: { id: null, url: cur.record.statement.ixbrlUrl || cur.record.statement.xbrlUrl || null, filingDate: cur.record.published_at || null }
  };
}

/** Read-only inputs for every tracked share. */
export async function loadGuidanceFulfilmentInputs(pool, { asOf = new Date().toISOString() } = {}) {
  const { rows: stocks } = await pool.query("SELECT id,ticker,company_name FROM stocks WHERE category IN ('Core','Watchlist') ORDER BY ticker");
  const tickers = stocks.map(s => s.ticker);
  if (!tickers.length) return { stocks, asOf, byTicker: {} };
  const since = new Date(Date.parse(asOf) - (OUTLOOK.lookbackDays + 30) * dayMs).toISOString();
  const xbrlSince = new Date(Date.parse(asOf) - 730 * dayMs).toISOString().slice(0, 10);
  const [{ rows: finRows }, { rows: filingRows }, { rows: tables }] = await Promise.all([
    pool.query(`SELECT id,ticker,filing_date,attachment_url,event_analysis->'institutional_verdict'->'verified_financials' AS fin
      FROM corporate_announcements WHERE ticker=ANY($1::text[]) AND filing_date >= $2
        AND COALESCE(event_analysis->>'foreign_filing','false')<>'true'
        AND (event_analysis->'institutional_verdict'->'verified_financials'->>'ytdMonths' IN ('6','9')
          OR event_analysis->'institutional_verdict'->'verified_financials'->>'fyEnded' IS NOT NULL)
      ORDER BY filing_date DESC`, [tickers, since]),
    pool.query(`SELECT id,ticker,filing_date,attachment_url,event_analysis->'digest_item'->>'kind' AS kind,
        event_analysis->'institutional_verdict'->'concall_highlights'->'annual_guidance' AS annual_guidance,
        event_analysis->'institutional_verdict'->'concall_highlights'->'guidance_changes' AS guidance_changes
      FROM corporate_announcements WHERE ticker=ANY($1::text[]) AND filing_date >= $2 AND deep_dive_status='completed'
        AND COALESCE(event_analysis->>'foreign_filing','false')<>'true'
        AND (jsonb_array_length(COALESCE(event_analysis->'institutional_verdict'->'concall_highlights'->'annual_guidance','[]'::jsonb))>0
          OR jsonb_array_length(COALESCE(event_analysis->'institutional_verdict'->'concall_highlights'->'guidance_changes','[]'::jsonb))>0)`, [tickers, since]),
    pool.query("SELECT to_regclass('public.management_guidance_claims') AS claims, to_regclass('public.guidance_pacing_history') AS pacing, to_regclass('public.integrated_result_evidence') AS xbrl")
  ]);
  const claims = tables[0]?.claims ? (await pool.query(`SELECT c.* FROM management_guidance_claims c
      JOIN corporate_announcements a ON a.id=c.source_announcement_id AND a.ticker=c.ticker WHERE c.ticker=ANY($1::text[])`, [tickers])).rows : [];
  const pacing = tables[0]?.pacing ? (await pool.query('SELECT * FROM guidance_pacing_history WHERE ticker=ANY($1::text[])', [tickers])).rows : [];
  const xbrlRows = tables[0]?.xbrl ? (await pool.query(`SELECT stock_id, period_end::text AS period_end, published_at, first_verified_at, content_sha256, statement
      FROM integrated_result_evidence WHERE stock_id=ANY($1::uuid[]) AND period_end >= $2`, [stocks.map(s => s.id), xbrlSince])).rows : [];
  const byTicker = {};
  for (const s of stocks) byTicker[s.ticker] = { companyName: s.company_name || null, fin: null, finFiling: null, filings: [], claims: [], legacyPacing: [] };
  // latest statement period first; within one period the consolidated statement is preferred
  const rank = fin => `${String(fin?.fyEnded || fin?.quarterEnded || '').slice(0, 10)}|${fin?.statementScope === 'CONSOLIDATED' ? 1 : 0}`;
  for (const row of [...finRows].sort((a, b) => rank(b.fin).localeCompare(rank(a.fin)))) {
    const slot = byTicker[row.ticker];
    if (slot && !slot.fin && row.fin) { slot.fin = row.fin; slot.finFiling = { id: row.id, url: row.attachment_url, filingDate: row.filing_date }; }
  }
  const xbrlByStock = new Map();
  for (const row of xbrlRows) {
    if (!xbrlByStock.has(row.stock_id)) xbrlByStock.set(row.stock_id, []);
    xbrlByStock.get(row.stock_id).push(row);
  }
  for (const s of stocks) {
    const slot = byTicker[s.ticker];
    const xbrl = xbrlRecordsToYtdFin(xbrlByStock.get(s.id) || [], { asOf });
    if (xbrl && (!slot.fin || ((!slot.fin.ytdMonths || slot.fin.statementScope !== 'CONSOLIDATED') && xbrl.fin.quarterEnded >= String(slot.fin.quarterEnded || '')))) {
      slot.fin = xbrl.fin;
      slot.finFiling = xbrl.finFiling;
    }
  }
  for (const row of filingRows) byTicker[row.ticker]?.filings.push({ id: row.id, filingDate: new Date(row.filing_date).toISOString(), url: row.attachment_url,
    kind: row.kind, annualGuidance: asList(row.annual_guidance), guidanceChanges: asList(row.guidance_changes) });
  for (const row of claims) byTicker[row.ticker]?.claims.push(row);
  for (const row of pacing) byTicker[row.ticker]?.legacyPacing.push({ ...row, as_of: new Date(row.as_of).toISOString().slice(0, 10) });
  return { stocks, asOf, byTicker };
}

export function buildPortfolioGuidanceFulfilment({ byTicker = {}, asOf = new Date().toISOString() } = {}) {
  return sortByVerdict(Object.entries(byTicker).map(([ticker, input]) => buildGuidanceFulfilment({ ticker, ...input, asOf })));
}
