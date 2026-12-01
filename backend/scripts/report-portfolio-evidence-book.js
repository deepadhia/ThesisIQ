/** Read-only, source-linked per-share results, guidance, commentary and initiative report. */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pool } from '../db/pool.js';
import { buildPortfolioEvidenceBook, loadPortfolioEvidenceInputs, portfolioEvidenceMarkdown } from '../services/portfolio-evidence-book.service.js';

export async function reportPortfolioEvidenceBook({ database = pool, output = 'reports/thesis_board' } = {}) {
  const inputs = await loadPortfolioEvidenceInputs(database);
  const report = buildPortfolioEvidenceBook(inputs);
  const dir = path.resolve(output);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'portfolio-evidence-book.json'), JSON.stringify(report, null, 2));
  fs.writeFileSync(path.join(dir, 'portfolio-evidence-book.md'), portfolioEvidenceMarkdown(report));
  return report;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const arg = process.argv.find(a => a.startsWith('--output='));
  reportPortfolioEvidenceBook({ output: arg ? arg.slice('--output='.length) : 'reports/thesis_board' })
    .then(report => console.log(`Evidence book: ${report.stocks.length} tracked shares; ${report.stocks.filter(row => row.ownership.status === 'COMPARABLE').length} current adjacent-quarter ownership comparisons.`))
    .catch(err => { console.error(`Evidence book failed: ${err.message}`); process.exitCode = 1; })
    .finally(() => pool.end());
}
