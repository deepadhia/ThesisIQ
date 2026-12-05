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
const AMOUNT = String.raw`(?:INR|Rs\.?|₹)\s*([\d,]+(?:\.\d+)?)\s*(?:crores?|cr)\b`;
const ANCHORS = [
  new RegExp(String.raw`\b(?:achieved|done|delivered|reached|clocked|booked|recorded|posted|crossed)\b[^.?!]{0,40}?${AMOUNT}`, 'gi'),
  new RegExp(String.raw`\b(?:so\s+far|till\s+date|till\s+now|year[\s-]to[\s-]date|ytd)\b[^.?!]{0,40}?${AMOUNT}`, 'gi')
];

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
  const text = squash(sourceText);
  const at = quote ? text.indexOf(quote) : -1;
  if (at < 0) return { measureBasis, ytdAnchorCr: null };
  let window = text.slice(Math.max(0, at - ANCHOR_WINDOW_CHARS), at);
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
