/**
 * Multi-quarter business momentum, institutional ownership flow, and expectations attribution.
 * Pure, deterministic research screen: pairs metrics strictly by (periodEnd, scope), never blends
 * unrelated horizons, never bridges missing quarters, never substitutes missing data for passing checks,
 * and validates snapshot freshness.
 */
import { assessSnapshotFreshness } from './valuation-inputs.service.js';
import { IMPLIED_GROWTH_STATUS, solveImpliedGrowth } from './asymmetric-mispricing-ranking.service.js';

const finite = (v) => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
const round2 = (v) => Math.round(v * 100) / 100;
const fmtPct = (v) => `${v >= 0 ? '+' : ''}${v.toFixed(1)}%`;
const fmtPp = (v) => `${v >= 0 ? '+' : ''}${v.toFixed(2)} pp`;
const daysBetween = (a, b) => {
  const ta = Date.parse(String(a || ''));
  const tb = Date.parse(String(b || ''));
  return Number.isFinite(ta) && Number.isFinite(tb) ? Math.round(Math.abs(tb - ta) / 86400000) : null;
};
const isAdjacentPeriod = (olderEnd, newerEnd) => {
  const gap = daysBetween(olderEnd, newerEnd);
  return gap !== null && gap <= 105;
};

/** Select a single consistent statement scope (prefer CONSOLIDATED) and deduplicate strictly by periodEnd. */
function normalizeQuarterHistory(resultHistory = []) {
  const rows = (resultHistory || []).filter((q) => q && typeof q.periodEnd === 'string' && q.periodEnd.length >= 10);
  const hasConsolidated = rows.some((q) => String(q.scope || q.statementScope || '').toUpperCase() === 'CONSOLIDATED');
  const firstExplicitScope = rows.map((q) => String(q.scope || q.statementScope || '').toUpperCase()).find(Boolean) || null;
  const targetScope = hasConsolidated ? 'CONSOLIDATED' : firstExplicitScope;

  const filtered = targetScope
    ? rows.filter((q) => String(q.scope || q.statementScope || '').toUpperCase() === targetScope)
    : rows;

  const byPeriod = new Map();
  for (const q of filtered) {
    const key = String(q.periodEnd).slice(0, 10);
    const prev = byPeriod.get(key);
    const qCompleteness = (finite(q.revenueYoYPct) !== null ? 1 : 0) + (finite(q.patYoYPct) !== null ? 1 : 0);
    const pCompleteness = prev ? (finite(prev.revenueYoYPct) !== null ? 1 : 0) + (finite(prev.patYoYPct) !== null ? 1 : 0) : -1;
    const qFiled = Date.parse(q.filingDate || q.filedAt || '');
    const pFiled = Date.parse(prev?.filingDate || prev?.filedAt || '');
    const newerFiled = prev && Number.isFinite(qFiled) && Number.isFinite(pFiled) && qFiled > pFiled;
    if (!prev || newerFiled || ((!Number.isFinite(qFiled) || !Number.isFinite(pFiled)) && qCompleteness > pCompleteness)) {
      byPeriod.set(key, { ...q, periodEnd: key });
    }
  }
  return [...byPeriod.values()].sort((a, b) => a.periodEnd.localeCompare(b.periodEnd)).slice(-4);
}

function classifyQuarters(chronological) {
  const latestQ = chronological.at(-1) || null;
  const prevQ = chronological.length >= 2 ? chronological[chronological.length - 2] : null;
  const latestRev = finite(latestQ?.revenueYoYPct);
  const latestPat = finite(latestQ?.patYoYPct);

  let interveningQuarterMissing = false;
  let patBasisChanged = false;
  let lastPatBasis = null;
  for (let i = 0; i < chronological.length; i++) {
    if (i > 0 && !isAdjacentPeriod(chronological[i - 1].periodEnd, chronological[i].periodEnd)) {
      interveningQuarterMissing = true;
    }
    if (chronological[i].patBasis) {
      if (lastPatBasis && chronological[i].patBasis !== lastPatBasis) patBasisChanged = true;
      lastPatBasis = chronological[i].patBasis;
    }
  }

  // Strictly contiguous chronological tails ending at the latest quarter — never bridge null or skipped quarters.
  const revs = [];
  for (let i = chronological.length - 1; i >= 0; i--) {
    if (i < chronological.length - 1 && !isAdjacentPeriod(chronological[i].periodEnd, chronological[i + 1].periodEnd)) break;
    const r = finite(chronological[i].revenueYoYPct);
    if (r === null) break;
    revs.unshift(r);
  }
  const pats = [];
  for (let i = chronological.length - 1; i >= 0; i--) {
    if (i < chronological.length - 1) {
      if (!isAdjacentPeriod(chronological[i].periodEnd, chronological[i + 1].periodEnd)) break;
      if (chronological[i].patBasis && chronological[i + 1].patBasis && chronological[i].patBasis !== chronological[i + 1].patBasis) break;
    }
    const p = finite(chronological[i].patYoYPct);
    if (p === null) break;
    pats.unshift(p);
  }

  let cadence = revs.length ? 'STEADY' : 'UNAVAILABLE';
  if (latestRev !== null && latestRev >= 15 && latestPat !== null && latestPat < 10 && latestRev - latestPat >= 20) {
    cadence = 'PROFIT_LAGGING';
  } else if (revs.length >= 3 && latestRev !== null) {
    const n = revs.length;
    const monotonicUp = revs[n - 1] > revs[n - 2] && revs[n - 2] > revs[n - 3];
    const stepUp = revs[n - 1] - revs[0] >= 10 && revs[n - 1] > revs[n - 2];
    const monotonicDown = revs[n - 1] < revs[n - 2] && revs[n - 2] < revs[n - 3];
    const steepDrop = Math.max(...revs.slice(0, -1)) - latestRev >= 15 && latestRev < 12;
    if (latestRev >= 15 && (monotonicUp || stepUp)) cadence = 'ACCELERATING';
    else if (monotonicDown || steepDrop) cadence = 'DECELERATING';
    else if (revs[n - 2] !== undefined && latestRev >= 20 && latestRev - revs[n - 2] >= 10) cadence = 'INFLECTING_UP';
    else if (revs.slice(-2).every((v) => v >= 20)) cadence = 'COMPOUNDING';
    else if (latestRev < 10) cadence = 'SLOW_TOPLINE';
  } else if (revs.length >= 2 && latestRev !== null && latestRev >= 20 && latestRev - revs[revs.length - 2] >= 10) {
    cadence = 'INFLECTING_UP';
  } else if (revs.length >= 2 && revs.slice(-2).every((v) => v >= 20)) {
    cadence = 'COMPOUNDING';
  } else if (latestRev !== null && latestRev < 10) {
    cadence = 'SLOW_TOPLINE';
  }

  return {
    cadence,
    revs,
    pats,
    latestRev,
    latestPat,
    latestPatBasis: latestQ?.patBasis || null,
    latestQuarter: latestQ,
    prevQuarter: prevQ,
    patUnavailable: latestRev !== null && latestPat === null,
    interveningQuarterMissing,
    patBasisChanged
  };
}

const UNRELIABLE_OWNERSHIP_STATUSES = new Set(['STALE', 'NO_HISTORY', 'INVALID_TOTAL', 'INVALID_PRIOR_TOTAL', 'MISSING_PRIOR_QUARTER']);

function summarizeOwnershipFlow(ownership) {
  const valid = (ownership?.history || [])
    .filter((h) => h && h.valid !== false && typeof h.periodEnd === 'string' && h.periodEnd.length >= 10)
    .sort((a, b) => b.periodEnd.localeCompare(a.periodEnd))
    .slice(0, 4);
  if (valid.length < 2) return null;

  const newest = valid[0];
  const oldest = valid[valid.length - 1];
  const prev = valid[1];
  const delta = (a, b) => (finite(a) !== null && finite(b) !== null ? round2(Number(a) - Number(b)) : null);

  let skippedQuarter = false;
  for (let i = 1; i < valid.length; i++) {
    if (!isAdjacentPeriod(valid[i].periodEnd, valid[i - 1].periodEnd)) skippedQuarter = true;
  }

  const prevAdjacent = isAdjacentPeriod(prev.periodEnd, newest.periodEnd);
  const promoter1q = prevAdjacent ? delta(newest.promoters, prev.promoters) : null;
  const promoterSpan = delta(newest.promoters, oldest.promoters);
  const fiiSpan = delta(newest.fiis, oldest.fiis);
  const diiSpan = delta(newest.diis, oldest.diis);
  // Require BOTH FII and DII on the exact same two filings before computing combined institutional flow.
  const instSpan = fiiSpan !== null && diiSpan !== null ? round2(fiiSpan + diiSpan) : null;

  const fii1q = prevAdjacent ? delta(newest.fiis, prev.fiis) : null;
  const priorAdjacent = valid.length >= 3 && isAdjacentPeriod(valid[2].periodEnd, prev.periodEnd);
  const fiiPrev1q = priorAdjacent ? delta(prev.fiis, valid[2].fiis) : null;
  const fiiTurningUp = Boolean(fii1q !== null && fii1q >= 0.4 && fiiPrev1q !== null && fiiPrev1q <= -0.5);

  const stale = UNRELIABLE_OWNERSHIP_STATUSES.has(ownership?.status);
  return {
    quarters: valid.length,
    spanLabel: `${oldest.quarter || oldest.periodEnd}→${newest.quarter || newest.periodEnd}`,
    latestQuarterLabel: newest.quarter || newest.periodEnd,
    promoter1q,
    promoterSpan,
    fii1q,
    fiiSpan,
    diiSpan,
    instSpan,
    fiiTurningUp,
    skippedQuarter,
    stale,
    allThreeIncreased: Boolean(!stale && ownership?.allThreeIncreased)
  };
}

function normalizeTextKey(text) {
  return String(text || '').toLowerCase().replace(/[^a-z0-9.]+/g, ' ').trim();
}

const normalizeRevScope = (scope) => {
  const up = String(scope || '').toUpperCase();
  return !up || up === 'UNRESOLVED' ? 'CONSOLIDATED' : up;
};

const normalizeFyToken = (text) => {
  const span = /\bfy\s*'?\d{2,4}\s*[-/]\s*'?(\d{2,4})\b/i.exec(String(text || ''));
  if (span) return `FY${span[1].slice(-2)}`;
  const single = /\bfy\s*'?(\d{2,4})\b/i.exec(String(text || ''));
  return single ? `FY${single[1].slice(-2)}` : '';
};

const inferFyFromDateMs = (ms) => {
  if (!Number.isFinite(ms)) return '';
  const d = new Date(ms);
  const year = d.getUTCMonth() >= 3 ? d.getUTCFullYear() + 1 : d.getUTCFullYear();
  return `FY${String(year).slice(-2)}`;
};

const inferMetricFromText = (text) => {
  const s = String(text || '');
  if (/ebitda\s*margin|operating\s*margin|\bopm\b/i.test(s)) return 'EBITDA_MARGIN';
  if (/(?:pat|net|profit)\s*margin/i.test(s)) return 'PAT_MARGIN';
  if (/\bgross\s*margin\b/i.test(s)) return 'GROSS_MARGIN';
  if (/\bmargin\b/i.test(s)) return 'MARGIN';
  if (/\bebitda\b.*\b(?:growth|grow)\b|\b(?:growth|grow)\b.*\bebitda\b/i.test(s)) return 'EBITDA_GROWTH';
  if (/\b(?:pat|profit|earnings)\b.*\b(?:growth|grow)\b|\b(?:growth|grow)\b.*\b(?:pat|profit|earnings)\b/i.test(s)) return 'PAT_GROWTH';
  if (/\bvolume\b.*\b(?:growth|grow)\b|\b(?:growth|grow)\b.*\bvolume\b/i.test(s)) return 'VOLUME_GROWTH';
  if (/\border(?:\s+book|\s+inflow)?\b.*\b(?:growth|grow)\b|\b(?:growth|grow)\b.*\border(?:\s+book|\s+inflow)?\b/i.test(s)) return 'ORDER_GROWTH';
  if (/(?:revenue|topline|sales|turnover|organic|company).*?\b(?:growth|grow|cagr)\b|\b(?:growth|grow)\b.*?\b(?:revenue|topline|sales|turnover)\b|\d+(?:\.\d+)?x/i.test(s)) return 'REVENUE_GROWTH';
  if (/\b(?:revenue|sales|topline|turnover)\b/i.test(s)) {
    const body = s.includes(':') ? s.slice(s.indexOf(':') + 1) : s;
    return /%/.test(body.split(/[();]/)[0]) ? 'REVENUE_GROWTH' : 'REVENUE_ABS';
  }
  if (/\bebitda\b/i.test(s)) return 'EBITDA_ABS';
  if (/\b(?:pat|profit|earnings)\b/i.test(s)) return 'PAT_ABS';
  return '';
};

const normBand = (lo, hi) => (lo == null || !Number.isFinite(Number(lo)) ? '' : `${Number(lo)}-${Number(hi ?? lo)}`);

const parseNumericRange = (segment) => {
  if (!segment) return '';
  const clean = String(segment).replace(/(\d),(?=\d)/g, '$1').replace(/[–—−]/g, '-');
  const m = clean.match(/(\d+(?:\.\d+)?)\s*%?\s*(?:to|-)\s*(\d+(?:\.\d+)?)|(\d+(?:\.\d+)?)/i);
  if (!m) return '';
  if (m[1] && m[2]) return `${Number(m[1])}-${Number(m[2])}`;
  return `${Number(m[3])}-${Number(m[3])}`;
};

const stripPeriodTokens = (s) => String(s || '')
  .replace(/\bfy\s*'?\d{2,4}(?:\s*[-/]\s*'?\d{2,4})?\b/gi, '')
  .replace(/\b(?:q[1-4]|h[12]|9m|6m|3m|1h|2h)\b/gi, '');

const parseRevisionTextMeta = (rev) => {
  const rawText = String(rev?.text || '');
  const cleanText = rawText.replace(/(\d),(?=\d)/g, '$1').replace(/[–—−]/g, '-');
  const bodyText = cleanText.includes(':') ? cleanText.slice(cleanText.indexOf(':') + 1) : cleanText;
  const arrowParts = bodyText.split('->');
  const fromBand = rev?.fromLo != null
    ? normBand(rev.fromLo, rev.fromHi)
    : (arrowParts.length >= 2 ? parseNumericRange(stripPeriodTokens(arrowParts[0])) : '');
  const toBand = rev?.lo != null
    ? normBand(rev.lo, rev.hi)
    : (arrowParts.length >= 2
      ? parseNumericRange(stripPeriodTokens(arrowParts[1]).split(/[(),;]/)[0])
      : parseNumericRange(stripPeriodTokens(bodyText).split(/[(),;]/)[0]));
  const dateMs = Date.parse(rev?.source?.filingDate || rev?.filingDate || '');
  const fy = String(rev?.fy || normalizeFyToken(rawText) || inferFyFromDateMs(dateMs)).toUpperCase();
  const metric = String(rev?.metric || inferMetricFromText(rawText)).toUpperCase();
  const scope = normalizeRevScope(rev?.accountingScope);
  const url = rev?.source?.url || rev?.url || '';
  return { direction: rev?.direction, metric, fy, scope, fromBand, toBand, url, dateMs, textKey: `${rev?.direction}|${url}|${normalizeTextKey(rawText)}` };
};

function isSameCycle(a, b) {
  if (a.url && b.url && a.url === b.url) return true;
  if (Number.isFinite(a.dateMs) && Number.isFinite(b.dateMs)) {
    return Math.abs(a.dateMs - b.dateMs) <= 45 * 86400000;
  }
  return false;
}

function isDuplicateRevision(existing, candidate) {
  if (existing.linkKey && candidate.linkKey && existing.linkKey === candidate.linkKey) return true;
  if (existing.textKey && candidate.textKey && existing.textKey === candidate.textKey) return true;
  if (existing.direction !== candidate.direction) return false;
  if (existing.scope !== candidate.scope) return false;
  // Never allow an uncategorized metric or missing FY to collapse against a different/named item.
  if (!existing.metric || !candidate.metric || existing.metric !== candidate.metric) return false;
  if (!existing.fy || !candidate.fy || existing.fy !== candidate.fy) return false;

  if (existing.toBand && candidate.toBand && existing.toBand === candidate.toBand) {
    // If both carry fromBand, they must match so 10->12 and 12->15 stay distinct even within one cycle.
    if (existing.fromBand && candidate.fromBand && existing.fromBand !== candidate.fromBand) return false;
    if (isSameCycle(existing, candidate)) return true;
    // Exact identical transition without timestamps collides when URL is shared or missing
    if (!Number.isFinite(existing.dateMs) && !Number.isFinite(candidate.dateMs) && existing.fromBand === candidate.fromBand) {
      return true;
    }
  }
  return false;
}

function summarizeRevisions({ guidanceFulfilment, trajectoryTracks, delivery }) {
  const recorded = [];

  // 1. Structured trajectories keep distinct transitions (10->12 and 12->15 remain 2 separate raises).
  for (const track of (trajectoryTracks || [])) {
    const versions = track?.versions || [];
    for (let i = 1; i < versions.length; i++) {
      const prev = versions[i - 1];
      const cur = versions[i];
      if (cur.change !== 'RAISED' && cur.change !== 'CUT') continue;
      const item = {
        direction: cur.change,
        metric: String(track.kind || '').toUpperCase(),
        fy: String(track.fy || '').toUpperCase(),
        scope: normalizeRevScope(cur.accountingScope || prev?.accountingScope || track.accountingScope),
        fromBand: normBand(prev?.lo, prev?.hi),
        toBand: normBand(cur.lo, cur.hi),
        url: cur.url || '',
        dateMs: Date.parse(cur.date || ''),
        linkKey: cur.id && prev?.id ? `LINK:${cur.id}:${prev.id}` : null,
        textKey: null
      };
      if (!recorded.some((r) => isDuplicateRevision(r, item))) recorded.push(item);
    }
  }

  // 2. Match 120-day revisions against recorded trajectory transitions and same-cycle cross-filing echoes.
  for (const rev of (guidanceFulfilment?.revisions || [])) {
    if (rev?.direction !== 'RAISED' && rev?.direction !== 'CUT') continue;
    const item = parseRevisionTextMeta(rev);
    if (!recorded.some((r) => isDuplicateRevision(r, item))) recorded.push(item);
  }

  if (recorded.length > 0 || (trajectoryTracks || []).length > 0 || (guidanceFulfilment?.revisions || []).length > 0) {
    const raises = recorded.filter((r) => r.direction === 'RAISED').length;
    const cuts = recorded.filter((r) => r.direction === 'CUT').length;
    return { raises, cuts, mixed: raises > 0 && cuts > 0 };
  }

  const fallbackRaises = Number(delivery?.raises || 0);
  const fallbackCuts = Number(delivery?.cuts || 0);
  return { raises: fallbackRaises, cuts: fallbackCuts, mixed: fallbackRaises > 0 && fallbackCuts > 0 };
}

function summarizeGuidance(guidanceFulfilment) {
  const items = guidanceFulfilment?.items || [];
  if (items.length) {
    return items.slice(0, 2).map((i) => `${i.kind.replace(/_/g, ' ')} ${i.guidedText || ''} (${i.status})`.trim()).join('; ');
  }
  const guides = guidanceFulfilment?.growthGuides || [];
  if (guides.length) {
    const g = guides[0];
    return `${g.fy || ''} ${String(g.subject || '').toLowerCase()} ${g.lo}${g.hi !== g.lo ? `–${g.hi}` : ''}%`.trim();
  }
  return null;
}

function collectProofAndCautions({ cadenceInfo, chronological, flow, guidanceFulfilment, revisionSummary, delivery, market, expectations, thesisStatus }) {
  const proofPoints = [];
  const cautions = [];
  const { cadence, revs, pats, latestRev, latestPat, patUnavailable, interveningQuarterMissing, patBasisChanged } = cadenceInfo;
  const latestQ = chronological.at(-1) || null;

  if (revs.length >= 2) {
    proofPoints.push(`Rev YoY: ${revs.map(fmtPct).join(' → ')}`);
  } else if (latestRev !== null) {
    proofPoints.push(`Latest Q Rev YoY: ${fmtPct(latestRev)}`);
  }

  if (patUnavailable) {
    cautions.push('Latest Q PAT YoY unavailable — profit verdict withheld');
  } else if (pats.length >= 2 && latestPat !== null && latestPat >= 15 && !patBasisChanged) {
    proofPoints.push(`PAT YoY (${cadenceInfo.latestPatBasis || 'consolidated'}): ${pats.map(fmtPct).join(' → ')}`);
  } else if (latestPat !== null && latestPat < 0) {
    cautions.push(`Latest Q PAT contracted (${fmtPct(latestPat)} YoY)`);
  }

  if (patBasisChanged) cautions.push('PAT attribution basis changed between quarters (OWNERS vs GROUP)');
  if (interveningQuarterMissing) cautions.push('Missing intervening quarter in consolidated series');

  const marginBps = finite(latestQ?.ebitdaMarginBpsDelta);
  if (marginBps !== null && marginBps <= -100) {
    cautions.push(`EBITDA margin ${marginBps > 0 ? '+' : ''}${Math.round(marginBps)} bps YoY`);
  }

  if (guidanceFulfilment?.verdict === 'FULFILLING' || guidanceFulfilment?.verdict === 'FULFILLING_AND_PROMISING') {
    const items = guidanceFulfilment.items || [];
    if (items.length) proofPoints.push(`In-year pacing: ${items[0].kind.replace(/_/g, ' ')} ${items[0].status}`);
  } else if (guidanceFulfilment?.verdict === 'AT_RISK') {
    cautions.push(`In-year guidance behind (${guidanceFulfilment.items?.[0]?.kind || 'target'})`);
  }

  if (revisionSummary.raises > 0 && revisionSummary.cuts === 0) proofPoints.push(`Guidance raised (${revisionSummary.raises}x)`);
  if (revisionSummary.cuts > 0) cautions.push(`${revisionSummary.cuts} guidance cut(s) recorded`);

  if (delivery?.judged >= 2 && delivery.met === delivery.judged && !(delivery.missed > 0)) {
    proofPoints.push(`${delivery.met}/${delivery.judged} original guides met`);
  } else if (delivery?.missed > 0 && delivery.met === 0) {
    cautions.push(`${delivery.missed}/${delivery.judged} original guide missed`);
  }

  if (flow) {
    if (flow.stale) {
      cautions.push(`Shareholding data stale (${flow.spanLabel}) — historical context only`);
    } else {
      if (flow.promoter1q !== null && flow.promoter1q <= -1.0) cautions.push(`Promoters ${fmtPp(flow.promoter1q)} (${flow.latestQuarterLabel})`);
      if (flow.fiiSpan !== null && flow.fiiSpan <= -2.0) cautions.push(`FII sustained exit ${fmtPp(flow.fiiSpan)} (${flow.spanLabel})`);
      else if (flow.instSpan !== null && flow.instSpan <= -1.5) cautions.push(`FII+DII ${fmtPp(flow.instSpan)} (${flow.spanLabel})`);
      if (flow.instSpan !== null && flow.instSpan >= 0.5) proofPoints.push(`FII+DII ${fmtPp(flow.instSpan)} (${flow.spanLabel})`);
      if (flow.fiiTurningUp && flow.fii1q !== null) proofPoints.push(`FII added ${fmtPp(flow.fii1q)} in ${flow.latestQuarterLabel}`);
    }
    if (flow.skippedQuarter) cautions.push('Skipped quarter in shareholding history');
  }

  const m6 = finite(market?.m6ReturnPct);
  const m1 = finite(market?.m1ReturnPct);
  if (m6 !== null) {
    const excess = finite(market?.m6ExcessReturnPp);
    const line = `6M ${fmtPct(m6)}${m1 !== null ? ` (1M ${fmtPct(m1)})` : ''}${excess !== null ? ` · vs Nifty ${fmtPp(excess)}` : ''}`;
    if (m6 >= 15) proofPoints.push(line);
    else if (m6 <= -10) cautions.push(line);
  }

  if (expectations.hasValuationInputs) {
    if (!expectations.valuationFresh) {
      const ageLabel = expectations.valuationAgeDays != null
        ? (expectations.valuationAgeDays < 0 ? 'future timestamp' : `${expectations.valuationAgeDays}d old`)
        : 'unknown age';
      cautions.push(`Valuation snapshot stale (${ageLabel}) — multiple & implied growth withheld`);
    } else if (expectations.impliedGrowthPct !== null) {
      proofPoints.push(`Expectations: market implies ${expectations.impliedGrowthPct.toFixed(1)}% CAGR (${expectations.peRatio.toFixed(1)}x P/E, ${expectations.rocePct.toFixed(1)}% ROCE)`);
    } else if (expectations.impliedGrowthStatus === IMPLIED_GROWTH_STATUS.UNREACHABLE) {
      cautions.push(`Price (${expectations.peRatio?.toFixed(1)}x P/E, ${expectations.rocePct?.toFixed(1)}% ROCE) exceeds reverse-DCF reachable range`);
    }
  }

  if (thesisStatus === 'THESIS_DEVIATION') cautions.push('Saved thesis status: THESIS_DEVIATION');
  else if (cadence === 'DECELERATING') cautions.push('Top-line YoY decelerating');

  return { proofPoints, cautions };
}

function decideRegime({ cadenceInfo, flow, guidanceFulfilment, thesisStatus }) {
  const { cadence, latestRev, latestPat } = cadenceInfo;
  const activeFlow = flow && !flow.stale ? flow : null;
  const netInstExit = activeFlow && activeFlow.instSpan !== null && activeFlow.instSpan <= -2.0;
  const unabsorbedFiiExit = activeFlow && activeFlow.fiiSpan !== null && activeFlow.fiiSpan <= -2.0 && !activeFlow.fiiTurningUp &&
    (activeFlow.instSpan === null || activeFlow.instSpan <= -1.0);
  const severeInstExit = Boolean(netInstExit || unabsorbedFiiExit);
  const promoterTrim = Boolean(activeFlow && activeFlow.promoter1q !== null && activeFlow.promoter1q <= -1.0);

  if (thesisStatus === 'THESIS_DEVIATION' || guidanceFulfilment?.verdict === 'AT_RISK' || cadence === 'PROFIT_LAGGING') {
    return 'LAGGING_OR_DEVIATING';
  }
  const strongGrowth = latestRev !== null && (
    ['ACCELERATING', 'COMPOUNDING'].includes(cadence) ||
    (cadence === 'INFLECTING_UP' && latestRev >= 20 && latestPat !== null && latestPat >= 15)
  );
  // Missing PAT can NEVER satisfy healthyProfit.
  const healthyProfit = latestPat !== null && latestPat >= 15;
  const fulfills = ['FULFILLING', 'FULFILLING_AND_PROMISING'].includes(guidanceFulfilment?.verdict);

  if (severeInstExit) {
    return strongGrowth && healthyProfit ? 'MIXED_OR_DIGESTING' : 'LAGGING_OR_DEVIATING';
  }
  if (cadence === 'DECELERATING' || promoterTrim) {
    return 'MIXED_OR_DIGESTING';
  }
  if (guidanceFulfilment?.verdict === 'PARTLY_FULFILLING') {
    if (strongGrowth && latestPat !== null && latestPat >= 25 && guidanceFulfilment?.outlook === 'RAISED') {
      return 'INFLECTING_WATCH';
    }
    return 'MIXED_OR_DIGESTING';
  }
  if (strongGrowth && healthyProfit && guidanceFulfilment?.verdict !== 'AT_RISK') {
    return 'COMPOUNDING_STRONG';
  }
  if (cadence === 'INFLECTING_UP' || cadence === 'ACCELERATING' || fulfills || (latestRev !== null && latestRev >= 20)) {
    return 'INFLECTING_WATCH';
  }
  return 'MIXED_OR_DIGESTING';
}

export function evaluateBusinessMomentum({
  resultHistory = [], ownership = null, guidanceFulfilment = null, trajectoryTracks = null,
  delivery = null, market = null, valuation = null, thesisStatus = null, asOf = new Date().toISOString()
} = {}) {
  const chronological = normalizeQuarterHistory(resultHistory);
  const cadenceInfo = classifyQuarters(chronological);
  const flow = summarizeOwnershipFlow(ownership);
  const revisionSummary = summarizeRevisions({ guidanceFulfilment, trajectoryTracks, delivery });

  const refNow = Number.isFinite(Date.parse(String(asOf || ''))) ? new Date(asOf) : new Date();
  const peRatio = finite(valuation?.peRatio);
  const rocePct = finite(valuation?.rocePct);
  const hasValuationInputs = peRatio !== null || rocePct !== null || finite(valuation?.sharePrice) !== null;
  const freshness = valuation?.asOf ? assessSnapshotFreshness(valuation.asOf, { now: refNow }) : { fresh: false, ageDays: null };
  const valuationFresh = Boolean(hasValuationInputs && freshness.fresh);

  let impliedGrowthPct = null;
  let impliedGrowthStatus = hasValuationInputs ? (valuationFresh ? 'MISSING_INPUTS' : 'STALE') : 'UNAVAILABLE';
  if (valuationFresh && peRatio > 0 && rocePct > 0) {
    const solved = solveImpliedGrowth(peRatio, { effectiveIroic: rocePct });
    impliedGrowthPct = solved.growthPct;
    impliedGrowthStatus = solved.status;
  }

  const expectations = {
    deliveredRevYoYPct: cadenceInfo.latestRev,
    deliveredPatYoYPct: cadenceInfo.latestPat,
    patBasis: cadenceInfo.latestPatBasis,
    guidedGrowthSummary: summarizeGuidance(guidanceFulfilment),
    peRatio: valuationFresh ? peRatio : null,
    rocePct: valuationFresh ? rocePct : null,
    impliedGrowthPct,
    impliedGrowthStatus,
    valuationFresh,
    valuationAsOf: valuation?.asOf || null,
    valuationAgeDays: freshness.ageDays,
    hasValuationInputs
  };

  const { proofPoints, cautions } = collectProofAndCautions({
    cadenceInfo, chronological, flow, guidanceFulfilment, revisionSummary, delivery, market, expectations, thesisStatus
  });
  const regime = decideRegime({ cadenceInfo, flow, guidanceFulfilment, thesisStatus });
  return {
    regime,
    quartersCadence: cadenceInfo.cadence,
    quarterSeries: chronological.map((q) => ({
      periodEnd: q.periodEnd,
      revenueYoYPct: finite(q.revenueYoYPct),
      patYoYPct: finite(q.patYoYPct),
      patBasis: q.patBasis || null,
      ebitdaMarginPct: finite(q.ebitdaMarginPct),
      sourceStatus: q.sourceStatus || null
    })),
    ownershipFlow: flow,
    revisionSummary,
    expectations,
    proofPoints,
    cautions
  };
}
