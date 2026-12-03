import { describe, it, expect } from 'vitest';
import { prepareManagementGuidanceClaim, prepareManagementGuidanceEvaluation, judgeManagementGuidance } from '../services/management-guidance-ledger.service.js';

const sourceText = 'Management: We target consolidated revenue growth of at least 20% for FY27. Analyst: Thank you.';
const base = { stockId: '00000000-0000-0000-0000-000000000001', ticker: 'EXAMPLE', sourceAnnouncementId: '00000000-0000-0000-0000-000000000002', sourceUrl: 'https://example.test/filing.pdf', sourceText,
  sourceQuote: 'We target consolidated revenue growth of at least 20% for FY27.', speakerRole: 'MANAGEMENT', metricKey: 'REVENUE_GROWTH', businessScope: 'GROUP', accountingScope: 'CONSOLIDATED', targetPeriod: 'FY27', targetPeriodEnd: '2027-03-31', unit: 'PCT', targetLow: 20, comparison: 'AT_LEAST', modality: 'FIRM' };
const verifiedOutcome = (claim, value, overrides = {}) => prepareManagementGuidanceEvaluation(claim, {
  metricKey: 'REVENUE_GROWTH', businessScope: 'GROUP', accountingScope: 'CONSOLIDATED', targetPeriod: 'FY27', periodEnd: '2027-03-31', unit: 'PCT', value,
  sourceAnnouncementId: '00000000-0000-0000-0000-000000000003', sourceUrl: 'https://example.test/results.pdf',
  sourceText: `Consolidated revenue growth for FY27 was ${value}% as reported in the annual results.`,
  sourceQuote: `Consolidated revenue growth for FY27 was ${value}% as reported in the annual results.`, ...overrides,
});

describe('source-linked management credibility ledger', () => {
  it('accepts an exact management quote and stable claim identity', () => {
    const claim = prepareManagementGuidanceClaim(base);
    expect(claim.sourceOffset).toBe(sourceText.indexOf(base.sourceQuote));
    expect(claim.sourceTextSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(prepareManagementGuidanceClaim(base).claimIdentitySha256).toBe(claim.claimIdentitySha256);
  });
  it('rejects an ungrounded quote and missing business scope', () => {
    expect(() => prepareManagementGuidanceClaim({ ...base, sourceQuote: 'We will triple earnings next quarter.' })).toThrow(/source quote/i);
    expect(() => prepareManagementGuidanceClaim({ ...base, businessScope: '' })).toThrow(/business scope/i);
  });
  it('rejects a time window as a revenue magnitude and preserves explicit lead-time targets', () => {
    const sourceQuote = 'And particularly formulation business will show greater visibility in the next 12 to 15 months, yes.';
    const claim = { ...base, sourceText: sourceQuote, sourceQuote, targetPeriod: 'next 12 to 15 months',
      metricKey: 'revenue', businessScope: 'Formulations', accountingScope: 'SEGMENT',
      unit: 'MONTHS', comparison: 'RANGE', targetLow: 12, targetHigh: 15 };
    expect(() => prepareManagementGuidanceClaim(claim)).toThrow(/unit/i);
    const leadTime = 'We plan to reduce the product delivery lead time to 12 to 15 days.';
    expect(prepareManagementGuidanceClaim({ ...claim, sourceText: leadTime, sourceQuote: leadTime,
      metricKey: 'DELIVERY_LEAD_TIME', unit: 'DAYS' }).unit).toBe('DAYS');
  });
  it('scores a due original guide only against an exact matching metric, scope, basis and period', () => {
    const claim = prepareManagementGuidanceClaim(base);
    const outcome = verifiedOutcome(claim, 22);
    expect(judgeManagementGuidance(claim, outcome).verdict).toBe('MET');
    expect(judgeManagementGuidance(claim, verifiedOutcome(claim, 17)).verdict).toBe('MISSED');
    expect(judgeManagementGuidance(claim, { ...outcome, businessScope: 'CDMO' }).verdict).toBe('UNKNOWN');
    expect(judgeManagementGuidance(claim, { ...outcome, accountingScope: 'STANDALONE' }).verdict).toBe('UNKNOWN');
    expect(judgeManagementGuidance(claim, { ...outcome, periodEnd: '2026-09-30' }).verdict).toBe('PENDING');
    expect(judgeManagementGuidance(claim, { ...outcome, periodEnd: '2028-03-31' }).verdict).toBe('UNKNOWN');
    expect(judgeManagementGuidance(claim, { ...outcome, value: null }).verdict).toBe('UNKNOWN');
  });
  it('keeps conditional, aspirational and unresolved claims out of a delivery score', () => {
    const claim = prepareManagementGuidanceClaim(base);
    const outcome = verifiedOutcome(claim, 22);
    expect(judgeManagementGuidance(prepareManagementGuidanceClaim({ ...base, modality: 'CONDITIONAL' }), outcome).verdict).toBe('NOT_SCOREABLE');
    expect(judgeManagementGuidance(prepareManagementGuidanceClaim({ ...base, accountingScope: 'UNRESOLVED' }), outcome).verdict).toBe('NOT_SCOREABLE');
    expect(judgeManagementGuidance(prepareManagementGuidanceClaim({ ...base, targetPeriod: 'UNRESOLVED', targetPeriodEnd: null }), outcome).verdict).toBe('NOT_SCOREABLE');
  });
  it('does not score an outcome until its value and quote are verified in an official filing', () => {
    const claim = prepareManagementGuidanceClaim(base);
    const outcome = { metricKey: 'REVENUE_GROWTH', businessScope: 'GROUP', accountingScope: 'CONSOLIDATED', targetPeriod: 'FY27', periodEnd: '2027-03-31', unit: 'PCT', value: 17 };
    expect(judgeManagementGuidance(claim, outcome).verdict).toBe('UNKNOWN');
    const verified = prepareManagementGuidanceEvaluation(claim, {
      ...outcome, sourceAnnouncementId: '00000000-0000-0000-0000-000000000003', sourceUrl: 'https://example.test/results.pdf',
      sourceText: 'Consolidated revenue growth for FY27 was 17% as reported in the annual results.',
      sourceQuote: 'Consolidated revenue growth for FY27 was 17% as reported in the annual results.',
    });
    expect(verified.verdict).toBe('MISSED');
    expect(verified.outcomeTextSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(() => prepareManagementGuidanceEvaluation(claim, { ...outcome, sourceAnnouncementId: '00000000-0000-0000-0000-000000000003', sourceUrl: 'https://example.test/results.pdf', sourceText: 'No results here.', sourceQuote: 'Consolidated revenue growth for FY27 was 17% as reported in the annual results.' })).toThrow(/source quote/i);
    expect(() => verifiedOutcome(claim, null)).toThrow(/outcome value/i);
    expect(() => verifiedOutcome(claim, 22, { sourceAnnouncementId: claim.sourceAnnouncementId })).toThrow(/separate outcome filing/i);
  });
  it('rejects incomplete numeric targets and target values absent from the quoted passage', () => {
    expect(() => prepareManagementGuidanceClaim({ ...base, targetLow: null })).toThrow(/target low/i);
    expect(() => prepareManagementGuidanceClaim({ ...base, targetLow: 55 })).toThrow(/target value/i);
  });
  it('accepts an issuer presentation target without inventing a management speaker', () => {
    const claim = prepareManagementGuidanceClaim({ ...base, speakerRole: 'ISSUER' });
    expect(claim.speakerRole).toBe('ISSUER');
    expect(judgeManagementGuidance(claim, verifiedOutcome(claim, 22)).verdict).toBe('MET');
  });
  it('accepts a unique short slide-table row but rejects the same row when repeated ambiguously', () => {
    const short = { ...base, sourceText: 'Volume drivers: PE Pipes 20-25% in the investor deck.', sourceQuote: 'PE Pipes 20-25%', targetLow: 20, targetHigh: 25, comparison: 'RANGE', speakerRole: 'ISSUER' };
    expect(prepareManagementGuidanceClaim(short).sourceOffset).toBe(short.sourceText.indexOf(short.sourceQuote));
    expect(() => prepareManagementGuidanceClaim({ ...short, sourceText: `${short.sourceText} ${short.sourceText}` })).toThrow(/ambiguous/i);
    expect(() => prepareManagementGuidanceClaim({ ...base, sourceText: `${sourceText} ${sourceText}` })).toThrow(/ambiguous/i);
  });
});
