/**
 * CLI runner for Phase 3 read-only full-quarter shadow replay.
 * Usage: node --env-file=.env.local backend/scripts/replay-full-quarter.js [--since=YYYY-MM-DD] [--until=YYYY-MM-DD] [--tickers=A,B]
 */
import { pool } from '../db/pool.js';
import { runFullQuarterShadowReplay } from '../services/full-quarter-replay.service.js';

const arg = (name) => process.argv.find((a) => a.startsWith(`--${name}=`))?.split('=').slice(1).join('=');

async function main() {
  const until = arg('until') || new Date().toISOString().slice(0, 10);
  const untilMs = Date.parse(`${until}T00:00:00Z`);
  const defaultSince = new Date(untilMs - 95 * 86400000).toISOString().slice(0, 10);
  const since = arg('since') || defaultSince;
  const tickers = arg('tickers')?.split(',').map((t) => t.trim().toUpperCase()).filter(Boolean) || null;

  const report = await runFullQuarterShadowReplay({ database: pool, since, until, tickers });
  console.log(JSON.stringify(report, null, 2));
  await pool.end();
  if (!report.pass) {
    process.exitCode = 1;
  }
}

main().catch(async (err) => {
  console.error('replay-full-quarter failed:', err);
  try { await pool.end(); } catch {}
  process.exit(1);
});
