/**
 * A rupee "revenue" target is judged on the measure management named (like-for-like, as guidance is tracked on the Street).
 * Indian managements often guide on total income (revenue + other income). Real: INOX India, Q3 FY25 call (10 Feb 2025), asked about
 * 20% growth: "so far, we have achieved around INR 971 crores and our target numbers are around INR 1,350 crores for this year."
 * INR 971 Cr is the 9M total income (revenue from operations was 936.6); FY25 total income was 1,346.7, revenue 1,306.0. Judged on
 * revenue it read as a 96.7% miss; on management's measure it is 99.75%.
 */
import { describe, expect, it } from 'vitest';
import { QUOTE_MUST_SAY, claimMetricKind, measureContext, metricMentionInContext, statedRevenueBasis } from '../services/guidance-measure-basis.service.js';

const inox = `Yes. Good morning, gentlemen. My first question is you seem to be very confident on the guidance which you had given earlier, which is 20% for the year, which effectively implies almost a 50% jump in the 4Q revenue. What gives you confidence of such a sharp execution ramp-up in 4Q?
I don't think 50% we have to achieve because so far, we have achieved around INR 971 crores and our target numbers are around INR 1,350 crores for this year. So, it's around INR 400 crores we have to do.`;
const quote = 'our target numbers are around INR 1,350 crores for this year.';

describe('the measure a rupee target names', () => {
  it('total income or revenue when the quote or the metric says so; nothing when neither does', () => {
    expect(statedRevenueBasis({ quote: 'total income of INR 1,350 crores for FY25', metricKey: 'revenue' })).toBe('TOTAL_INCOME');
    expect(statedRevenueBasis({ quote: 'we will do INR 1,350 crores', metricKey: 'total income' })).toBe('TOTAL_INCOME');
    expect(statedRevenueBasis({ quote: 'revenue of INR 1,350 crores for FY25', metricKey: 'revenue' })).toBe('REVENUE');
    expect(statedRevenueBasis({ quote: 'a topline of INR 1,350 crores', metricKey: 'revenue' })).toBe('REVENUE');
    expect(statedRevenueBasis({ quote, metricKey: 'revenue' })).toBeNull();
  });
});

describe('the year-to-date figure management cites beside a target', () => {
  it('is read from the same answer, before the target', () => {
    expect(measureContext({ sourceQuote: quote, metricKey: 'revenue', unit: 'INR_CRORES' }, inox)).toEqual({ measureBasis: null, ytdAnchorCr: 971 });
  });

  it('a figure in the analyst question is not management\'s', () => {
    const asked = inox.replace('so far, we have achieved around INR 971 crores and ', '').replace('ramp-up in 4Q?', 'ramp-up in 4Q, given you have achieved INR 950 crores so far?');
    expect(measureContext({ sourceQuote: quote, metricKey: 'revenue', unit: 'INR_CRORES' }, asked)).toEqual({ measureBasis: null, ytdAnchorCr: null });
  });

  it('a figure far before the target, or a target not found in the text, gives nothing', () => {
    const far = inox.replace('and our target', `and ${'we continue to execute well across every segment. '.repeat(12)}Our target`);
    expect(measureContext({ sourceQuote: 'Our target numbers are around INR 1,350 crores for this year.', metricKey: 'revenue', unit: 'INR_CRORES' }, far).ytdAnchorCr).toBeNull();
    expect(measureContext({ sourceQuote: 'a sentence that is not there', metricKey: 'revenue', unit: 'INR_CRORES' }, inox)).toEqual({ measureBasis: null, ytdAnchorCr: null });
  });

  it('only rupee revenue targets are annotated, and line breaks in the text do not hide the quote', () => {
    expect(measureContext({ sourceQuote: '20% growth', metricKey: 'revenue growth', unit: 'PERCENT' }, inox)).toBeNull();
    const wrapped = inox.replace('around INR 1,350 crores', 'around INR\n1,350   crores');
    expect(measureContext({ sourceQuote: quote, metricKey: 'revenue', unit: 'INR_CRORES' }, wrapped).ytdAnchorCr).toBe(971);
  });
});

describe('metric mention in the surrounding passage', () => {
  it('confirms revenue growth when "revenue" sits in the preceding question or sentence', () => {
    const passage = `Earlier you had guided for 15% revenue growth. What is your guidance for FY25?
I would still say that the growth would be anywhere around 20% to 25%.`;
    expect(metricMentionInContext({
      metricKey: 'revenueGrowth',
      unit: 'percent',
      sourceQuote: 'I would still say that the growth would be anywhere around 20% to 25%.'
    }, passage)).toBe(true);
  });

  it('confirms EBITDA growth and EBITDA margin only when the required metric context is in the adjacent Q&A turn', () => {
    const call = `Analyst: On the revenue side it looks strong. What about EBITDA growth for FY27?
CFO: Probably we are giving a guidance of both volume at around 15% and even EBITDA at around 15%.`;
    expect(metricMentionInContext({
      metricKey: 'EBITDA_growth',
      unit: 'percent',
      sourceQuote: 'Probably we are giving a guidance of both volume at around 15% and even EBITDA at around 15%.'
    }, call)).toBe(true);

    // Must still reject an ambiguous EBITDA percentage when "margin" never appears nearby
    const ambiguous = `Earlier question: How were gross margins last year? 40%.
Analyst: What is your EBITDA guidance for next year?
CFO: EBITDA guidance is like between 15% to 20% for the full year.`;
    expect(metricMentionInContext({
      metricKey: 'EBITDA_margin',
      unit: 'percent',
      sourceQuote: 'EBITDA guidance is like between 15% to 20% for the full year.'
    }, ambiguous)).toBe(false);
  });

  it('does not confirm when the quote cannot be located or belongs to an earlier unrelated question', () => {
    const unrelated = `Analyst: What is your revenue growth target for FY25? Management: About 10%.
Analyst: Got it. And what about volume expansion for this year? Management: I would still say that the growth would be anywhere around 20% to 25%.`;
    expect(metricMentionInContext({
      metricKey: 'revenueGrowth',
      unit: 'percent',
      sourceQuote: 'I would still say that the growth would be anywhere around 20% to 25%.'
    }, unrelated)).toBe(false);
    expect(metricMentionInContext({
      metricKey: 'revenueGrowth',
      unit: 'percent',
      sourceQuote: 'a quote missing from the transcript'
    }, unrelated)).toBe(false);
  });
});

describe('paceable metric kinds including rupee PAT targets', () => {
  it('recognises company-wide rupee PAT / profitability targets as PAT_ABS while rejecting JV share, per-ton profit, and margin declines', () => {
    expect(claimMetricKind({ metricKey: 'PAT', unit: 'INR_CR' })).toBe('PAT_ABS');
    expect(claimMetricKind({ metricKey: 'profitability', unit: 'INR_CRORES' })).toBe('PAT_ABS');
    expect(claimMetricKind({ metricKey: 'profit', unit: 'INR_CRORES' })).toBe('PAT_ABS');
    expect(QUOTE_MUST_SAY.PAT_ABS.test('A year back, we projected to double our profitability to Rs. +800 crores.')).toBe(true);
    expect(QUOTE_MUST_SAY.PAT_ABS.test('On track for ₹1,000 Cr PAT in FY27.')).toBe(true);

    expect(claimMetricKind({ metricKey: 'share of profit', unit: 'INR crores' })).toBeNull();
    expect(claimMetricKind({ metricKey: 'copper profitability', unit: 'INR/TON' })).toBeNull();
    expect(claimMetricKind({ metricKey: 'PAT', unit: 'INR' })).toBeNull();
    expect(claimMetricKind({ metricKey: 'EBITDA margin decline', unit: 'PERCENT' })).toBeNull();
    expect(claimMetricKind({ metricKey: 'EBITDA margin growth', unit: 'PERCENT' })).toBeNull();
  });

  it('confirms PAT_ABS in surrounding Q&A context only when both profit/PAT and crore/rupee units appear nearby', () => {
    const call = 'Analyst: Where do you see FY27 net profit heading?\nCFO: We are very confident of crossing 800 crores by FY27.';
    expect(metricMentionInContext({
      metricKey: 'PAT',
      unit: 'INR_CRORES',
      sourceQuote: 'We are very confident of crossing 800 crores by FY27.'
    }, call)).toBe(true);
  });
});
