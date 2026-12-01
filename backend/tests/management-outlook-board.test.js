import { describe, expect, it } from 'vitest';
import { buildManagementOutlookBoard, managementOutlookMarkdown } from '../services/management-outlook-board.service.js';

const evidence = { stocks: [
  { ticker: 'AAA', result: { filingId: 'result-1', periodEnd: '2026-09-30', revenueYoYPct: 25, patYoYPct: 18 },
    guidance: { latestMovement: { direction: 'RAISED' }, targets: [{ text: 'Segment target A', url: 'https://example.test/a.pdf' }],
      ledgerClaims: [], pastPromises: [], deliveryRank: null }, commentary: { challenges: [] } },
  { ticker: 'BBB', result: null, guidance: { latestMovement: { direction: 'NO_RECORDED_REVISION' }, targets: [],
    ledgerClaims: [], pastPromises: [], deliveryRank: null }, commentary: { challenges: [] } }
] };
const health = { stocks: [
  { ticker: 'AAA', fundamental: { status: 'THESIS_CONFIRMED_BEAT', conviction: null, resultLinkedConviction: 8,
    convictionEvidenceTier: 'SOURCE_MATCHED_LEGACY', resultLinkedFilingId: 'result-1', currentness: 'SNAPSHOT_CURRENT_FOR_KNOWN_RESULTS', recordedSnapshotConviction: 8, reviewRequired: true } },
  { ticker: 'BBB', fundamental: { status: 'THESIS_DEVIATION', conviction: null, recordedSnapshotConviction: 4, reviewRequired: true },
    market: { reactionStatus: 'OBSERVED', latestReturnPct: 60, latestObservationDate: '2026-12-01', windows: { D5: { excessReturnPp: 12 } } } }
] };

describe('management outlook board', () => {
  it('separates promising recorded guidance from a thesis deviation without upgrading legacy conviction', () => {
    const board = buildManagementOutlookBoard({ evidence, health });
    expect(board.stocks[0]).toMatchObject({ ticker: 'AAA', attention: 'FOLLOW_RAISED_GUIDANCE',
      verifiedConviction: null, resultLinkedConviction: 8, recordedSnapshotConviction: 8,
      managementDelivery: 'UNKNOWN', highConvictionReady: false, highFundamentalScreen: true });
    expect(board.stocks[1]).toMatchObject({ ticker: 'BBB', attention: 'RETHINK_RECORDED_THESIS', highConvictionReady: false });
    expect(board.stocks[1].highFundamentalScreen).toBe(false);
    expect(board.stocks[1].market).toMatchObject({ latestReturnPct: 60, d5ExcessReturnPp: 12 });
    expect(managementOutlookMarkdown(board)).toContain('Segment target A');
    expect(managementOutlookMarkdown(board)).toContain('recorded; source review needed');
  });

  it('retains every stored target in the detailed view so late multi-year milestones are not capped away', () => {
    const many = Array.from({ length: 24 }, (_, i) => ({ text: `Target ${i + 1}`, url: 'https://example.test/a.pdf' }));
    const board = buildManagementOutlookBoard({ evidence: { stocks: [{ ...evidence.stocks[0], guidance: { ...evidence.stocks[0].guidance, targets: many } }] }, health });
    expect(managementOutlookMarkdown(board)).toContain('Target 24');
  });

  it('leads with the guidance fulfilment table, fulfilling-and-promising first, and keeps legacy readings out of the verdict', () => {
    const fulfilment = [
      { ticker: 'BBB', verdict: 'AT_RISK', verdictText: 'Guidance behind or cut', fulfilment: 'BEHIND', outlook: 'CUT', items: [], growthGuides: [], revisions: [],
        legacy: [{ kind: 'REVENUE_GROWTH', guidedText: '15% growth', status: 'AHEAD', statement: 'x', flags: ['NOT_A_FORWARD_GUIDE'], usableAsLead: false }], statement: null, caveat: 'c' },
      { ticker: 'AAA', verdict: 'FULFILLING_AND_PROMISING', verdictText: 'Guidance being fulfilled, with raised or strong forward guidance', fulfilment: 'AHEAD', outlook: 'RAISED',
        items: [{ kind: 'REVENUE_GROWTH', guidedText: '20–25% growth', status: 'AHEAD', ytdLabel: 'H1', ytdGrowthPct: 33.7, line: 'AHEAD line', quote: 'Full-year revenue growth: 20-25% for FY 27', source: { tier: 'FILING_HIGHLIGHT', url: 'https://example.test/call.pdf' } }],
        growthGuides: [{ fy: 'FY27', lo: 20, hi: 25, subject: 'REVENUE', text: 't' }], revisions: [], legacy: [], statement: { quarterEnded: '2026-09-30', ytdMonths: 6, scope: 'CONSOLIDATED' }, caveat: 'c' }
    ];
    const md = managementOutlookMarkdown(buildManagementOutlookBoard({ evidence, health, fulfilment }));
    const table = md.slice(md.indexOf('## Guidance fulfilment and outlook'), md.indexOf('## Thesis attention'));
    expect(table.indexOf('| AAA |')).toBeLessThan(table.indexOf('| BBB |'));
    expect(table).toContain('**AHEAD** (H1 +33.7%)');
    expect(md).toContain('Legacy reading (not used)');
    expect(md).toContain('NOT_A_FORWARD_GUIDE');
  });

  it('does not attach an older result score to a newer result filing', () => {
    const changedEvidence = { stocks: [{ ...evidence.stocks[0], result: { ...evidence.stocks[0].result, filingId: 'result-2' } }] };
    const board = buildManagementOutlookBoard({ evidence: changedEvidence, health });
    expect(board.stocks[0].highFundamentalScreen).toBe(false);
  });
});
