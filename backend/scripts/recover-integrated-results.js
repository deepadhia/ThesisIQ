/** Discover and validate official exchange statements. Writes require an explicit --apply. */
import { pool } from '../db/pool.js';
import { discoverNseConsolidatedFilings } from '../services/xbrl/integratedFilingDiscovery.js';
import { replayIntegratedStatement } from '../services/xbrl/integratedStatementReplay.js';

async function run() {
  const args = process.argv.slice(2);
  const ticker = args.find(arg => arg.startsWith('--ticker='))?.slice(9);
  const periodEnd = args.find(arg => arg.startsWith('--period='))?.slice(9);
  const apply = args.includes('--apply');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(periodEnd || '') ||
      (!ticker && !args.includes('--watchlist')) || (ticker && args.includes('--watchlist'))) {
    throw new Error('Provide --period=YYYY-MM-DD and either --ticker=SYMBOL or --watchlist');
  }
  if (apply) {
    const { rows } = await pool.query("SELECT to_regclass('public.integrated_result_evidence') AS table_name");
    if (!rows[0]?.table_name) throw new Error('Apply the integrated result evidence migration first');
  }
  const { rows: stocks } = await pool.query(`SELECT id, ticker, nse_symbol, bse_scrip_code FROM stocks
    WHERE category IN ('Core','Watchlist') AND ($1::text IS NULL OR ticker = $1) ORDER BY ticker`, [ticker || null]);
  if (!stocks.length) throw new Error('No tracked stocks match the request');
  const summary = { tracked: stocks.length, sourcesValidated: 0, noConsolidatedSource: 0, errors: 0, ownersPat: {} };
  for (const stock of stocks) {
    try {
      const filings = await discoverNseConsolidatedFilings({ ticker: stock.ticker, alias: stock.nse_symbol, periodEnd });
      if (!filings.length) {
        summary.noConsolidatedSource++;
        console.log(JSON.stringify({ ticker: stock.ticker, periodEnd, status: 'NO_CONSOLIDATED_SOURCE' }));
      }
      for (const filing of filings) {
        try {
          const response = await fetch(filing.xbrlUrl, { redirect: 'error', signal: AbortSignal.timeout(15000) });
          if (!response.ok) throw new Error(`XML returned HTTP ${response.status}`);
          const statement = replayIntegratedStatement(await response.text(), filing, { alias: stock.nse_symbol, bseCode: stock.bse_scrip_code });
          summary.sourcesValidated++;
          const status = statement.quarter.ownersPatStatus;
          summary.ownersPat[status] = (summary.ownersPat[status] || 0) + 1;
          const inserted = apply ? (await pool.query(`INSERT INTO integrated_result_evidence
            (stock_id, period_end, source_url, content_sha256, published_at, statement)
            VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`,
          [stock.id, periodEnd, filing.xbrlUrl, statement.contentSha256, filing.broadcastAt, statement])).rowCount : 0;
          console.log(JSON.stringify({ ticker: stock.ticker, status: apply ? (inserted ? 'ADDED' : 'ALREADY_RECORDED') : 'DRY_RUN', statement }));
        } catch (error) {
          summary.errors++;
          console.error(JSON.stringify({ ticker: stock.ticker, sourceUrl: filing.xbrlUrl, error: error.message }));
          process.exitCode = 1;
        }
      }
    } catch (error) {
      summary.errors++;
      console.error(JSON.stringify({ ticker: stock.ticker, error: error.message }));
      process.exitCode = 1;
    }
  }
  console.log(JSON.stringify({ periodEnd, ...summary }));
}

try { await run(); }
catch (error) { console.error(error.message); process.exitCode = 1; }
finally { await pool.end(); }
