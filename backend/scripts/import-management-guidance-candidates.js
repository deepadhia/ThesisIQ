/** Generic source-quote candidate import. Dry-run by default; --apply stores unreviewed candidates only. */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pool } from '../db/pool.js';
import { extractTextFromPdfUrl } from '../services/announcement.service.js';
import { importManagementGuidanceCandidates } from '../services/management-guidance-import.service.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const inputPath = process.argv.find(arg => arg.startsWith('--input='))?.slice('--input='.length);
  if (!inputPath) {
    console.error('Usage: node backend/scripts/import-management-guidance-candidates.js --input=<reviewed-input.json> [--apply]');
    process.exitCode = 1;
  } else {
    try {
      const document = JSON.parse(fs.readFileSync(path.resolve(inputPath), 'utf8'));
      const input = document.importInput || document;
      const result = await importManagementGuidanceCandidates(input, { database: pool, extract: extractTextFromPdfUrl,
        apply: process.argv.includes('--apply'), backupDir: path.join(root, 'scratch/management-guidance-backups') });
      console.log(JSON.stringify({ apply: result.apply, accepted: result.accepted, rejected: result.rejected, inserted: result.inserted,
        candidates: result.candidates.map(c => ({ ticker: c.ticker, sourceAnnouncementId: c.sourceAnnouncementId,
          metric: c.metricKey, scope: c.businessScope, period: c.targetPeriod, modality: c.modality, reviewStatus: c.reviewStatus })),
        rejections: result.rejections }, null, 2));
      if (result.rejected) process.exitCode = 1;
    } catch (err) { console.error(`[GUIDANCE IMPORT] ${err.message}`); process.exitCode = 1; }
  }
  await pool.end();
}
