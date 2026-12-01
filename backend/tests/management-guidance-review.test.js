import { describe, expect, it, vi } from 'vitest';
import { reviewManagementGuidanceEvidence } from '../services/management-guidance-review.service.js';

const claim = { id: 'c1', review_status: 'CANDIDATE', claim_identity_sha256: 'a'.repeat(64), source_quote: 'We target 20% growth.', source_url: 'https://exchange.example/call.pdf' };
const input = { reviewer: 'analyst', decisions: [{ kind: 'CLAIM', id: 'c1', decision: 'REVIEWED', expectedHash: claim.claim_identity_sha256 }] };
const fakeDb = () => {
  const queries = [];
  const client = { query: vi.fn(async (sql, params) => {
    queries.push({ sql, params });
    if (sql.includes('FROM management_guidance_claims WHERE id=')) return { rows: [claim] };
    if (sql.includes('UPDATE management_guidance_claims')) return { rowCount: 1, rows: [{ id: 'c1' }] };
    return { rows: [] };
  }), release: vi.fn() };
  return { connect: async () => client, queries };
};

describe('management guidance evidence review', () => {
  it('shows the exact candidate and makes no database update by default', async () => {
    const database = fakeDb();
    const report = await reviewManagementGuidanceEvidence(input, { database });
    expect(report).toMatchObject({ apply: false, reviewed: 0, candidates: [expect.objectContaining({ quote: claim.source_quote })] });
    expect(database.queries.some(q => q.sql.includes('UPDATE management_guidance_claims'))).toBe(false);
  });

  it('rejects a stale identity hash and never blesses a changed claim', async () => {
    await expect(reviewManagementGuidanceEvidence({ ...input, decisions: [{ ...input.decisions[0], expectedHash: 'b'.repeat(64) }] },
      { database: fakeDb() })).rejects.toThrow(/hash|changed/i);
  });

  it('backs up the candidate and marks reviewed only after explicit apply', async () => {
    const database = fakeDb();
    const writeBackup = vi.fn();
    const report = await reviewManagementGuidanceEvidence(input, { database, apply: true, writeBackup });
    expect(report).toMatchObject({ apply: true, reviewed: 1 });
    expect(writeBackup).toHaveBeenCalledOnce();
    expect(database.queries.find(q => q.sql.includes('UPDATE management_guidance_claims')).sql).toContain("review_status='CANDIDATE'");
    expect(database.queries.map(q => q.sql.trim())).toContain('COMMIT');
  });
});
