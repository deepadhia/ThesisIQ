/**
 * Import paceable FIRM guidance claims from complete PDF CALL/DECK extractions into
 * management_guidance_claims as CANDIDATE rows via the validated, backed-up ledger importer.
 * Dry-run by default; pass --apply to insert rows, optional --ticker=SYM1,SYM2.
 */
import { pool } from '../db/pool.js';
import { syncHistoryClaimsToLedger } from '../services/guidance-history-claim-sync.service.js';

async function main() {
  const apply = process.argv.includes('--apply');
  const tickerArg = process.argv.find((a) => a.startsWith('--ticker='))?.slice('--ticker='.length);
  const tickers = tickerArg ? tickerArg.toUpperCase().split(',') : null;
  try {
    const result = await syncHistoryClaimsToLedger({ database: pool, tickers, apply });
    console.log(JSON.stringify({
      mode: apply ? 'apply' : 'dry-run',
      sources: result.sources,
      claims: result.claims,
      accepted: result.accepted,
      rejected: result.rejected,
      inserted: result.inserted,
      rejections: result.rejections
    }));
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
