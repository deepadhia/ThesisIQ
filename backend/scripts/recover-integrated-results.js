/**
 * Discover and validate official exchange statements. Writes require an explicit --apply.
 * Usage: node backend/scripts/recover-integrated-results.js (--period=YYYY-MM-DD | --latest) (--ticker=SYMBOL | --watchlist) [--apply]
 * --latest reconciles the quarters whose results can still arrive (the nightly reconciliation runs the same thing).
 */
import { pool } from '../db/pool.js';
import { expectedResultPeriods, reconcileIntegratedResults } from '../services/xbrl/integratedResultReconciler.js';

async function run() {
  const args = process.argv.slice(2);
  const ticker = args.find(arg => arg.startsWith('--ticker='))?.slice(9);
  const periodEnd = args.find(arg => arg.startsWith('--period='))?.slice(9);
  const latest = args.includes('--latest');
  const apply = args.includes('--apply');
  if ((!latest && !/^\d{4}-\d{2}-\d{2}$/.test(periodEnd || '')) || (latest && periodEnd) ||
      (!ticker && !args.includes('--watchlist')) || (ticker && args.includes('--watchlist'))) {
    throw new Error('Provide --period=YYYY-MM-DD or --latest, and either --ticker=SYMBOL or --watchlist');
  }
  if (apply) {
    const { rows } = await pool.query("SELECT to_regclass('public.integrated_result_evidence') AS table_name");
    if (!rows[0]?.table_name) throw new Error('Apply the integrated result evidence migration first');
  }
  for (const period of latest ? expectedResultPeriods(new Date()) : [periodEnd]) {
    const summary = await reconcileIntegratedResults({ database: pool, periodEnd: period, tickers: ticker ? [ticker] : null, apply });
    if (!summary.tracked) throw new Error('No tracked stocks match the request');
    for (const failure of summary.failures) console.error(JSON.stringify(failure));
    if (summary.errors) process.exitCode = 1;
    console.log(JSON.stringify(summary));
  }
}

try { await run(); }
catch (error) { console.error(error.message); process.exitCode = 1; }
finally { await pool.end(); }
