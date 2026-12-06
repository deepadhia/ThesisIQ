/**
 * Operating milestone progression chains & display-only "opportunity in weakness" watchlist.
 * Tracks real-world execution stages (PROPOSED_MOU -> APPROVAL -> CONSTRUCTION -> COMMISSIONING -> ORDER -> REVENUE)
 * without double-counting repeated filings of the same development, and keeps multi-horizon & distinct metric measures separate.
 * Display-only: never alters rankings or live Telegram alerts without passing a full-quarter replay gate.
 */
import { isOperatingGuidanceMetric } from './operating-insights.service.js';

export const MILESTONE_STAGES = ['PROPOSED_MOU', 'APPROVAL', 'CONSTRUCTION', 'COMMISSIONING', 'ORDER', 'REVENUE'];

const STAGE_NEXT_PROOF = {
  PROPOSED_MOU: 'Board capex approval, land/environmental clearances, or EPC start',
  APPROVAL: 'Construction kickoff, equipment orders, and capex deployment',
  CONSTRUCTION: 'Mechanical completion, trial run, and commercial commissioning',
  COMMISSIONING: 'Utilization ramp and revenue execution reflected in consolidated P&L',
  ORDER: 'Order execution converting into YoY revenue without margin erosion',
  REVENUE: 'Sustained quarterly revenue & volume delivery with stable/expanding margins'
};

const BOILERPLATE_WORDS = new Set([
  'the', 'a', 'an', 'of', 'for', 'to', 'in', 'on', 'at', 'by', 'from', 'with', 'and', 'or', 'is', 'was', 'has', 'have',
  'its', 'their', 'our', 'new', 'company', 'limited', 'ltd', 'repeat', 'disclosure', 'update', 'intimation', 'won',
  'bagged', 'received', 'awarded', 'signed', 'proposed', 'approved', 'commenced', 'commissioned', 'completed', 'plan',
  'planned', 'full', 'regular', 'commercial', 'operations', 'production', 'supply', 'facility', 'plant', 'mou',
  'order', 'contract', 'work', 'capacity', 'project', 'capex', 'expansion', 'trial', 'run', 'q1', 'q2', 'q3', 'q4',
  'signing', 'invest', 'investment', 'strengthen', 'capabilities', 'another', 'worth', 'delivery'
]);

const WORD_NUM = { ONE: 1, TWO: 2, THREE: 3, FOUR: 4, FIVE: 5, SIX: 6, SEVEN: 7, EIGHT: 8, TEN: 10 };
const finite = (v) => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
const daysBetween = (a, b) => {
  const ta = Date.parse(String(a || ''));
  const tb = Date.parse(String(b || ''));
  return Number.isFinite(ta) && Number.isFinite(tb) ? Math.round(Math.abs(tb - ta) / 86400000) : null;
};

const FUTURE_PLANNED_RE = /\b(?:expected\s+(?:by|to|in|over|with|for|from|after|once)|over\s+the\s+next\s+~?\d|proposed|to\s+be\s+commissioned|scheduled\s+for\s+commissioning|will\s+commence)\b/i;
const ACTUAL_COMMISSIONED_RE = /\b(?:commenced|already\s+commissioned|completed\s+commissioning|operationalized|commercial\s+production\s+started)\b/i;

function classifyMilestoneStage(text, explicitStage = null) {
  const s = String(text || '');
  if (!s.trim()) return null;
  if (explicitStage === 'IN_EXECUTION') {
    if (/\b(?:regular commercial supply|commercial supply|revenue|ramped up)\b/i.test(s)) return 'REVENUE';
    return 'COMMISSIONING';
  }
  const isFuturePlanned = FUTURE_PLANNED_RE.test(s) && !ACTUAL_COMMISSIONED_RE.test(s);
  if (!isFuturePlanned && /\b(?:revenue booked|contributing to revenue|ramped up|commercial supply|sales growth|volumes? grew|capacity utili[sz]ation|dispatched|sales increasing|contributing\s+\d+%)\b/i.test(s)) return 'REVENUE';
  if (!isFuturePlanned && /\b(?:commissioned|commissioning|commercial production commenced|commercial production|commercial operations|inaugurated|trial run completed)\b/i.test(s)) return 'COMMISSIONING';
  if (/\b(?:order win|won\b|bagged|awarded|letter of award|\bloa\b|order book|order position|purchase order|supply order|(?:received|secured|won|bagged|awarded)\b[^.]{0,30}\border\b|orders?\b[^.]{0,30}\b(?:inr|rs\.?|₹|\d+\s*(?:cr|crore))|(?:ntpc|pse|export|domestic)?\s*order\s*:)\b/i.test(s) && !/\bmou\b/i.test(s)) return 'ORDER';
  if (/\b(?:under construction|civil work|machinery ordered|capex underway|construction progressing|erection)\b/i.test(s)) return 'CONSTRUCTION';
  if (/\b(?:peso|fda|bis|ce|regulatory|statutory|board|nclt|sebi|environmental)\s+approval\b|\bapproved\b[^.]{0,40}\b(?:capex|plant|cylinder|expansion|project|facility)\b/i.test(s)) return 'APPROVAL';
  if (/\b(?:mou|memorandum of understanding|letter of intent|proposed capex|proposed[^.]{0,30}\b(?:facility|plant|expansion|unit|area)|(?:plans to set up|exploring|evaluating)[^.]{0,40}\b(?:capex|plant|facility|expansion|greenfield|joint venture|\bjv\b|manufacturing|acquisition)|incorporating[^.]{0,30}subsidiary)\b/i.test(s)) return 'PROPOSED_MOU';
  return null;
}

function normalizeUnitToken(u) {
  const s = String(u || '').toLowerCase();
  if (/^(?:cr|crore|crores)$/.test(s)) return 'cr';
  if (/^(?:mn|million)$/.test(s)) return 'mn';
  if (/^(?:mtpa|tpa)$/.test(s)) return 'tpa';
  return s;
}

function fingerprintTokens(text) {
  const s = String(text || '').toLowerCase().replace(/(\d),(?=\d)/g, '$1');
  const phases = new Set();
  for (const m of s.matchAll(/\b(phase|unit|line|stage)\s*[-#:]?\s*([0-9]+|[ivx]+)\b/gi)) {
    phases.add(`${m[1]}:${m[2]}`);
  }
  const amounts = new Set();
  for (const m of s.matchAll(/(?:(?:rs\.?|inr|₹)\s*)?(\d+(?:\.\d+)?)\s*(cr|crores?|mn|million|mw|gw|mtpa|mt|tpa|units?)\b/gi)) {
    const unit = normalizeUnitToken(m[2]);
    const prefix = ['cr', 'mn'].includes(unit) ? 'inr' : unit;
    amounts.add(`${prefix}:${Number(m[1])}:${unit}`);
  }
  const cleanWords = s
    .replace(/[^a-z0-9.₹]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !BOILERPLATE_WORDS.has(w) && !/^\d+$/.test(w));
  return { words: new Set(cleanWords), amounts, phases };
}

function sameSet(a, b) {
  return a.size === b.size && [...a].every((v) => b.has(v));
}

function isSameDevelopment(a, b) {
  if (a.stage !== b.stage) return false;
  const dt = a.date && b.date ? Math.abs(Date.parse(a.date) - Date.parse(b.date)) : 0;
  if (Number.isFinite(dt) && dt > 180 * 86400000) return false;

  const fa = a.fp;
  const fb = b.fp;
  // Never merge distinct Phase 1 vs Phase 2 / Unit 1 vs Unit 2
  if (fa.phases.size && fb.phases.size && !sameSet(fa.phases, fb.phases)) return false;

  const sharedAmt = fa.amounts.size && fb.amounts.size && [...fa.amounts].some((x) => fb.amounts.has(x));
  if (fa.amounts.size && fb.amounts.size && !sharedAmt) return false;

  let intersect = 0;
  for (const w of fa.words) if (fb.words.has(w)) intersect++;
  const unionSize = new Set([...fa.words, ...fb.words]).size;
  const minSize = Math.min(fa.words.size, fb.words.size);
  if (!unionSize) return a.normText === b.normText;

  // Same quantified amount + shared anchors (location/subject) collapses paraphrases like Gujarat MoU
  if (sharedAmt && intersect >= 2) return true;
  const jaccard = intersect / unionSize;
  const overlap = minSize > 0 ? intersect / minSize : 0;
  return jaccard >= 0.45 || (overlap >= 0.6 && intersect >= 3) || a.normText === b.normText;
}

function measureKindOf(metric, unit, text) {
  const m = String(metric || '').toUpperCase().replace(/_/g, ' ');
  const u = String(unit || '').toUpperCase().replace(/_/g, ' ');
  const t = String(text || '');
  const mu = `${m} ${u}`;
  if (/\b(?:MARGIN|BPS|EBITDA MARGIN|PAT MARGIN|GROSS MARGIN)\b/i.test(mu)) return 'MARGIN';
  if (/\b(?:ROCE|ROE|ROIC)\b/i.test(mu)) return 'ROCE';
  if (/\b(?:PAT|NET PROFIT|PROFIT AFTER TAX|EPS)\b/i.test(mu)) return 'PAT';
  if (/\bEBITDA\b/i.test(mu)) return 'EBITDA';
  if (/\bCAPEX\b/i.test(mu)) return 'CAPEX';
  const hasMoneyUnit = /\b(?:INR CR|INR CRORE|INR MILLION|INR|RUPEES)\b/.test(u);
  if (!hasMoneyUnit && (/\b(?:VOLUME\w*|COUNT|TONNES?|TONS?|MTPA|MT|KILOLITRES?|KL|UNITS?|CYLINDERS?|MW|GW)\b/i.test(u) ||
      /\b(?:VOLUME\w*|CAPACITY|CYLINDERS?|TONNES?|TONS?)\b/i.test(m))) {
    return 'VOLUME';
  }
  if (/\bGROWTH\b/i.test(m) || (u === 'PERCENT' && /\b(?:REVENUE|SALES|TOPLINE|TURNOVER)\b/i.test(m))) return 'REVENUE_GROWTH';
  if (/\b(?:EBITDA MARGIN|PAT MARGIN|GROSS MARGIN|OPERATING MARGIN|MARGIN\b|BPS)\b/i.test(t) && !/\b(?:REVENUE|SALES)\b/i.test(m)) return 'MARGIN';
  const nonRevMetric = !/\b(?:REVENUE|SALES|TOPLINE|TURNOVER)\b/i.test(m);
  if (nonRevMetric && /\b(?:ROCE|ROE|ROIC|RETURN ON (?:CAPITAL|EQUITY))\b/i.test(t)) return 'ROCE';
  if (nonRevMetric && /\b(?:CAPEX|CAPITAL EXPENDITURE)\b/i.test(t)) return 'CAPEX';
  if (nonRevMetric && /\b(?:PAT|NET PROFIT|PROFIT AFTER TAX)\b/i.test(t)) return 'PAT';
  if (nonRevMetric && /\bEBITDA\b/i.test(t)) return 'EBITDA';
  if (nonRevMetric && !/\b(?:RS\.?|INR|₹|CRORE|CR)\b/i.test(t) && /\b(?:TONNES?|TONS?|MTPA|CYLINDERS?|VOLUMES?|KL|UNITS?)\b/i.test(t)) return 'VOLUME';
  return 'REVENUE';
}

const JUNK_HORIZON = /^(?:UNRESOLVED|UNKNOWN|NULL|N\/?A|NONE|THE YEAR|FUTURE|FY|ANNUAL|YEAR-ON-YEAR|FULL YEAR|GOING FORWARD|COMING YEARS|IMMEDIATE FUTURE|NEXT FEW MONTHS|OVER A PERIOD OF TIME|OPTIMUM CAPACITY UTILISATION|THROUGHOUT THE YEAR|END OF THE YEAR|END OF THIS YEAR)$/i;
const VALID_HORIZON_TOKEN_RE = /^(?:FY|CY|H[12]|Q[1-4]|9M|\d+\s*(?:Y|YR|YRS|YEARS?)\b|.*20\d{2})/i;

function extractHorizonToken(targetPeriod, text) {
  const rawPeriod = String(targetPeriod || '').trim();
  const relFromFy = /^([A-Z0-9]+)[_\s-]+YEARS?[_\s-]+FROM[_\s-]+FY\s*'?(\d{2,4})$/i.exec(rawPeriod);
  if (relFromFy) {
    const n = WORD_NUM[relFromFy[1].toUpperCase()] ?? Number(relFromFy[1]);
    const yrs = Number.isFinite(n) && n > 0 ? `${n}Y` : relFromFy[1];
    return `${yrs} from FY${relFromFy[2].slice(-2)}`;
  }

  const s = `${rawPeriod} ${text || ''}`;
  const span = /\bfy\s*'?(\d{2,4})\s*(?:[-–/]|to|through|till)\s*'?(?:fy)?\s*(\d{2,4})\b/i.exec(s)
    || /\b(20\d{2})\s*[-–/]\s*'?(\d{2,4})\b/i.exec(s);
  if (span) {
    const start = span[1].length === 2 ? Number(`20${span[1]}`) : Number(span[1]);
    const endFull = span[2].length === 2 ? Number(`20${span[2]}`) : Number(span[2]);
    if (endFull === start + 1) return `FY${String(endFull).slice(-2)}`;
    return `FY${String(start).slice(-2)}–${String(endFull).slice(-2)}`;
  }
  const qFy = /\b(q[1-4]|h[12]|9m)\s*fy\s*'?(\d{2,4})\b/i.exec(s);
  if (qFy) return `${qFy[1].toUpperCase()} FY${qFy[2].slice(-2)}`;
  const fy = /\bfy\s*'?(\d{2,4})\b/i.exec(s);
  if (fy) return `FY${fy[1].slice(-2)}`;
  const marchOrFyText = /(?:financial\s+year|fiscal\s+year)[^.\d]{0,20}(20[23]\d)\b|\bmarch\s+(20[23]\d)\b/i.exec(s);
  if (marchOrFyText) {
    const yr = marchOrFyText[1] || marchOrFyText[2];
    return `FY${yr.slice(-2)}`;
  }
  const cy = /\b(?:cy)?\s*(20[23]\d)\b/i.exec(s);
  if (cy) return `CY${cy[1].slice(-2)}`;
  const nYrs = /\b(\d+(?:-\d+)?)\s*years?\b/i.exec(s);
  if (nYrs) return `${nYrs[1]}Y`;
  if (rawPeriod && !JUNK_HORIZON.test(rawPeriod) && VALID_HORIZON_TOKEN_RE.test(rawPeriod)) {
    return rawPeriod.toUpperCase().replace(/_/g, ' ');
  }
  return null;
}

/** Chain verified milestones without double-counting repeated filings, and separate horizons & units. */
export function evaluateOperatingMilestones({
  commercialDevelopments = [],
  initiatives = [],
  operatingHighlights = [],
  guidanceFulfilment = null,
  operatingOutlook = [],
  targets = [],
  result = null
} = {}) {
  const rawEvents = [];

  for (const d of (commercialDevelopments || [])) {
    const text = d?.quote || d?.text;
    const stage = classifyMilestoneStage(text, d?.stage);
    if (stage) rawEvents.push({ stage, text: String(text).trim(), date: d.filingDate || null, url: d.url || null, sourceRank: 3 });
  }
  for (const h of (operatingHighlights || [])) {
    const text = h?.text || h?.quote;
    const stage = classifyMilestoneStage(text) || (/ramped up|commercial supply|dispatched|produced/i.test(String(text || '')) ? 'REVENUE' : null);
    if (stage) rawEvents.push({ stage, text: String(text).trim(), date: h.filingDate || null, url: h.url || null, sourceRank: 2 });
  }
  for (const init of (initiatives || [])) {
    const text = init?.text || init?.quote;
    const stage = classifyMilestoneStage(text);
    if (stage) rawEvents.push({ stage, text: String(text).trim(), date: init.filingDate || null, url: init.url || null, sourceRank: 1 });
  }

  rawEvents.sort((a, b) => Date.parse(a.date || 0) - Date.parse(b.date || 0) || b.sourceRank - a.sourceRank);

  const milestones = [];
  for (const ev of rawEvents) {
    const candidate = {
      ...ev,
      normText: ev.text.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim(),
      fp: fingerprintTokens(ev.text)
    };
    const match = milestones.find((m) => isSameDevelopment(m, candidate));
    if (match) {
      match.corroborations += 1;
      if (candidate.date && (!match.latestDate || Date.parse(candidate.date) > Date.parse(match.latestDate))) {
        match.latestDate = candidate.date;
      }
      if (candidate.sourceRank >= match.sourceRank && candidate.url) {
        match.url = candidate.url;
        match.text = candidate.text;
        match.sourceRank = candidate.sourceRank;
      }
    } else {
      milestones.push({
        stage: candidate.stage,
        text: candidate.text,
        date: candidate.date,
        latestDate: candidate.date,
        url: candidate.url,
        sourceRank: candidate.sourceRank,
        corroborations: 1,
        normText: candidate.normText,
        fp: candidate.fp
      });
    }
  }

  milestones.sort((a, b) => Date.parse(b.latestDate || b.date || 0) - Date.parse(a.latestDate || a.date || 0)
    || MILESTONE_STAGES.indexOf(b.stage) - MILESTONE_STAGES.indexOf(a.stage));

  const cleanedMilestones = milestones.map((m) => ({
    stage: m.stage,
    summary: m.text.length > 160 ? `${m.text.slice(0, 157).trim()}…` : m.text,
    date: m.latestDate || m.date || null,
    sourceUrl: m.url || null,
    corroborations: m.corroborations
  }));

  const stagesObserved = [...new Set(cleanedMilestones.map((m) => m.stage))]
    .sort((a, b) => MILESTONE_STAGES.indexOf(a) - MILESTONE_STAGES.indexOf(b));
  const latestChanged = cleanedMilestones[0] || null;

  const horizonMap = new Map();
  for (const item of (operatingOutlook || [])) {
    if (!item?.quote && !item?.text) continue;
    if (item.metric && !isOperatingGuidanceMetric(item.metric, item.accountingScope, item.businessScope) && !/REVENUE|EBITDA|PAT|ROCE/i.test(item.metric)) continue;
    const text = String(item.quote || item.text).trim();
    const horizon = extractHorizonToken(item.targetPeriod, text);
    if (!horizon) continue;
    const measure = measureKindOf(item.metric, item.unit, text);
    const key = `${horizon}|${measure}`;
    if (!horizonMap.has(key)) {
      horizonMap.set(key, { horizon, measure, text: text.length > 120 ? `${text.slice(0, 117).trim()}…` : text, sourceUrl: item.url || null });
    }
  }
  for (const item of (guidanceFulfilment?.items || [])) {
    const horizon = item.fy || 'CURRENT_FY';
    const measure = measureKindOf(item.kind, item.kind === 'REVENUE_GROWTH' ? 'PERCENT' : '', item.guidedText || item.line);
    const key = `${horizon}|${measure}`;
    if (!horizonMap.has(key)) {
      horizonMap.set(key, {
        horizon,
        measure,
        text: `${item.kind.replace(/_/g, ' ').toLowerCase()} ${item.guidedText || ''} (${item.status})`.trim(),
        sourceUrl: item.source?.url || null
      });
    }
  }
  for (const t of (targets || [])) {
    const text = String(t?.text || t?.quote || '').trim();
    if (!text) continue;
    const horizon = extractHorizonToken(null, text);
    if (!horizon) continue;
    const measure = measureKindOf('', '', text);
    const key = `${horizon}|${measure}`;
    if (!horizonMap.has(key)) {
      horizonMap.set(key, { horizon, measure, text: text.length > 120 ? `${text.slice(0, 117).trim()}…` : text, sourceUrl: t.url || null });
    }
  }

  const multiHorizonTargets = [...horizonMap.values()].sort((a, b) => {
    const isFy = (h) => (/^FY\d{2}/.test(h) ? 0 : /^\d+Y/i.test(h) ? 1 : /^CY\d{2}/.test(h) ? 2 : 3);
    return isFy(a.horizon) - isFy(b.horizon) || a.horizon.localeCompare(b.horizon);
  });
  const pickedForSummary = [];
  const seenHorizons = new Set();
  for (const t of multiHorizonTargets) {
    if (!seenHorizons.has(t.horizon) && pickedForSummary.length < 3) {
      seenHorizons.add(t.horizon);
      pickedForSummary.push(t);
    }
  }
  for (const t of multiHorizonTargets) {
    if (pickedForSummary.length >= 3) break;
    if (!pickedForSummary.includes(t)) pickedForSummary.push(t);
  }
  const nextExpected = pickedForSummary.length
    ? pickedForSummary.map((t) => `${t.horizon} (${t.measure.toLowerCase()}): ${t.text}`).join(' | ')
    : null;

  let provesNext = latestChanged ? STAGE_NEXT_PROOF[latestChanged.stage] : null;
  if (!provesNext && guidanceFulfilment?.items?.length) {
    const lead = guidanceFulfilment.items[0];
    provesNext = `Full-year delivery against ${lead.fy || 'guided'} ${lead.kind.replace(/_/g, ' ').toLowerCase()} (${lead.guidedText || lead.status})`;
  } else if (!provesNext && result && finite(result.revenueYoYPct) !== null) {
    provesNext = 'Source-linked order, capacity commissioning, or steady multi-quarter PAT conversion';
  }

  return {
    latestChanged,
    nextExpected,
    provesNext,
    stagesObserved,
    milestones: cleanedMilestones.slice(0, 6),
    multiHorizonTargets: multiHorizonTargets.slice(0, 12)
  };
}

/**
 * Display-only "opportunity in weakness" watchlist check. Never alters rankings or alerts.
 * Requires price weakness, 2 contiguous comparable quarters of positive non-null PAT, valid stable holdings,
 * source-backed operating improvement, and ZERO material deterioration signals.
 */
export function evaluateWeaknessWatchlist({
  momentum = null,
  milestones = null,
  market = null,
  thesisStatus = null,
  guidanceFulfilment = null,
  result = null
} = {}) {
  const disqualifiers = [];

  const m6 = finite(market?.m6ReturnPct);
  const m6Excess = finite(market?.m6ExcessReturnPp);
  const priceWeak = (m6 !== null && m6 <= 0) || (m6Excess !== null && m6Excess <= -10);
  if (m6 === null && m6Excess === null) disqualifiers.push('PRICE_HISTORY_UNAVAILABLE');
  else if (!priceWeak) disqualifiers.push('NOT_IN_WEAKNESS');

  // Strict 2 contiguous comparable quarters of non-null positive PAT & positive latest revenue
  const series = (momentum?.quarterSeries || []).slice(-2);
  const gapDays = series.length === 2 ? daysBetween(series[0].periodEnd, series[1].periodEnd) : null;
  const contiguousPair = gapDays !== null && gapDays <= 105;
  const samePatBasis = series.length === 2 && (!series[0].patBasis || !series[1].patBasis || series[0].patBasis === series[1].patBasis);
  const patPts = series.map((q) => finite(q.patYoYPct)).filter((v) => v !== null);

  const latestRev = result && Object.prototype.hasOwnProperty.call(result, 'revenueYoYPct')
    ? finite(result.revenueYoYPct)
    : finite(momentum?.expectations?.deliveredRevYoYPct);
  const latestPat = result && Object.prototype.hasOwnProperty.call(result, 'patYoYPct')
    ? finite(result.patYoYPct)
    : finite(momentum?.expectations?.deliveredPatYoYPct);

  if (series.length < 2 || patPts.length < 2 || !contiguousPair || !samePatBasis) {
    disqualifiers.push('INSUFFICIENT_PROFIT_HISTORY');
  } else if (!patPts.every((v) => v > 0) || latestPat === null || latestPat <= 0 || latestRev === null || latestRev <= 0) {
    disqualifiers.push('EARNINGS_NOT_GROWING');
  }

  const flow = momentum?.ownershipFlow;
  if (!flow || flow.stale || flow.skippedQuarter || flow.instSpan === null) {
    disqualifiers.push('OWNERSHIP_UNAVAILABLE_OR_STALE');
  } else {
    if (flow.promoter1q !== null && flow.promoter1q <= -1.0) disqualifiers.push('PROMOTER_SELLING');
    if (flow.instSpan !== null && flow.instSpan <= -1.5) disqualifiers.push('INSTITUTIONAL_EXIT');
    if (flow.fiiSpan !== null && flow.fiiSpan <= -2.0 && !flow.fiiTurningUp) disqualifiers.push('FII_EXIT_UNABSORBED');
  }

  const marginBps = finite(result?.ebitdaMarginBpsDelta);
  if (marginBps !== null && marginBps <= -150) disqualifiers.push('MARGIN_COMPRESSION');
  if (thesisStatus === 'THESIS_DEVIATION') disqualifiers.push('THESIS_DEVIATION');
  if (guidanceFulfilment?.verdict === 'AT_RISK' || (momentum?.revisionSummary?.cuts || 0) > 0) {
    disqualifiers.push('GUIDANCE_AT_RISK_OR_CUT');
  }
  if (momentum?.quartersCadence === 'PROFIT_LAGGING') disqualifiers.push('PROFIT_LAGGING');
  if (momentum?.quartersCadence === 'DECELERATING') disqualifiers.push('REVENUE_DECELERATING');

  const hasMilestoneEvidence = (milestones?.stagesObserved || []).some((s) => ['COMMISSIONING', 'ORDER', 'REVENUE'].includes(s));
  const hasPacingEvidence = ['FULFILLING', 'FULFILLING_AND_PROMISING'].includes(guidanceFulfilment?.verdict);
  const hasStrongOperatingGrowth = latestRev !== null && latestRev >= 15 && (marginBps === null || marginBps >= -50);
  if (!hasMilestoneEvidence && !hasPacingEvidence && !hasStrongOperatingGrowth) {
    disqualifiers.push('NO_OPERATING_IMPROVEMENT');
  }

  const eligible = disqualifiers.length === 0;
  const ctxParts = [];
  if (m6 !== null) ctxParts.push(`6M ${m6 >= 0 ? '+' : ''}${m6.toFixed(1)}%`);
  if (m6Excess !== null) ctxParts.push(`vs Nifty ${m6Excess >= 0 ? '+' : ''}${m6Excess.toFixed(1)}pp`);
  if (flow && !flow.stale && flow.instSpan !== null) ctxParts.push(`FII+DII ${flow.instSpan >= 0 ? '+' : ''}${flow.instSpan.toFixed(2)}pp`);
  if (hasMilestoneEvidence && milestones.latestChanged) ctxParts.push(`milestone: ${milestones.latestChanged.stage.toLowerCase()}`);

  return {
    eligible,
    label: eligible ? 'Weakness watch (fundamentals intact)' : null,
    context: eligible ? ctxParts.join(' · ') : null,
    disqualifiers
  };
}
