import crypto from 'node:crypto';

const sha256 = text => crypto.createHash('sha256').update(String(text)).digest('hex');
const required = (value, label) => { if (typeof value !== 'string' || !value.trim()) throw new Error(`${label} required`); return value.trim(); };
const uuid = value => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(value || ''));
const escapeRegex = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const sourcePosition = (sourceText, quote) => {
  const pattern = new RegExp(escapeRegex(quote).replace(/\s+/g, '\\s+'), 'g');
  const match = pattern.exec(sourceText);
  if (!match) throw new Error('Source quote is not present in the filing');
  if (pattern.exec(sourceText)) throw new Error('Source quote is ambiguous in the filing');
  return match.index;
};
const containsNumber = (quote, value) => {
  if (value == null) return true;
  const normalized = quote.replace(/,/g, '');
  return new RegExp(`(^|[^\\d.])${escapeRegex(String(value))}(?![\\d.])`).test(normalized);
};

export function validGuidanceDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value;
}

/** A period may qualify a financial target, but time is not the magnitude of the financial metric. */
export function guidanceMeasureMatchesUnit(metric, unit) {
  if (!/^(?:days?|weeks?|months?|quarters?|years?)$/i.test(String(unit || '').trim())) return true;
  const label = String(metric || '').replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[^a-z0-9]+/gi, ' ');
  return !/\b(?:revenue|sales|turnover|ebitda|profit|pat|eps|margin)\b/i.test(label) ||
    /\b(?:time|timing|duration|timeline|deadline|cycle)\b/i.test(label);
}

/** Validate a candidate against the source bytes before it is eligible for the ledger. Never infer missing scope. */
export function prepareManagementGuidanceClaim(candidate) {
  const c = candidate || {};
  if (!uuid(c.stockId) || !uuid(c.sourceAnnouncementId)) throw new Error('Source and stock IDs must be UUIDs');
  if (c.supersedesClaimId != null && !uuid(c.supersedesClaimId)) throw new Error('Previous claim ID must be a UUID');
  const sourceText = required(c.sourceText, 'Source text');
  const quote = required(c.sourceQuote, 'Source quote');
  if (quote.length < 12) throw new Error('Source quote too short');
  const sourceOffset = sourcePosition(sourceText, quote);
  const ticker = required(c.ticker, 'Ticker').toUpperCase();
  const sourceUrl = required(c.sourceUrl, 'Source URL');
  if (!/^https:\/\//.test(sourceUrl)) throw new Error('Source URL must use HTTPS');
  const metricKey = required(c.metricKey, 'Metric');
  const businessScope = required(c.businessScope, 'Business scope');
  const accountingScope = required(c.accountingScope, 'Accounting scope');
  const targetPeriod = required(c.targetPeriod, 'Target period');
  const unit = required(c.unit, 'Unit');
  if (!guidanceMeasureMatchesUnit(metricKey, unit)) throw new Error('Target unit does not match the financial metric');
  const comparison = required(c.comparison, 'Comparison');
  const modality = required(c.modality, 'Modality');
  if (!['CONSOLIDATED', 'STANDALONE', 'SEGMENT', 'UNRESOLVED'].includes(accountingScope)) throw new Error('Invalid accounting scope');
  if (!['AT_LEAST', 'AT_MOST', 'RANGE', 'MILESTONE'].includes(comparison)) throw new Error('Invalid comparison');
  if (!['FIRM', 'CONDITIONAL', 'ASPIRATIONAL'].includes(modality)) throw new Error('Invalid modality');
  const targetLow = c.targetLow == null ? null : Number(c.targetLow);
  const targetHigh = c.targetHigh == null ? null : Number(c.targetHigh);
  if (comparison === 'AT_LEAST' && targetLow == null || comparison === 'AT_MOST' && targetHigh == null || comparison === 'RANGE' && (targetLow == null || targetHigh == null)) throw new Error('Target low/high required for comparison');
  if (targetLow != null && !Number.isFinite(targetLow) || targetHigh != null && !Number.isFinite(targetHigh)) throw new Error('Invalid target');
  if (targetLow != null && targetHigh != null && targetLow > targetHigh) throw new Error('Target range is inverted');
  if (!containsNumber(quote, targetLow) || !containsNumber(quote, targetHigh)) throw new Error('Target value absent from source quote');
  const claim = { stockId: c.stockId, ticker, sourceAnnouncementId: c.sourceAnnouncementId, sourceUrl, sourceTextSha256: sha256(sourceText), sourceQuote: quote,
    sourceOffset, speakerRole: ['MANAGEMENT', 'ISSUER'].includes(c.speakerRole) ? c.speakerRole : 'UNKNOWN', metricKey, businessScope, accountingScope,
    targetPeriod, targetPeriodEnd: c.targetPeriodEnd || null, unit, targetLow, targetHigh, comparison, modality, supersedesClaimId: c.supersedesClaimId || null };
  claim.claimIdentitySha256 = sha256([claim.sourceAnnouncementId, claim.sourceTextSha256, claim.sourceOffset, metricKey, businessScope, accountingScope, targetPeriod, unit, targetLow, targetHigh, comparison].join('|'));
  return claim;
}

/** A verdict is scoreable only after the due period and only on identical metric/scope/basis/period/unit. */
export function judgeManagementGuidance(claim, outcome) {
  if (!claim || claim.modality !== 'FIRM' || !['CONSOLIDATED', 'STANDALONE', 'SEGMENT'].includes(claim.accountingScope) || !validGuidanceDate(claim.targetPeriodEnd) || claim.targetPeriod === 'UNRESOLVED' || !['MANAGEMENT', 'ISSUER'].includes(claim.speakerRole)) return { verdict: 'NOT_SCOREABLE', reason: 'Claim is conditional, aspirational, unscoped, undated or not attributed to the issuer' };
  if (!guidanceMeasureMatchesUnit(claim.metricKey, claim.unit)) return { verdict: 'NOT_SCOREABLE', reason: 'Target unit does not match the financial metric' };
  if (!outcome) return { verdict: 'UNKNOWN', reason: 'No verified outcome filing' };
  if (!uuid(outcome.sourceAnnouncementId) || !/^[0-9a-f]{64}$/.test(outcome.outcomeTextSha256 || '') || !outcome.sourceQuote || !Number.isInteger(outcome.sourceOffset)) return { verdict: 'UNKNOWN', reason: 'Outcome lacks verified filing provenance' };
  if (outcome.sourceAnnouncementId === claim.sourceAnnouncementId) return { verdict: 'UNKNOWN', reason: 'Outcome must come from a separate filing' };
  if (!validGuidanceDate(outcome.periodEnd)) return { verdict: 'UNKNOWN', reason: 'Outcome period end is unverified' };
  for (const key of ['metricKey', 'businessScope', 'accountingScope', 'targetPeriod', 'unit']) {
    if (claim[key] !== outcome[key]) return { verdict: 'UNKNOWN', reason: `${key} differs from the original claim` };
  }
  if (outcome.periodEnd < claim.targetPeriodEnd) return { verdict: 'PENDING', reason: 'Target period has not ended' };
  if (outcome.periodEnd !== claim.targetPeriodEnd) return { verdict: 'UNKNOWN', reason: 'Outcome belongs to a later reporting period' };
  const value = Number(outcome.value);
  if (outcome.value == null || outcome.value === '' || !Number.isFinite(value)) return { verdict: 'UNKNOWN', reason: 'Verified outcome value unavailable' };
  if (claim.comparison === 'MILESTONE') return { verdict: 'UNKNOWN', reason: 'Milestone requires an explicit completion filing' };
  const met = claim.comparison === 'AT_LEAST' ? value >= claim.targetLow : claim.comparison === 'AT_MOST' ? value <= claim.targetHigh : value >= claim.targetLow && value <= claim.targetHigh;
  return { verdict: met ? 'MET' : 'MISSED', reason: `Observed ${value} ${claim.unit} against original ${claim.comparison} target` };
}

/** Only score an outcome after confirming its quote and numeric value in a separately filed source. */
export function prepareManagementGuidanceEvaluation(claim, candidate) {
  const c = candidate || {};
  if (!uuid(c.sourceAnnouncementId)) throw new Error('Outcome source announcement ID must be a UUID');
  if (c.sourceAnnouncementId === claim?.sourceAnnouncementId) throw new Error('A separate outcome filing is required');
  const sourceUrl = required(c.sourceUrl, 'Outcome source URL');
  if (!/^https:\/\//.test(sourceUrl)) throw new Error('Outcome source URL must use HTTPS');
  const sourceText = required(c.sourceText, 'Outcome source text');
  const sourceQuote = required(c.sourceQuote, 'Outcome source quote');
  if (sourceQuote.length < 20) throw new Error('Outcome source quote too short');
  const sourceOffset = sourcePosition(sourceText, sourceQuote);
  if (c.value == null || c.value === '') throw new Error('Outcome value required');
  const value = Number(c.value);
  if (!Number.isFinite(value) || !containsNumber(sourceQuote, value)) throw new Error('Outcome value absent from source quote');
  const outcome = { sourceAnnouncementId: c.sourceAnnouncementId, sourceUrl, outcomeTextSha256: sha256(sourceText), sourceQuote, sourceOffset,
    metricKey: required(c.metricKey, 'Outcome metric'), businessScope: required(c.businessScope, 'Outcome business scope'),
    accountingScope: required(c.accountingScope, 'Outcome accounting scope'), targetPeriod: required(c.targetPeriod, 'Outcome period'),
    periodEnd: required(c.periodEnd, 'Outcome period end'), unit: required(c.unit, 'Outcome unit'), value };
  return { ...outcome, ...judgeManagementGuidance(claim, outcome) };
}
