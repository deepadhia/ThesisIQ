/** Read-only pilot: validate annotated claims against the extracted text of their actual issuer filing. */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractTextFromPdfUrl } from '../services/announcement.service.js';
import { prepareManagementGuidanceClaim, judgeManagementGuidance } from '../services/management-guidance-ledger.service.js';

export async function runManagementGuidancePilot(input, { extract = extractTextFromPdfUrl } = {}) {
  if (!Array.isArray(input?.sources)) throw new Error('Pilot input requires sources[]');
  const report = [];
  for (const source of input.sources) {
    const sourceText = await extract(source.sourceUrl, { allowOcr: false });
    if (!sourceText) {
      report.push({ ticker: source.ticker, sourceUrl: source.sourceUrl, status: 'UNREADABLE', claims: [] });
      continue;
    }
    const claims = [];
    for (const candidate of source.claims || []) {
      try {
        const claim = prepareManagementGuidanceClaim({ ...source, ...candidate, sourceText });
        claims.push({ status: 'GROUNDED', claim, currentJudgement: judgeManagementGuidance(claim, null) });
      } catch (err) {
        claims.push({ status: 'REJECTED', sourceQuote: candidate.sourceQuote || null, reason: err.message });
      }
    }
    report.push({ ticker: source.ticker, sourceUrl: source.sourceUrl, sourceChars: sourceText.length, claims });
  }
  return report;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const inputPath = process.argv.find(arg => arg.startsWith('--input='))?.slice('--input='.length);
  if (!inputPath) throw new Error('Usage: node backend/scripts/pilot-management-guidance-ledger.js --input=<json-file>');
  const input = JSON.parse(fs.readFileSync(path.resolve(inputPath), 'utf8'));
  runManagementGuidancePilot(input).then(report => {
    console.log(JSON.stringify(report, null, 2));
    if (report.some(source => source.status === 'UNREADABLE' || source.claims.some(claim => claim.status === 'REJECTED'))) process.exitCode = 1;
  }).catch(err => { console.error(`Pilot failed: ${err.message}`); process.exitCode = 1; });
}
