/**
 * Closes dead letters (needs_review) whose content was delivered by another filing of the same stock; lists the rest.
 * Dry run by default; the weekday nightly reconciliation runs the same step with writes.
 *
 *   node --env-file=.env.local backend/scripts/resolve-dead-letters.js            # dry run
 *   node --env-file=.env.local backend/scripts/resolve-dead-letters.js --apply    # writes
 */
import { pool } from '../db/pool.js';
import { resolveCoveredDeadLetters } from '../services/dead-letter-resolution.service.js';

const apply = process.argv.includes('--apply');
try {
  const result = await resolveCoveredDeadLetters({ apply });
  console.log(`\n${result.examined} dead letter(s): ${result.closed.length} ${apply ? 'closed' : 'would close'}, ${result.open.length} still need review.`);
  for (const r of result.open) console.log(` - open: ${r.ticker} "${r.title}" (${r.kind || 'kind unknown'}): ${String(r.error || '').slice(0, 120)}`);
  if (!apply && result.closed.length) console.log('\n(dry run: pass --apply to write)');
} finally {
  await pool.end();
}
