import { describe, expect, it } from 'vitest';
import { discoverManagementGuidanceCandidates } from '../services/management-guidance-discovery.service.js';

const source = { stockId: '00000000-0000-0000-0000-000000000001', ticker: 'EXAMPLE',
  sourceAnnouncementId: '00000000-0000-0000-0000-000000000002', sourceUrl: 'https://exchange.example/call.pdf' };
const quote = 'We target consolidated revenue growth of at least 20% for FY27.';
const candidate = { sourceQuote: quote, speakerRole: 'MANAGEMENT', metricKey: 'REVENUE_GROWTH', businessScope: 'GROUP',
  accountingScope: 'CONSOLIDATED', targetPeriod: 'FY27', targetPeriodEnd: '2027-03-31', unit: 'PCT', targetLow: 20,
  comparison: 'AT_LEAST', modality: 'FIRM' };

describe('offline management-guidance discovery', () => {
  it('accepts only exact source-backed candidates and deduplicates overlapping chunks', async () => {
    const text = `Management: ${quote} Analyst: Does this include exports? Management: Yes.`;
    const result = await discoverManagementGuidanceCandidates({ source, sourceText: text,
      callLlm: async () => JSON.stringify({ claims: [candidate, candidate, { ...candidate, sourceQuote: 'We target 50% profit growth.' }] }) });
    expect(result).toMatchObject({ status: 'COMPLETE', accepted: 1, rejected: 1 });
    expect(result.input.sources[0].claims).toHaveLength(1);
    expect(result.input.sources[0].claims[0].sourceQuote).toBe(quote);
  });

  it('marks every unprocessed chunk incomplete when a model call fails', async () => {
    const text = `${'Management described operating results. '.repeat(20)}${quote} `.repeat(15);
    let calls = 0;
    const result = await discoverManagementGuidanceCandidates({ source, sourceText: text, chunkChars: 500,
      callLlm: async () => { calls++; if (calls === 2) throw new Error('rate limited'); return JSON.stringify({ claims: [candidate] }); } });
    expect(result.status).toBe('INCOMPLETE');
    expect(result.error).toMatch(/rate limited/);
    expect(result.processedChunks).toBe(1);
    expect(result.totalChunks).toBeGreaterThan(1);
  });

  it('returns no claims for a source with no forward commitment and never invents one', async () => {
    const result = await discoverManagementGuidanceCandidates({ source, sourceText: 'Revenue was 100 crore last year.',
      callLlm: async () => JSON.stringify({ claims: [] }) });
    expect(result).toMatchObject({ status: 'COMPLETE', accepted: 0, rejected: 0 });
    expect(result.input.sources[0].claims).toEqual([]);
  });

  it('recovers malformed JSON by retrying a dense passage in two smaller reads', async () => {
    const filler = 'Management discussed operating results. '.repeat(20);
    let calls = 0;
    const result = await discoverManagementGuidanceCandidates({ source, sourceText: filler + quote + filler,
      callLlm: async (_system, passage) => {
        if (++calls === 1) return '{"claims":[{"sourceQuote":';
        return JSON.stringify({ claims: passage.includes(quote) ? [candidate] : [] });
      } });
    expect(calls).toBe(3);
    expect(result).toMatchObject({ status: 'COMPLETE', processedChunks: 1, accepted: 1 });
  });

  it('does not certify an empty read when the filing visibly contains a numeric forward target', async () => {
    const text = 'Return on capital employed improved this year. Management intends on achieving an RoCE of approximately 20% over the next 2 years.';
    const result = await discoverManagementGuidanceCandidates({ source: { ...source, documentKind: 'DECK' }, sourceText: text,
      callLlm: async () => JSON.stringify({ claims: [] }) });
    expect(result).toMatchObject({ status: 'INCOMPLETE', accepted: 0 });
    expect(result.error).toMatch(/possible forward target/i);
  });

  it('accepts a bare JSON array of grounded proposals from a provider', async () => {
    const result = await discoverManagementGuidanceCandidates({ source, sourceText: `Management: ${quote}`,
      callLlm: async () => JSON.stringify([candidate]) });
    expect(result).toMatchObject({ status: 'COMPLETE', accepted: 1 });
  });

  it('rejects an analyst question attributed to management, even when the proposal omits the question mark', async () => {
    const sourceQuote = 'Could the EBITDA margin reach 15% this year';
    const result = await discoverManagementGuidanceCandidates({ source: { ...source, documentKind: 'CONCALL' },
      sourceText: 'Analyst: ' + sourceQuote + '?\nManagement: We are still working through the assumptions.',
      callLlm: async () => JSON.stringify({ claims: [{ ...candidate, sourceQuote, metricKey: 'EBITDA_MARGIN', targetLow: 15 }] }) });
    expect(result).toMatchObject({ accepted: 0, rejected: 1 });
    expect(result.rejections[0].reason).toMatch(/question/i);
  });

  it('rejects declarative analyst lines and binds model proposals to the input filing identity', async () => {
    const analyst = 'My forecast is consolidated revenue growth of 24% for FY27.';
    const result = await discoverManagementGuidanceCandidates({ source: { ...source, documentKind: 'CONCALL' },
      sourceText: `Analyst: ${analyst}\nCFO: ${quote}`,
      callLlm: async () => JSON.stringify({ claims: [
        { ...candidate, sourceQuote: analyst, targetLow: 24 },
        { ...candidate, ticker: 'OTHER', sourceUrl: 'https://example.test/unrelated.pdf' },
      ] }) });
    expect(result).toMatchObject({ accepted: 1, rejected: 1 });
    expect(result.input.sources[0].claims[0]).toMatchObject({ sourceQuote: quote });
    expect(result.rejections[0].reason).toMatch(/non-management/i);
  });

  it('recovers segment volume target rows from an issuer deck even when the model skips the table', async () => {
    const deck = 'Continued Growth Plan\nVOLUME GROWTH DRIVERS\nSR. NO. SEGMENT GROWTH\n' +
      '1 Packaging Products 11-13%\n2 Composite Cylinders 25-30%\n3 PE Pipes 20-25%\n' +
      '*Volume growth on a consolidated basis is targeted at 15% p.a.';
    const result = await discoverManagementGuidanceCandidates({ source: { ...source, documentKind: 'DECK' }, sourceText: deck,
      callLlm: async () => JSON.stringify({ claims: [] }) });
    expect(result.input.sources[0].claims).toEqual(expect.arrayContaining([
      expect.objectContaining({ sourceQuote: '2 Composite Cylinders 25-30%', metricKey: 'SEGMENT_VOLUME_GROWTH',
        businessScope: 'Composite Cylinders', targetLow: 25, targetHigh: 30, targetPeriod: 'UNRESOLVED' }),
      expect.objectContaining({ sourceQuote: '3 PE Pipes 20-25%', targetLow: 20, targetHigh: 25 })
    ]));
    expect(result.status).toBe('COMPLETE');
    const unrelated = await discoverManagementGuidanceCandidates({ source: { ...source, documentKind: 'DECK' },
      sourceText: 'Market opportunity\nSEGMENT GROWTH\n1 Industry demand 11-13%',
      callLlm: async () => JSON.stringify({ claims: [] }) });
    expect(unrelated.accepted).toBe(0);
  });
});
