import { describe, expect, it } from 'vitest';
import { extractCommercialDevelopments, extractOperatingObservations, operatingInsightRows } from '../services/operating-insights.service.js';
import { buildDigestItem, formatThesisDigestMessage, isContentFreeDigestItem } from '../services/thesis-digest.service.js';

describe('source-backed operating insights', () => {
  it('keeps the value and physical volume columns distinct with explicit periods and page provenance', () => {
    const text = `Product Segment Wise Value and Volume Numbers
Particulars
Value Volume
H1 FY27 H1 FY26 YoY
Growth Unit H1 FY27 H1 FY26 YoY
Growth
(₹ Mn) (₹ Mn) % %
PE Pipes 1,728 1,365 26.6% M.T. 13,947 12,645 10.3%
- CNG Cascades 2,735 2,125 28.7% Nos. 332 272 22.1%
-- 31 of 46 --`;
    const rows = extractOperatingObservations(text);
    expect(rows).toContainEqual(expect.objectContaining({ metric: 'PE Pipes', kind: 'SALES_VALUE', period: 'H1 FY27', value: 1728, unit: 'INR_MILLION', yoyPct: 26.6, page: 31 }));
    expect(rows).toContainEqual(expect.objectContaining({ metric: 'PE Pipes', kind: 'PHYSICAL_VOLUME', period: 'H1 FY27', value: 13947, unit: 'TONNES', yoyPct: 10.3, page: 31 }));
    expect(rows).toContainEqual(expect.objectContaining({ metric: 'CNG Cascades', kind: 'PHYSICAL_VOLUME', period: 'H1 FY27', value: 332, unit: 'COUNT', page: 31 }));
    expect(extractOperatingObservations('Other metrics\nPE Pipes 1,728 1,365 26.6% M.T. 13,947 12,645 10.3%')).toEqual([]);
  });

  it('keeps Q2 and H1 actuals separate and does not count capacity, guidance, or pipeline as sales', () => {
    const text = `Q2 FY27 Highlights (YoY)
• CDMO Revenue: Rs. 253 Cr
H1 FY27 Highlights (YoY)
• CDMO Revenue: Rs. 311 Cr
• API + CDMO Capacity: 614 KL
FY28 Outlook
• CDMO Revenue: Rs. 900 Cr
• Signed order: Rs. 825 Cr
-- 2 of 5 --`;
    expect(extractOperatingObservations(text).map(({ kind, period, value }) => [kind, period, value])).toEqual([
      ['OPERATING_REVENUE', 'Q2 FY27', 253], ['OPERATING_REVENUE', 'H1 FY27', 311], ['CAPACITY', 'H1 FY27', 614],
    ]);
  });

  it('includes each share, keeps contradictory actuals out and labels unresolved targets as leads', () => {
    const actual = { ticker: 'EXAMPLE', metric: 'PE Pipe', kind: 'PHYSICAL_VOLUME', period: 'H1 FY27', unit: 'TONNES', value: 10 };
    const rows = operatingInsightRows(['EXAMPLE', 'EMPTY'], [actual, { ...actual }, { ...actual, value: 20 }], [{
      ticker: 'EXAMPLE', doc_kind: 'DECK', status: 'COMPLETE', source_url: 'https://issuer.test/deck.pdf', claims: [{
        metricKey: 'SEGMENT_VOLUME_GROWTH', businessScope: 'PE Pipe', targetPeriod: 'UNRESOLVED', unit: 'PCT', targetLow: 20, targetHigh: 25,
        speakerRole: 'ISSUER', sourceQuote: 'PE Pipes volume growth 20–25%',
      }],
    }]);
    expect(rows[0]).toMatchObject({ ticker: 'EXAMPLE', observations: [], conflicts: 1, leads: [{ targetPeriod: 'UNRESOLVED', status: 'NEEDS_REVIEW' }] });
    expect(rows[1]).toMatchObject({ ticker: 'EMPTY', observations: [], leads: [], conflicts: 0 });
  });

  it('tracks dated order book independently of new wins and bidding pipeline', () => {
    const text = '• Healthy unexecuted order book of Rs. 14,218 crore as of 30th September 2026. Additionally,\n' +
      'received new orders worth Rs. 1,747 crore post quarter end.\n' +
      '• Record Closing Order Book (Sep -26) –₹ 100,657 million, constitutes 83 % domestic & 17 % export\n' +
      '• Order book of approx. Rs. 2,010 Cr as on date, providing visibility across FY2027 and beyond\n' +
      '• Expected order book of Rs. 25,000 crore as of 31st March 2027\n' +
      '• Order book and bidding pipeline of Rs. 55,000 crore as of 30th September 2026\n-- 2 of 3 --';
    expect(extractOperatingObservations(text, { filingDate: '2026-10-31T10:00:00Z' })
      .map(({ kind, period, value, unit }) => [kind, period, value, unit])).toEqual([
      ['ORDER_BOOK', '2026-09-30', 14218, 'INR_CRORE'],
      ['ORDER_BOOK', '2026-09', 100657, 'INR_MILLION'],
      ['ORDER_BOOK', 'As disclosed 2026-10-31', 2010, 'INR_CRORE'],
    ]);
  });

  it('filters stored time windows mislabeled as segment revenue without dropping a stated growth multiple', () => {
    const claim = { businessScope: 'Formulations', accountingScope: 'SEGMENT', speakerRole: 'MANAGEMENT',
      targetPeriod: 'next 12 to 15 months', comparison: 'RANGE' };
    const documents = [{ ticker: 'EXAMPLE', doc_kind: 'CALL', status: 'COMPLETE', source_url: 'https://issuer.test/call.pdf',
      claims: [
        { ...claim, metricKey: 'revenue', unit: 'MONTHS', targetLow: 12, targetHigh: 15,
          sourceQuote: 'Formulation business will show greater visibility in the next 12 to 15 months.' },
        { ...claim, metricKey: 'revenue_growth', unit: 'X', targetLow: 2.5, targetHigh: 3,
          targetPeriod: 'coming two years', sourceQuote: 'Formulation revenue will grow 2.5 to 3 times in the coming two years.' }
      ] }];
    expect(operatingInsightRows(['EXAMPLE'], [], documents)[0].leads).toMatchObject([{ metricKey: 'revenue_growth', unit: 'X' }]);
  });

  it('preserves separate standalone and consolidated order books with month-first dates', () => {
    const text = '• Standalone order book of Rs. 3,937 crores as on September 30, 2026\n' +
      '• Consolidated order book stood at Rs. 4,708 crores as on September 30, 2026\n-- 2 of 3 --';
    const observations = extractOperatingObservations(text).map(row => ({ ...row, ticker: 'EXAMPLE' }));
    expect(operatingInsightRows(['EXAMPLE'], observations, [])[0])
      .toMatchObject({ conflicts: 0, observations: [
        { metric: 'Standalone order book', period: '2026-09-30', value: 3937, page: 2 },
        { metric: 'Consolidated order book', period: '2026-09-30', value: 4708, page: 2 },
      ] });
  });

  it('reads only the dated outstanding total from a GST-inclusive order-book table', () => {
    const text = 'Order Book as on 23rd October 2026 (Inclusive of GST) Order Value (₹ Mn)\n' +
      'Other Domestic & Export business 1,020\nTotal Outstanding Order Book 7,510\n' +
      'Expected orders 8,000\n-- 11 of 38 --';
    expect(extractOperatingObservations(text)).toEqual([expect.objectContaining({
      kind: 'ORDER_BOOK', period: '2026-10-23', unit: 'INR_MILLION', value: 7510,
      taxBasis: 'GST_INCLUSIVE', page: 11,
    })]);
  });
});
it('carries a disclosed mandate in execution and a distinct pipeline caveat through the Telegram renderer', () => {
  const press = 'Execution of the previously announced Rs. 825 Cr global manufacturing mandate is now in regular\ncommercial supply, lifting the share of the business.';
  const call = 'We have opportunities at different stages: commercial discussion, technical evaluation, qualification, and development program. But we do not treat entire pipeline as an order book.';
  const items = [['PRESS', press], ['CONCALL', call]].map(([kind, sourceText]) => buildDigestItem({ kind, title: kind,
    url: `https://exchange.example/${kind}.pdf`, verdict: { commercial_developments: extractCommercialDevelopments(sourceText) } }));
  expect(items.every(item => !isContentFreeDigestItem(item))).toBe(true);
  const msg = formatThesisDigestMessage({ ticker: 'EXAMPLE', items: [...items, items[0]] });
  expect(msg).toContain('In execution');
  expect(msg.match(/825 Cr/g)).toHaveLength(1);
  expect(msg).toContain('Pipeline disclosure');
  expect(msg).toContain('https://exchange.example/CONCALL.pdf');
  expect(extractCommercialDevelopments('Could the pipeline be included in the order book? We expect regular commercial supply.')).toEqual([]);
});
