import { describe, it, expect } from 'vitest';
import { runManagementGuidancePilot } from '../scripts/pilot-management-guidance-ledger.js';

const source = {
  stockId: '00000000-0000-0000-0000-000000000001', ticker: 'EXAMPLE', sourceAnnouncementId: '00000000-0000-0000-0000-000000000002',
  sourceUrl: 'https://example.test/call.pdf', claims: [
    { sourceQuote: 'Management expects composite revenue of INR800 crores in the coming year.', speakerRole: 'MANAGEMENT', metricKey: 'SEGMENT_REVENUE',
      businessScope: 'COMPOSITES', accountingScope: 'SEGMENT', targetPeriod: 'FY27', targetPeriodEnd: '2027-03-31', unit: 'INR_CR', targetLow: 800, comparison: 'AT_LEAST', modality: 'FIRM' },
    { sourceQuote: 'This invented target was never said in the company transcript.', speakerRole: 'MANAGEMENT', metricKey: 'SEGMENT_REVENUE',
      businessScope: 'COMPOSITES', accountingScope: 'SEGMENT', targetPeriod: 'FY27', unit: 'INR_CR', targetLow: 900, comparison: 'AT_LEAST', modality: 'FIRM' },
  ],
};

describe('read-only management guidance pilot', () => {
  it('grounds a claim, rejects an absent claim and never fabricates an outcome', async () => {
    const report = await runManagementGuidancePilot({ sources: [source] }, { extract: async () => 'Management expects composite revenue of INR800 crores in the coming year.' });
    expect(report[0].claims.map(claim => claim.status)).toEqual(['GROUNDED', 'REJECTED']);
    expect(report[0].claims[0].currentJudgement.verdict).toBe('UNKNOWN');
    expect(report[0].claims[1].reason).toMatch(/source quote/i);
  });
  it('reports unreadable filings without making a claim', async () => {
    const report = await runManagementGuidancePilot({ sources: [source] }, { extract: async () => '' });
    expect(report[0]).toMatchObject({ status: 'UNREADABLE', claims: [] });
  });
});
