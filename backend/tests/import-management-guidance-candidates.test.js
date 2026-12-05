import { describe, expect, it, vi } from 'vitest';
import { importManagementGuidanceCandidates, importManagementGuidanceEvaluations } from '../services/management-guidance-import.service.js';

const stockId = '00000000-0000-0000-0000-000000000001';
const filingId = '00000000-0000-0000-0000-000000000002';
const input = { sources: [{ stockId, ticker: 'AAA', sourceAnnouncementId: filingId,
  sourceUrl: 'https://exchange.example/call.pdf', claims: [{ sourceQuote: 'We target consolidated revenue growth of at least 20% for FY27.',
    speakerRole: 'MANAGEMENT', metricKey: 'REVENUE_GROWTH', businessScope: 'GROUP', accountingScope: 'CONSOLIDATED',
    targetPeriod: 'FY27', targetPeriodEnd: '2027-03-31', unit: 'PCT', targetLow: 20, comparison: 'AT_LEAST', modality: 'FIRM' }] }] };
const text = 'Management: We target consolidated revenue growth of at least 20% for FY27. Analyst: Thank you.';
const db = () => {
  const queries = [];
  const client = { query: vi.fn(async (sql, params) => {
    queries.push({ sql, params });
    if (sql.includes('to_regclass')) return { rows: [{ claims: 'management_guidance_claims', evaluations: 'management_guidance_evaluations' }] };
    if (sql.includes('FROM corporate_announcements')) return { rows: [{ id: filingId, stock_id: stockId, ticker: 'AAA', filing_date: '2026-08-11' }] };
    if (sql.includes('INSERT INTO management_guidance_claims')) return { rows: [{ id: 'new' }] };
    return { rows: [] };
  }), release: vi.fn() };
  return { client, queries, connect: vi.fn(async () => client) };
};

describe('management guidance candidate import', () => {
  it('validates exact source quotes but does not write in the default dry run', async () => {
    const database = db();
    const result = await importManagementGuidanceCandidates(input, { database, extract: async () => text });
    expect(result).toMatchObject({ accepted: 1, rejected: 0, inserted: 0, apply: false });
    expect(database.queries.some(q => q.sql.includes('INSERT INTO management_guidance_claims'))).toBe(false);
    expect(result.candidates[0].reviewStatus).toBe('CANDIDATE');
  });

  it('rejects a claim attached to another ticker or an absent source quote', async () => {
    const database = db();
    const wrongTicker = { sources: [{ ...input.sources[0], ticker: 'BBB' }] };
    await expect(importManagementGuidanceCandidates(wrongTicker, { database, extract: async () => text })).rejects.toThrow(/ticker|stock/i);
    const absent = { sources: [{ ...input.sources[0], claims: [{ ...input.sources[0].claims[0], sourceQuote: 'Management promised 50% profit growth next year.' }] }] };
    const result = await importManagementGuidanceCandidates(absent, { database: db(), extract: async () => text });
    expect(result).toMatchObject({ accepted: 0, rejected: 1 });
  });

  it('inserts only candidates idempotently inside a transaction after a backup', async () => {
    const database = db();
    const writeBackup = vi.fn();
    const result = await importManagementGuidanceCandidates(input, { database, extract: async () => text, apply: true, writeBackup });
    expect(result).toMatchObject({ accepted: 1, inserted: 1, apply: true });
    expect(writeBackup).toHaveBeenCalledOnce();
    const insert = database.queries.find(q => q.sql.includes('INSERT INTO management_guidance_claims'));
    expect(insert.sql).toContain('ON CONFLICT (claim_identity_sha256) DO NOTHING');
    expect(insert.sql).toContain("'CANDIDATE'");
    expect(database.queries.map(q => q.sql.trim())).toContain('COMMIT');
  });

  it('links an earlier comparable claim and rejects different measures, periods or later filings', async () => {
    const previousId = '00000000-0000-0000-0000-000000000003';
    const previous = { ticker: 'AAA', stock_id: stockId, filing_date: '2026-05-15', metric_key: 'REVENUE_GROWTH',
      business_scope: 'GROUP', accounting_scope: 'CONSOLIDATED', unit: 'PCT', target_period: 'FY27', target_period_end: '2027-03-31' };
    const linked = { sources: [{ ...input.sources[0], claims: [{ ...input.sources[0].claims[0], supersedesClaimId: previousId }] }] };
    const run = async (changes = {}, existing = null) => {
      const database = db();
      const query = database.client.query;
      database.client.query = vi.fn(async (sql, params) => {
        if (sql.includes('SELECT c.*,a.filing_date')) return { rows: [{ ...previous, ...changes }] };
        if (sql.includes('WHERE claim_identity_sha256=$1')) return { rows: existing ? [existing] : [] };
        return query(sql, params);
      });
      return importManagementGuidanceCandidates(linked, { database, extract: async () => text });
    };
    expect((await run()).candidates[0].supersedesClaimId).toBe(previousId);
    expect((await run({ metric_key: 'VOLUME_GROWTH' })).rejections[0].reason).toMatch(/metric/);
    expect((await run({ target_period_end: '2027-09-30' })).rejections[0].reason).toMatch(/target period/);
    expect((await run({ filing_date: '2026-08-12' })).rejections[0].reason).toMatch(/earlier filing/);
    expect((await run({}, { supersedes_claim_id: null })).rejections[0].reason).toMatch(/different predecessor/);
  });
});

describe('management guidance outcome import', () => {
  const outcomeId = '00000000-0000-0000-0000-000000000003';
  const claim = { id: '00000000-0000-0000-0000-000000000004', source_announcement_id: filingId, ticker: 'AAA', stock_id: stockId,
    review_status: 'REVIEWED', reviewed_by: 'analyst', reviewed_at: '2027-04-01', speaker_role: 'MANAGEMENT',
    metric_key: 'REVENUE_GROWTH', business_scope: 'GROUP', accounting_scope: 'CONSOLIDATED', target_period: 'FY27',
    target_period_end: '2027-03-31', unit: 'PCT', comparison: 'AT_LEAST', target_low: 20, modality: 'FIRM' };
  const outcomeInput = { evaluations: [{ claimId: claim.id, sourceAnnouncementId: outcomeId,
    sourceUrl: 'https://exchange.example/results.pdf', sourceQuote: 'Consolidated revenue growth for FY27 was 22% as reported in the annual results.',
    metricKey: 'REVENUE_GROWTH', businessScope: 'GROUP', accountingScope: 'CONSOLIDATED', targetPeriod: 'FY27',
    periodEnd: '2027-03-31', unit: 'PCT', value: 22 }] };
  const outcomeText = 'Consolidated revenue growth for FY27 was 22% as reported in the annual results.';
  const outcomeDb = () => {
    const database = db();
    const original = database.client.query;
    database.client.query = vi.fn(async (sql, params) => {
      if (sql.includes('FROM management_guidance_claims WHERE id=')) return { rows: [claim] };
      if (sql.includes('FROM corporate_announcements')) return { rows: [{ id: outcomeId, stock_id: stockId, ticker: 'AAA' }] };
      if (sql.includes('INSERT INTO management_guidance_evaluations')) { database.queries.push({ sql, params }); return { rows: [{ id: 'new' }] }; }
      return original(sql, params);
    });
    return database;
  };

  it('requires a separate issuer filing and keeps outcome evaluations unreviewed', async () => {
    const database = outcomeDb();
    const result = await importManagementGuidanceEvaluations(outcomeInput, { database, extract: async () => outcomeText });
    expect(result).toMatchObject({ accepted: 1, rejected: 0, inserted: 0, apply: false });
    expect(result.candidates[0]).toMatchObject({ verdict: 'MET', reviewStatus: 'CANDIDATE' });
    expect(database.queries.some(q => q.sql.includes('INSERT INTO management_guidance_evaluations'))).toBe(false);
    const invalid = await importManagementGuidanceEvaluations({ evaluations: [{ ...outcomeInput.evaluations[0], sourceAnnouncementId: filingId }] },
      { database: outcomeDb(), extract: async () => outcomeText });
    expect(invalid).toMatchObject({ accepted: 0, rejected: 1, inserted: 0 });
    expect(invalid.rejections[0].reason).toMatch(/separate outcome filing/i);
  });

  it('backs up existing outcomes and inserts an idempotent candidate when explicitly applied', async () => {
    const database = outcomeDb();
    const writeBackup = vi.fn();
    const result = await importManagementGuidanceEvaluations(outcomeInput, { database, extract: async () => outcomeText,
      apply: true, writeBackup });
    expect(result).toMatchObject({ accepted: 1, inserted: 1, apply: true });
    expect(writeBackup).toHaveBeenCalledOnce();
    const insert = database.queries.find(q => q.sql.includes('INSERT INTO management_guidance_evaluations'));
    expect(insert.sql).toContain('ON CONFLICT (claim_id,outcome_announcement_id,outcome_text_sha256) DO NOTHING');
    expect(insert.sql).toContain("'CANDIDATE'");
  });
});
