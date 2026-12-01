/** Read-only candidate discovery across completed calls/decks. Never sends alerts or writes the database. */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pool } from '../db/pool.js';
import { extractTextFromPdfUrl, documentContentHash, transcriptPdfLinkFromCover, presentationPdfLinkFromCover } from '../services/announcement.service.js';
import { runLlm } from '../services/llm.service.js';
import { discoverManagementGuidanceCandidates } from '../services/management-guidance-discovery.service.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

export async function discoverStoredManagementGuidance({ database = pool, extract = extractTextFromPdfUrl,
  callLlm = runLlm, ticker = null, limit = 1, allowSourceMismatch = false } = {}) {
  if (!ticker && limit > 20) throw new Error('All-share run is limited to 20 sources per invocation');
  const { rows } = await database.query(`SELECT id,stock_id,ticker,title,event_analysis->'digest_item'->>'kind' AS digest_kind,
    COALESCE(event_analysis->'institutional_verdict'->'source_document'->>'extracted_url',attachment_url) AS source_url,
    event_analysis->'institutional_verdict'->'source_document'->>'text_sha256' AS source_hash
    FROM corporate_announcements WHERE deep_dive_status='completed'
      AND (event_analysis->'digest_item'->>'kind' IN ('CONCALL','DECK')
        OR title ~* '(transcript|presentation|con[^[:alnum:]]*call updates)')
      AND COALESCE(event_analysis->'institutional_verdict'->'source_document'->>'source_kind','PDF')='PDF'
      AND COALESCE(event_analysis->>'foreign_filing','false')<>'true'
      AND ($1::text IS NULL OR ticker=$1)
    ORDER BY filing_date DESC NULLS LAST LIMIT $2`, [ticker, limit]);
  const report = [];
  for (const row of rows) {
    const documentKind = row.digest_kind === 'DECK' || /presentation/i.test(row.title || '') ? 'DECK' : 'CONCALL';
    const source = { stockId: row.stock_id, ticker: row.ticker, sourceAnnouncementId: row.id, sourceUrl: row.source_url, documentKind };
    try {
      let sourceText = await extract(source.sourceUrl, { allowOcr: false });
      if (!sourceText) { report.push({ ticker: row.ticker, sourceAnnouncementId: row.id, status: 'UNREADABLE' }); continue; }
      const linked = transcriptPdfLinkFromCover(sourceText) || presentationPdfLinkFromCover(sourceText);
      const sourceStatus = linked ? 'LINKED_CHILD_NEEDS_REVIEW' : row.source_hash ? 'VERDICT_HASH_MATCHED' : 'LEGACY_NO_HASH';
      if (linked) {
        source.sourceUrl = linked;
        sourceText = await extract(linked, { allowOcr: false });
        if (!sourceText) { report.push({ ticker: row.ticker, sourceAnnouncementId: row.id, status: 'LINKED_SOURCE_UNREADABLE' }); continue; }
      } else if (row.source_hash && documentContentHash(sourceText) !== row.source_hash && allowSourceMismatch) {
        // read for display only: claims are still exact-quote checked against the CURRENT text, but never offered for import
        const found = await discoverManagementGuidanceCandidates({ source, sourceText, callLlm });
        report.push({ ticker: row.ticker, sourceAnnouncementId: row.id, sourceStatus: 'SOURCE_CHANGED_NEEDS_REVIEW', ...found,
          status: found.status === 'COMPLETE' ? 'SOURCE_CHANGED_NEEDS_REVIEW' : found.status });
        continue;
      } else if (row.source_hash && documentContentHash(sourceText) !== row.source_hash) {
        report.push({ ticker: row.ticker, sourceAnnouncementId: row.id, status: 'SOURCE_MISMATCH',
          reason: 'Current PDF text does not match the completed verdict; review the source revision before importing claims' });
        continue;
      }
      report.push({ ticker: row.ticker, sourceAnnouncementId: row.id,
        sourceStatus, ...await discoverManagementGuidanceCandidates({ source, sourceText, callLlm }) });
    } catch (err) {
      report.push({ ticker: row.ticker, sourceAnnouncementId: row.id, status: 'INCOMPLETE', error: err.message });
      if (err.rateLimited) break;
    }
  }
  return { sourceCount: rows.length, complete: report.filter(item => item.status === 'COMPLETE').length,
    sources: report, importInput: { sources: report.filter(item => item.status === 'COMPLETE').flatMap(item => item.input.sources) } };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const ticker = process.argv.find(arg => arg.startsWith('--ticker='))?.slice('--ticker='.length).toUpperCase() || null;
  const all = process.argv.includes('--all');
  const rawLimit = Number(process.argv.find(arg => arg.startsWith('--limit='))?.slice('--limit='.length) || 1);
  if ((!ticker && !all) || !Number.isInteger(rawLimit) || rawLimit < 1 || rawLimit > 20) {
    console.error('Usage: node backend/scripts/discover-management-guidance.js --ticker=SYMBOL [--limit=1] or --all --limit=20');
    process.exitCode = 1;
  } else {
    try {
      const result = await discoverStoredManagementGuidance({ ticker, limit: rawLimit, allowSourceMismatch: process.argv.includes('--allow-source-mismatch') });
      const dir = path.join(root, 'scratch');
      fs.mkdirSync(dir, { recursive: true });
      const output = path.join(dir, `management-guidance-discovery-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
      fs.writeFileSync(output, JSON.stringify(result, null, 2));
      console.log(JSON.stringify({ output, sourceCount: result.sourceCount, complete: result.complete,
        candidates: result.importInput.sources.reduce((n, source) => n + source.claims.length, 0),
        statuses: result.sources.map(source => ({ ticker: source.ticker, status: source.status,
          accepted: source.accepted || 0, rejected: source.rejected || 0, error: source.error || null })) }, null, 2));
      if (result.complete !== result.sourceCount) process.exitCode = 1;
    } catch (err) { console.error(`[GUIDANCE DISCOVERY] ${err.message}`); process.exitCode = 1; }
  }
  await pool.end();
}
