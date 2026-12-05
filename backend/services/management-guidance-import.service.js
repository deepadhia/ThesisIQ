/** Audited import of source-anchored guidance candidates. Dry-run by default; never confers review status. */
import fs from 'node:fs';
import path from 'node:path';
import { prepareManagementGuidanceClaim, prepareManagementGuidanceEvaluation } from './management-guidance-ledger.service.js';

const MAX_SOURCES = 100;
const MAX_CLAIMS = 500;
const dateOnly = value => value instanceof Date ? value.toISOString().slice(0, 10) : value;

async function validateRevisionLink(client, claim, filingDate) {
  const { rows: [previous] } = await client.query(`SELECT c.*,a.filing_date
    FROM management_guidance_claims c JOIN corporate_announcements a ON a.id=c.source_announcement_id
      AND a.stock_id=c.stock_id AND a.ticker=c.ticker
    WHERE c.id=$1 AND c.review_status <> 'REJECTED'
      AND COALESCE(a.event_analysis->>'foreign_filing','false') <> 'true'`, [claim.supersedesClaimId]);
  if (!previous || !(Date.parse(previous.filing_date) < Date.parse(filingDate))) {
    throw new Error('The predecessor must come from an earlier filing');
  }
  if (previous.stock_id !== claim.stockId || previous.ticker !== claim.ticker ||
      previous.metric_key !== claim.metricKey || previous.business_scope !== claim.businessScope ||
      previous.accounting_scope !== claim.accountingScope || previous.unit !== claim.unit ||
      previous.target_period !== claim.targetPeriod || dateOnly(previous.target_period_end) !== claim.targetPeriodEnd) {
    throw new Error('The predecessor must match issuer, metric, scope, unit and target period');
  }

  const { rows: [existing] } = await client.query(`SELECT supersedes_claim_id FROM management_guidance_claims
    WHERE claim_identity_sha256=$1`, [claim.claimIdentitySha256]);
  if (existing && existing.supersedes_claim_id !== claim.supersedesClaimId) {
    throw new Error('The existing claim has a different predecessor and needs evidence review');
  }
}

export async function importManagementGuidanceCandidates(input, {
  database, extract, apply = false, backupDir = 'scratch/management-guidance-backups',
  writeBackup = (file, content) => fs.writeFileSync(file, content)
} = {}) {
  if (!database?.connect || typeof extract !== 'function') throw new Error('Database and source extractor are required');
  if (!Array.isArray(input?.sources) || input.sources.length > MAX_SOURCES ||
      input.sources.reduce((n, source) => n + (source.claims?.length || 0), 0) > MAX_CLAIMS) {
    throw new Error('Expected a bounded sources[] list with at most 100 sources and 500 claims');
  }
  const client = await database.connect();
  const candidates = [], rejections = [];
  let inserted = 0;
  try {
    await client.query(apply ? 'BEGIN' : 'BEGIN READ ONLY');
    await client.query("SET LOCAL lock_timeout = '3s'");
    await client.query("SET LOCAL statement_timeout = '60s'");
    const { rows: tables } = await client.query("SELECT to_regclass('public.management_guidance_claims') AS claims");
    if (!tables[0]?.claims) throw new Error('Management guidance ledger migration is not applied');
    for (const source of input.sources) {
      const { rows } = await client.query(`SELECT id,stock_id,ticker,filing_date FROM corporate_announcements WHERE id=$1
        AND COALESCE(event_analysis->>'foreign_filing','false') <> 'true'`, [source.sourceAnnouncementId]);
      const filing = rows[0];
      if (!filing || filing.stock_id !== source.stockId || filing.ticker !== String(source.ticker || '').toUpperCase()) {
        throw new Error(`Source filing, ticker or stock mismatch for ${source.sourceAnnouncementId}`);
      }
      const sourceText = await extract(source.sourceUrl, { allowOcr: false });
      if (!sourceText) throw new Error(`Source unreadable for ${source.sourceAnnouncementId}`);
      for (const candidate of source.claims || []) {
        try {
          const claim = prepareManagementGuidanceClaim({ ...candidate, ...source, sourceText });
          if (claim.supersedesClaimId) await validateRevisionLink(client, claim, filing.filing_date);
          candidates.push({ ...claim, reviewStatus: 'CANDIDATE' });
        } catch (err) {
          rejections.push({ sourceAnnouncementId: source.sourceAnnouncementId, quote: candidate.sourceQuote || null, reason: err.message });
        }
      }
    }
    if (apply && rejections.length) throw new Error(`${rejections.length} claim(s) failed source validation; no candidates were imported`);
    if (apply && candidates.length) {
      const ids = [...new Set(candidates.map(c => c.sourceAnnouncementId))];
      const { rows: before } = await client.query('SELECT * FROM management_guidance_claims WHERE source_announcement_id=ANY($1::uuid[])', [ids]);
      fs.mkdirSync(backupDir, { recursive: true });
      const backupFile = path.join(backupDir, `guidance-before-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
      writeBackup(backupFile, JSON.stringify({ savedAt: new Date().toISOString(), sourceIds: ids, existingClaims: before }, null, 2));
      for (const c of candidates) {
        const { rows } = await client.query(`INSERT INTO management_guidance_claims
          (stock_id,ticker,source_announcement_id,source_text_sha256,source_url,source_quote,source_offset,speaker_role,
           metric_key,business_scope,accounting_scope,target_period,target_period_end,unit,target_low,target_high,
           comparison,modality,supersedes_claim_id,claim_identity_sha256,review_status)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,'CANDIDATE')
          ON CONFLICT (claim_identity_sha256) DO NOTHING RETURNING id`,
        [c.stockId,c.ticker,c.sourceAnnouncementId,c.sourceTextSha256,c.sourceUrl,c.sourceQuote,c.sourceOffset,c.speakerRole,
          c.metricKey,c.businessScope,c.accountingScope,c.targetPeriod,c.targetPeriodEnd,c.unit,c.targetLow,c.targetHigh,
          c.comparison,c.modality,c.supersedesClaimId,c.claimIdentitySha256]);
        inserted += rows.length;
        if (!rows.length && c.supersedesClaimId) {
          const { rows: [existing] } = await client.query(`SELECT supersedes_claim_id FROM management_guidance_claims
            WHERE claim_identity_sha256=$1`, [c.claimIdentitySha256]);
          if (existing?.supersedes_claim_id !== c.supersedesClaimId) throw new Error('Concurrent revision link conflict');
        }
      }
    }
    await client.query(apply ? 'COMMIT' : 'ROLLBACK');
    return { apply, accepted: candidates.length, rejected: rejections.length, inserted, candidates, rejections };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/** Import verified-source outcome candidates, never automatic credibility verdicts. */
export async function importManagementGuidanceEvaluations(input, {
  database, extract, apply = false, backupDir = 'scratch/management-guidance-backups',
  writeBackup = (file, content) => fs.writeFileSync(file, content)
} = {}) {
  if (!database?.connect || typeof extract !== 'function') throw new Error('Database and source extractor are required');
  if (!Array.isArray(input?.evaluations) || input.evaluations.length > MAX_CLAIMS) throw new Error('Expected at most 500 evaluations');
  const client = await database.connect();
  const candidates = [], rejections = [];
  let inserted = 0;
  try {
    await client.query(apply ? 'BEGIN' : 'BEGIN READ ONLY');
    await client.query("SET LOCAL lock_timeout = '3s'");
    await client.query("SET LOCAL statement_timeout = '60s'");
    const { rows: tables } = await client.query("SELECT to_regclass('public.management_guidance_evaluations') AS evaluations");
    if (!tables[0]?.evaluations) throw new Error('Management guidance ledger migration is not applied');
    for (const entry of input.evaluations) {
      const { rows: found } = await client.query('SELECT *, target_period_end::text AS target_period_end FROM management_guidance_claims WHERE id=$1', [entry.claimId]);
      const row = found[0];
      if (!row || row.review_status !== 'REVIEWED' || !row.reviewed_by || !row.reviewed_at) throw new Error(`Reviewed original claim required for ${entry.claimId}`);
      const { rows: filings } = await client.query('SELECT id,stock_id,ticker FROM corporate_announcements WHERE id=$1', [entry.sourceAnnouncementId]);
      const filing = filings[0];
      if (!filing || filing.stock_id !== row.stock_id || filing.ticker !== row.ticker || filing.id === row.source_announcement_id) {
        throw new Error(`Separate outcome filing, ticker or stock mismatch for ${entry.sourceAnnouncementId}`);
      }
      const sourceText = await extract(entry.sourceUrl, { allowOcr: false });
      if (!sourceText) throw new Error(`Outcome source unreadable for ${entry.sourceAnnouncementId}`);
      const claim = { sourceAnnouncementId: row.source_announcement_id, modality: row.modality, speakerRole: row.speaker_role,
        metricKey: row.metric_key, businessScope: row.business_scope, accountingScope: row.accounting_scope,
        targetPeriod: row.target_period, targetPeriodEnd: dateOnly(row.target_period_end), unit: row.unit,
        comparison: row.comparison, targetLow: row.target_low, targetHigh: row.target_high };
      try {
        const outcome = prepareManagementGuidanceEvaluation(claim, { ...entry, sourceText });
        candidates.push({ claimId: row.id, ...outcome, reviewStatus: 'CANDIDATE' });
      } catch (err) {
        rejections.push({ claimId: entry.claimId, sourceAnnouncementId: entry.sourceAnnouncementId, reason: err.message });
      }
    }
    if (apply && rejections.length) throw new Error(`${rejections.length} outcome(s) failed source validation; no evaluations were imported`);
    if (apply && candidates.length) {
      const ids = [...new Set(candidates.map(c => c.claimId))];
      const { rows: before } = await client.query('SELECT * FROM management_guidance_evaluations WHERE claim_id=ANY($1::uuid[])', [ids]);
      fs.mkdirSync(backupDir, { recursive: true });
      const backupFile = path.join(backupDir, `outcomes-before-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
      writeBackup(backupFile, JSON.stringify({ savedAt: new Date().toISOString(), claimIds: ids, existingEvaluations: before }, null, 2));
      for (const c of candidates) {
        const { rows } = await client.query(`INSERT INTO management_guidance_evaluations
          (claim_id,outcome_announcement_id,outcome_source_url,outcome_text_sha256,outcome_quote,outcome_offset,
           metric_key,business_scope,accounting_scope,target_period,period_end,unit,observed_value,verdict,reason,review_status)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,'CANDIDATE')
          ON CONFLICT (claim_id,outcome_announcement_id,outcome_text_sha256) DO NOTHING RETURNING id`,
        [c.claimId,c.sourceAnnouncementId,c.sourceUrl,c.outcomeTextSha256,c.sourceQuote,c.sourceOffset,
          c.metricKey,c.businessScope,c.accountingScope,c.targetPeriod,c.periodEnd,c.unit,c.value,c.verdict,c.reason]);
        inserted += rows.length;
      }
    }
    await client.query(apply ? 'COMMIT' : 'ROLLBACK');
    return { apply, accepted: candidates.length, rejected: rejections.length, inserted, candidates, rejections };
  } catch (err) { await client.query('ROLLBACK'); throw err; }
  finally { client.release(); }
}
