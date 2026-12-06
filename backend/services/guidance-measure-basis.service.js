/**
 * Which measure a rupee revenue target is stated on: revenue from operations or total income (revenue + other income).
 * Guidance is judged like-for-like, on the measure management named. Two deterministic signals, both from the issuer's words:
 *   1. the quote (or the extracted metric) names it: "total income" / "income" versus "revenue", "sales", "topline", "turnover";
 *   2. the year-to-date figure management cites in the same answer, just before the target ("so far, we have achieved around
 *      INR 971 crores and our target ... INR 1,350 crores"): the trajectory compares it with the filed year-to-date revenue and
 *      total income and takes the measure it matches.
 * Pure; no ticker-specific logic.
 */

const REVENUE_WORDS = /\b(?:revenues?|sales|top[\s-]?line|turnover)\b/i;
const INCOME_WORDS = /\b(?:total\s+income|income)\b/i;
const RUPEE_REVENUE_METRIC = /revenue|sales|top[\s_-]?line|turnover|income/i;
const CRORE_UNIT = /\bCR\b|CRORE|INR_?CR/i;
// how far before the target a cited year-to-date figure still belongs to the same statement
const ANCHOR_WINDOW_CHARS = 450;
const METRIC_BEFORE_CHARS = 350;
const METRIC_AFTER_CHARS = 120;
const AMOUNT = String.raw`(?:INR|Rs\.?|₹)\s*([\d,]+(?:\.\d+)?)\s*(?:crores?|cr)\b`;
const ANCHORS = [
  new RegExp(String.raw`\b(?:achieved|done|delivered|reached|clocked|booked|recorded|posted|crossed)\b[^.?!]{0,40}?${AMOUNT}`, 'gi'),
  new RegExp(String.raw`\b(?:so\s+far|till\s+date|till\s+now|year[\s-]to[\s-]date|ytd)\b[^.?!]{0,40}?${AMOUNT}`, 'gi')
];
const GROWTH_MODIFIER = /\bgrow(?:th|ing|s)?\b|\bincrease\b|\bup by\b|\bhigher\b/i;
const RUPEE_UNIT_RE = /crore|\bcr\b|₹|\brs\.?|\binr/i;
const PAT_WORDS = /\b(?:pat|profits?(?:\s+after\s+tax)?|net\s+profit|profitability|bottom[\s-]?line)\b/i;

export const normaliseClaimUnit = unit => {
  const u = String(unit || '').toUpperCase();
  if (/PCT|PERCENT|%/.test(u)) return 'PCT';
  if (/BPS|BASIS[\s_]*POINTS?/.test(u)) return 'BPS';
  if (/\bCR\b|CRORE|INR_?CR/.test(u)) return 'INR_CR';
  return u;
};

/** Paceable metric kind for a claim, or null when the metric/unit is outside trajectory tracking. */
export function claimMetricKind(claim) {
  const metric = String(claim?.metric_key ?? claim?.metricKey ?? '').toUpperCase();
  const metricWords = metric.replace(/_/g, ' ').replace(/\s+/g, ' ').trim();
  const unit = normaliseClaimUnit(claim?.unit);
  if (/VOLUME|SEGMENT|ORDER|CAPEX|CAPACITY|CAGR|CONTRIBUTION|SHARE|CONTENT|DECLINE|DROP|DECREASE|REDUCTION|CUT|DELTA/.test(metric)) return null;
  if (/EBITDA.*MARGIN|OPERATING.*MARGIN/.test(metric) && !/GROWTH/.test(metric) && unit === 'PCT') return 'EBITDA_MARGIN';
  if (/\bPAT\b|PROFIT/.test(metricWords) && /GROWTH/.test(metric) && unit === 'PCT') return 'PAT_GROWTH';
  if ((/\b(?:PAT|NET\s*PROFIT|PROFIT\s*AFTER\s*TAX|PROFITABILITY)\b/.test(metricWords) || metricWords === 'PROFIT') &&
      unit === 'INR_CR' && !/GROWTH|MARGIN|TON|PER\s*SHARE|EPS/.test(metricWords)) {
    return 'PAT_ABS';
  }
  if (/EBITDA/.test(metric) && /GROWTH/.test(metric) && !/MARGIN/.test(metric) && unit === 'PCT') return 'EBITDA_GROWTH';
  if (/REVENUE|SALES|TOPLINE|TURNOVER|TOTAL[\s_]*INCOME/.test(metric)) {
    if (/GROWTH/.test(metric) && unit === 'PCT') return 'REVENUE_GROWTH';
    if (unit === 'INR_CR' && !/GROWTH/.test(metric)) return 'REVENUE_ABS';
  }
  return null;
}

export const QUOTE_MUST_SAY = {
  EBITDA_MARGIN: /\bmargins?\b/i,
  EBITDA_GROWTH: GROWTH_MODIFIER,
  PAT_GROWTH: GROWTH_MODIFIER,
  PAT_ABS: new RegExp(`^(?=[\\s\\S]*(?:${PAT_WORDS.source}))(?=[\\s\\S]*(?:${RUPEE_UNIT_RE.source}))`, 'i'),
  REVENUE_GROWTH: /^(?=[\s\S]*\b(?:revenues?|sales|top[\s-]?line|turnover)\b)(?=[\s\S]*\b(?:grow(?:th|ing|s)?|increase|up by|higher|cagr)\b)/i,
  REVENUE_ABS: RUPEE_UNIT_RE   // "INR1,300" has no word break between INR and the digit
};

const CONTEXT_MUST_SAY = {
  EBITDA_MARGIN: [/\bebitda\b|\boperating\s+(?:profit|margin)\b|\bopm\b/i, /\bmargins?\b/i],
  EBITDA_GROWTH: [/\bebitda\b|\boperating\s+profit\b/i, GROWTH_MODIFIER],
  PAT_GROWTH: [PAT_WORDS, GROWTH_MODIFIER],
  PAT_ABS: [PAT_WORDS, RUPEE_UNIT_RE],
  REVENUE_GROWTH: [REVENUE_WORDS, /\bgrow(?:th|ing|s)?\b|\bincrease\b|\bup by\b|\bhigher\b|\bcagr\b/i],
  REVENUE_ABS: [/\b(?:revenues?|sales|top[\s-]?line|turnover|total\s+income)\b/i, RUPEE_UNIT_RE]
};

const REL_DOWN = /\b(?:lower|reduce[ds]?|cut|trim(?:med)?|decline[ds]?|drop(?:s|ped)?|decrease[ds]?|comes?\s+down|down)\b[^.?!]{0,25}\b(?:by|up\s+to)\b|\brevis(?:ed|ing)\s+down(?:wards?)?\s+by\b/i;
const REL_UP = /\b(?:higher|raise[ds]?|increase[ds]?|expand(?:s|ed)?|improve[ds]?|up)\b[^.?!]{0,25}\b(?:by|up\s+to)\b|\brevis(?:ed|ing)\s+up(?:wards?)?\s+by\b/i;
const PRIOR_GUIDE_REF = /\b(?:compared\s+to|from|versus|vs\.?|against)\s+(?:our\s+|the\s+)?(?:earlier|previous|initial|prior|original)\s+(?:guidance|guide|estimate|target)/i;
const MARGIN_LEVEL_AT = /\b(?:margin|ebitda)\s+(?:of|at|around|between|to\s+be)\s+\d/i;

/**
 * Parse a claim expressed as a relative percentage or percentage-point adjustment to an earlier target (e.g. "revenue may
 * be lower by up to 5% and EBITDA margin lower by 2% compared to earlier guidance", or "margin comes down by 1.5% to 2.5%").
 * Returns null when the claim is a normal absolute level/growth target rather than a relative delta.
 */
export function parseRelativeRevision(claim) {
  const metric = String(claim?.metric_key ?? claim?.metricKey ?? '').toUpperCase().replace(/_/g, ' ').trim();
  const unit = normaliseClaimUnit(claim?.unit);
  if (!['PCT', 'BPS'].includes(unit)) return null;
  if (/VOLUME|SEGMENT|ORDER|CAPEX|CAPACITY|CAGR|CONTRIBUTION|SHARE|CONTENT|TAX|DEBT/.test(metric)) return null;
  let kind = null, scale = null, subjectTest = null;
  if (/EBITDA.*MARGIN|OPERATING.*MARGIN/.test(metric)) {
    kind = 'EBITDA_MARGIN'; scale = 'PP_DELTA'; subjectTest = /\b(?:margins?|ebitda)\b/i;
  } else if ((/\b(?:REVENUE|SALES|TOPLINE|TURNOVER)\b/.test(metric)) && !/GROWTH|MARGIN/.test(metric)) {
    kind = 'REVENUE_ABS'; scale = 'PCT_RELATIVE'; subjectTest = REVENUE_WORDS;
  } else if ((/\b(?:PAT|NET\s*PROFIT|PROFIT\s*AFTER\s*TAX|PROFITABILITY)\b/.test(metric) || metric === 'PROFIT') && !/GROWTH|MARGIN/.test(metric)) {
    kind = 'PAT_ABS'; scale = 'PCT_RELATIVE'; subjectTest = PAT_WORDS;
  } else {
    return null;
  }
  const quote = String(claim?.source_quote ?? claim?.sourceQuote ?? '');
  if (!subjectTest.test(quote)) return null;
  // Inspect clause near the subject first so mixed sentences pick each metric's own direction
  const clause = quote.slice(Math.max(0, quote.search(subjectTest)), Math.min(quote.length, quote.search(subjectTest) + 95));
  const down = REL_DOWN.test(clause) || (!REL_UP.test(clause) && REL_DOWN.test(quote));
  const up = !down && (REL_UP.test(clause) || REL_UP.test(quote));
  if (!down && !up) return null;
  if (up && kind !== 'EBITDA_MARGIN' && !PRIOR_GUIDE_REF.test(quote)) return null;
  if (kind === 'EBITDA_MARGIN' && MARGIN_LEVEL_AT.test(clause) && !PRIOR_GUIDE_REF.test(quote)) return null;
  const rawLo = claim?.target_low ?? claim?.targetLow;
  const rawHi = claim?.target_high ?? claim?.targetHigh;
  const lo = rawLo === null || rawLo === undefined || rawLo === '' ? null : Number(rawLo);
  const hi = rawHi === null || rawHi === undefined || rawHi === '' ? null : Number(rawHi);
  const divisor = unit === 'BPS' ? 100 : 1;
  const dLo = Number.isFinite(lo) ? Math.abs(lo) / divisor : 0;
  const dHi = Number.isFinite(hi) ? Math.abs(hi) / divisor : dLo;
  if (!(dHi > 0) || dHi > 50) return null;
  return { kind, scale, direction: down ? 'CUT' : 'RAISE', deltaLo: Math.min(dLo, dHi), deltaHi: Math.max(dLo, dHi) };
}

/** Whether a paceable unreviewed claim still needs surrounding-passage confirmation because its quote omits the metric. */
export function needsMetricConfirmation(claim) {
  const kind = claimMetricKind(claim);
  if (!kind) return false;
  const quote = String(claim?.source_quote ?? claim?.sourceQuote ?? '');
  return !QUOTE_MUST_SAY[kind].test(quote);
}

/** The measure the quote or the extracted metric names, or null when neither names one. */
export function statedRevenueBasis({ quote = '', metricKey = '' } = {}) {
  const metric = String(metricKey).replace(/_/g, ' ');
  if (/\btotal\s+income\b/i.test(metric)) return 'TOTAL_INCOME';
  const text = String(quote);
  if (INCOME_WORDS.test(text) && !REVENUE_WORDS.test(text)) return 'TOTAL_INCOME';
  if (REVENUE_WORDS.test(text)) return 'REVENUE';
  return null;
}

const squash = value => String(value || '').replace(/\s+/g, ' ').trim();
const normaliseForMatch = value => squash(value).replace(/[\u2018\u2019]/g, "'").replace(/[\u201c\u201d]/g, '"').replace(/[\u2013\u2014]/g, '-');

function findQuoteSpan(sourceText, rawQuote) {
  const raw = squash(rawQuote);
  const src = squash(sourceText);
  if (raw && src) {
    const at = src.indexOf(raw);
    if (at >= 0) return { text: src, quote: raw, at };
  }
  const nQuote = normaliseForMatch(rawQuote);
  const nSrc = normaliseForMatch(sourceText);
  if (nQuote && nSrc) {
    const at = nSrc.indexOf(nQuote);
    if (at >= 0) return { text: nSrc, quote: nQuote, at };
  }
  return null;
}

/**
 * Check deterministically whether the surrounding Q&A turn / paragraph in the source text names both the target subject and
 * modifier for a claim whose short sourceQuote omitted the metric word (e.g. "I would say growth is around 20-25%").
 */
export function metricMentionInContext(claim, sourceText) {
  const kind = claimMetricKind(claim);
  const checks = kind && CONTEXT_MUST_SAY[kind];
  if (!checks) return false;
  const span = findQuoteSpan(sourceText, claim?.sourceQuote ?? claim?.source_quote);
  if (!span) return false;
  const { text, quote, at } = span;
  let before = text.slice(Math.max(0, at - METRIC_BEFORE_CHARS), at);
  // Keep at most the immediately preceding question-and-answer turn; discard any earlier Q&A exchange before an earlier '?'
  const lastQ = before.lastIndexOf('?');
  if (lastQ >= 0) {
    const prevQ = before.lastIndexOf('?', lastQ - 1);
    if (prevQ >= 0) before = before.slice(prevQ + 1);
  }
  let after = text.slice(at + quote.length, at + quote.length + METRIC_AFTER_CHARS);
  const nextQ = after.indexOf('?');
  if (nextQ >= 0) {
    const sentenceStart = Math.max(after.lastIndexOf('.', nextQ), after.lastIndexOf('!', nextQ));
    after = sentenceStart >= 0 ? after.slice(0, sentenceStart + 1) : '';
  }
  const passage = `${before} ${quote} ${after}`;
  return checks.every(pattern => pattern.test(passage));
}

/**
 * For a rupee revenue claim: the measure it names and the year-to-date figure management cited in the same answer before it.
 * Null for any other claim. The figure stops at the last question mark before the target (an analyst's question is not management's).
 */
export function measureContext(claim, sourceText) {
  const unit = String(claim?.unit ?? '');
  const metricKey = String(claim?.metricKey ?? claim?.metric_key ?? '');
  if (!CRORE_UNIT.test(unit) || /growth/i.test(metricKey) || !RUPEE_REVENUE_METRIC.test(metricKey.replace(/_/g, ' '))) return null;
  const quote = squash(claim.sourceQuote ?? claim.source_quote);
  const measureBasis = statedRevenueBasis({ quote, metricKey });
  const span = findQuoteSpan(sourceText, quote);
  if (!span) return { measureBasis, ytdAnchorCr: null };
  let window = span.text.slice(Math.max(0, span.at - ANCHOR_WINDOW_CHARS), span.at);
  const question = window.lastIndexOf('?');
  if (question >= 0) window = window.slice(question + 1);
  let ytdAnchorCr = null, lastAt = -1;
  for (const pattern of ANCHORS) {
    for (const match of window.matchAll(pattern)) {
      const value = Number(match[1].replace(/,/g, ''));
      if (value > 0 && match.index > lastAt) { ytdAnchorCr = value; lastAt = match.index; }
    }
  }
  return { measureBasis, ytdAnchorCr };
}
