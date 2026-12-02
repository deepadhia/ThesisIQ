import { describe, expect, it, vi } from 'vitest';
import { discoverStoredManagementGuidance } from '../scripts/discover-management-guidance.js';

const row = { id: '00000000-0000-0000-0000-000000000002', stock_id: '00000000-0000-0000-0000-000000000001',
  ticker: 'EXAMPLE', title: 'Earnings Call Transcript', digest_kind: 'CONCALL', source_url: 'https://exchange.example/cover.pdf',
  source_hash: 'old-hash' };
const database = rows => ({ query: async () => ({ rows }) });

describe('stored management-guidance source selection', () => {
  it('quarantines a revised source instead of treating it as the saved verdict source', async () => {
    const callLlm = vi.fn();
    const result = await discoverStoredManagementGuidance({ database: database([row]), extract: async () => 'A different transcript.', callLlm,
      ticker: 'EXAMPLE' });
    expect(result.sources[0].status).toBe('SOURCE_MISMATCH');
    expect(result.importInput.sources).toEqual([]);
    expect(callLlm).not.toHaveBeenCalled();
  });

  it('with allowSourceMismatch reads a changed source for display only: claims are kept but never offered for import', async () => {
    const text = 'Management: We target revenue growth of 20% in FY27 for the company.';
    const callLlm = async () => JSON.stringify({ claims: [{ sourceQuote: 'We target revenue growth of 20% in FY27 for the company.', speakerRole: 'MANAGEMENT',
      metricKey: 'REVENUE_GROWTH', businessScope: 'COMPANY', accountingScope: 'CONSOLIDATED', targetPeriod: 'FY27', targetPeriodEnd: '2027-03-31',
      unit: 'PCT', targetLow: 20, targetHigh: null, comparison: 'AT_LEAST', modality: 'FIRM' }] });
    const result = await discoverStoredManagementGuidance({ database: database([row]), extract: async () => text, callLlm,
      ticker: 'EXAMPLE', allowSourceMismatch: true });
    expect(result.sources[0]).toMatchObject({ status: 'SOURCE_CHANGED_NEEDS_REVIEW', sourceStatus: 'SOURCE_CHANGED_NEEDS_REVIEW', accepted: 1 });
    expect(result.importInput.sources).toEqual([]);
    expect(result.complete).toBe(0);
  });

  it('follows a transcript link in an exchange cover and keeps the child source visible for review', async () => {
    const child = 'https://issuer.example/transcript.pdf';
    const cover = `The earnings call transcript is available at this link: ${child}`;
    const extract = vi.fn(async url => url === row.source_url ? cover : 'Management: We target 20% growth in FY27.');
    const result = await discoverStoredManagementGuidance({ database: database([row]), extract,
      callLlm: async () => JSON.stringify({ claims: [] }), ticker: 'EXAMPLE' });
    expect(result.sources[0]).toMatchObject({ status: 'INCOMPLETE', sourceStatus: 'LINKED_CHILD_NEEDS_REVIEW', accepted: 0 });
    expect(result.sources[0].error).toMatch(/possible forward target/i);
    expect(result.sources[0].input.sources[0].sourceUrl).toBe(child);
    expect(result.importInput.sources).toEqual([]);
    expect(extract).toHaveBeenCalledTimes(2);
  });
});
