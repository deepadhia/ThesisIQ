/** Human review of candidate claims/outcomes; dry-run shows exact current quote and metadata. */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pool } from '../db/pool.js';
import { reviewManagementGuidanceEvidence } from '../services/management-guidance-review.service.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const inputPath = process.argv.find(arg => arg.startsWith('--input='))?.slice('--input='.length);
  if (!inputPath) {
    console.error('Usage: node backend/scripts/review-management-guidance-evidence.js --input=<review-decisions.json> [--apply]');
    process.exitCode = 1;
  } else {
    try {
      const input = JSON.parse(fs.readFileSync(path.resolve(inputPath), 'utf8'));
      const result = await reviewManagementGuidanceEvidence(input, { database: pool, apply: process.argv.includes('--apply'),
        backupDir: path.join(root, 'scratch/management-guidance-backups') });
      console.log(JSON.stringify(result, null, 2));
    } catch (err) { console.error(`[GUIDANCE REVIEW] ${err.message}`); process.exitCode = 1; }
  }
  await pool.end();
}
