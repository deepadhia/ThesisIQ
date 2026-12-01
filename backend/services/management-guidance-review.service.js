/** Explicit human-review workflow for source-backed guidance and outcome candidates. Dry-run by default. */
import fs from 'node:fs';
import path from 'node:path';

export async function reviewManagementGuidanceEvidence(input, {
  database, apply = false, backupDir = 'scratch/management-guidance-backups',
  writeBackup = (file, content) => fs.writeFileSync(file, content)
} = {}) {
  const reviewer = String(input?.reviewer || '').trim();
  const decisions = input?.decisions;
  if (!database?.connect || !reviewer || !Array.isArray(decisions) || !decisions.length || decisions.length > 100) {
    throw new Error('Reviewer and 1–100 evidence decisions are required');
  }
  const unique = new Set();
  const client = await database.connect();
  const candidates = [];
  let reviewed = 0;
  try {
    await client.query(apply ? 'BEGIN' : 'BEGIN READ ONLY');
    await client.query("SET LOCAL lock_timeout = '3s'");
    await client.query("SET LOCAL statement_timeout = '30s'");
    for (const decision of decisions) {
      const kind = decision.kind;
      if (!['CLAIM', 'EVALUATION'].includes(kind) || !['REVIEWED', 'REJECTED'].includes(decision.decision) ||
          !/^[0-9a-f]{64}$/.test(String(decision.expectedHash || ''))) throw new Error('Invalid review decision or expected hash');
      const key = `${kind}:${decision.id}`;
      if (unique.has(key)) throw new Error(`Duplicate review decision for ${key}`);
      unique.add(key);
      const sql = kind === 'CLAIM'
        ? 'SELECT * FROM management_guidance_claims WHERE id=$1'
        : `SELECT e.*,c.review_status AS claim_review_status FROM management_guidance_evaluations e
           JOIN management_guidance_claims c ON c.id=e.claim_id WHERE e.id=$1`;
      const { rows } = await client.query(sql, [decision.id]);
      const row = rows[0];
      if (!row || row.review_status !== 'CANDIDATE') throw new Error(`Candidate ${key} is missing or already decided`);
      if (kind === 'EVALUATION' && row.claim_review_status !== 'REVIEWED' && decision.decision === 'REVIEWED') {
        throw new Error(`Original claim must be reviewed before outcome ${key}`);
      }
      const hash = kind === 'CLAIM' ? row.claim_identity_sha256 : row.outcome_text_sha256;
      if (hash !== decision.expectedHash) throw new Error(`Evidence hash changed for ${key}`);
      candidates.push({ kind, id: decision.id, decision: decision.decision, hash,
        quote: kind === 'CLAIM' ? row.source_quote : row.outcome_quote,
        sourceUrl: kind === 'CLAIM' ? row.source_url : row.outcome_source_url,
        metric: row.metric_key, businessScope: row.business_scope, targetPeriod: row.target_period, current: row });
    }
    if (apply) {
      fs.mkdirSync(backupDir, { recursive: true });
      const backupFile = path.join(backupDir, `review-before-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
      writeBackup(backupFile, JSON.stringify({ savedAt: new Date().toISOString(), reviewer, candidates: candidates.map(({ current, ...item }) => ({ ...item, before: current })) }, null, 2));
      for (const candidate of candidates) {
        const table = candidate.kind === 'CLAIM' ? 'management_guidance_claims' : 'management_guidance_evaluations';
        const hashColumn = candidate.kind === 'CLAIM' ? 'claim_identity_sha256' : 'outcome_text_sha256';
        const { rowCount } = await client.query(`UPDATE ${table} SET review_status=$1,reviewed_by=$2,reviewed_at=now()
          WHERE id=$3 AND review_status='CANDIDATE' AND ${hashColumn}=$4`,
        [candidate.decision, reviewer, candidate.id, candidate.hash]);
        if (rowCount !== 1) throw new Error(`Review conflict for ${candidate.kind}:${candidate.id}`);
        reviewed++;
      }
    }
    await client.query(apply ? 'COMMIT' : 'ROLLBACK');
    return { apply, reviewer, reviewed, candidates: candidates.map(({ current, ...item }) => item) };
  } catch (err) { await client.query('ROLLBACK'); throw err; }
  finally { client.release(); }
}
