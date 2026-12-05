/**
 * Records official consolidated exchange statements (NSE integrated filings, XBRL) in integrated_result_evidence. Shared by the
 * hand-run recover-integrated-results.js and the nightly reconciliation, so each new quarter's exchange-backed results arrive
 * without anyone running a command. Writes only with apply; ON CONFLICT DO NOTHING keeps reruns idempotent, and a revised
 * filing (new content hash) is kept beside the original for latestConsolidatedRevisions() to choose.
 */
import { pool as defaultPool } from '../../db/pool.js';
import { discoverNseConsolidatedFilings } from './integratedFilingDiscovery.js';
import { replayIntegratedStatement } from './integratedStatementReplay.js';

/** Abort after ms; works where AbortSignal.timeout is missing (the jsdom test environment). */
function timeoutSignal(ms) {
  const controller = new AbortController();
  setTimeout(() => controller.abort(new Error(`timed out after ${ms} ms`)), ms).unref?.();
  return controller.signal;
}

const QUARTER_ENDS = [[2, 31], [5, 30], [8, 30], [11, 31]];
// results are due within 45 days (60 for the audited year); late filers and revisions arrive for about six weeks more
const RECONCILE_WINDOW_DAYS = 100;

/** Quarter ends, oldest first, whose results can still arrive or be revised: the last ended quarter plus any within the window. */
export function expectedResultPeriods(now = new Date()) {
  const ends = [];
  for (let y = now.getUTCFullYear() - 1; y <= now.getUTCFullYear(); y++) {
    for (const [m, d] of QUARTER_ENDS) ends.push(Date.UTC(y, m, d, 23, 59, 59));
  }
  const ended = ends.filter(t => t < now.getTime());
  const last = ended.at(-1);
  return ended.filter(t => t === last || now.getTime() - t <= RECONCILE_WINDOW_DAYS * 86400000)
    .map(t => new Date(t).toISOString().slice(0, 10));
}

/**
 * The last two fiscal year-ends (31 March) whose audited annual results are due (60 days after the year ends, SEBI LODR 33(3)).
 * Guidance delivery is judged on full-year figures, so these stay recorded beside the latest quarters; already-recorded shares cost
 * one lookup each.
 */
export function deliveryYearEnds(now = new Date()) {
  const dueDays = 60;
  let year = now.getUTCFullYear();
  while (now.getTime() < Date.UTC(year, 2, 31, 23, 59, 59) + dueDays * 86400000) year--;
  return [`${year - 1}-03-31`, `${year}-03-31`];
}

export async function reconcileIntegratedResults({ database = defaultPool, periodEnd, tickers = null, apply = false,
  discover = discoverNseConsolidatedFilings, fetcher = fetch, replay = replayIntegratedStatement, log = console.log } = {}) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(periodEnd || '')) throw new Error('periodEnd must be YYYY-MM-DD');
  const { rows: stocks } = await database.query(`SELECT id, ticker, nse_symbol, bse_scrip_code FROM stocks
    WHERE category IN ('Core','Watchlist') AND ($1::text[] IS NULL OR ticker = ANY($1::text[])) ORDER BY ticker`, [tickers]);
  const summary = { periodEnd, tracked: stocks.length, sourcesValidated: 0, added: 0, replayed: 0, alreadyRecorded: 0, noConsolidatedSource: 0,
    errors: 0, ownersPat: {}, missing: [], failures: [] };
  const fail = (ticker, error, sourceUrl = null) => {
    summary.errors++;
    summary.failures.push({ ticker, ...(sourceUrl ? { sourceUrl } : {}), error: error.message });
  };
  for (const stock of stocks) {
    let filings;
    try {
      filings = await discover({ ticker: stock.ticker, alias: stock.nse_symbol, periodEnd, fetcher });
    } catch (error) {
      fail(stock.ticker, error);
      continue;
    }
    if (!filings.length) {
      summary.noConsolidatedSource++;
      summary.missing.push(stock.ticker);
      log(JSON.stringify({ ticker: stock.ticker, periodEnd, status: 'NO_CONSOLIDATED_SOURCE' }));
      continue;
    }
    for (const filing of filings) {
      try {
        const response = await fetcher(filing.xbrlUrl, { redirect: 'error', signal: timeoutSignal(15000) });
        if (!response.ok) throw new Error(`XML returned HTTP ${response.status}`);
        const statement = replay(await response.text(), filing, { alias: stock.nse_symbol, bseCode: stock.bse_scrip_code });
        summary.sourcesValidated++;
        const status = statement.quarter?.ownersPatStatus;
        if (status) summary.ownersPat[status] = (summary.ownersPat[status] || 0) + 1;
        let outcome = 'DRY_RUN';
        if (apply) {
          // the same XML read by an older replay (fewer figures) is replayed again; anything else already stored is left alone
          const { rowCount, rows } = await database.query(`INSERT INTO integrated_result_evidence
            (stock_id, period_end, source_url, content_sha256, published_at, statement)
            VALUES ($1,$2,$3,$4,$5,$6)
            ON CONFLICT (stock_id, source_url, content_sha256) DO UPDATE SET statement = EXCLUDED.statement
            WHERE COALESCE((integrated_result_evidence.statement->>'replayVersion')::int, 1) < COALESCE((EXCLUDED.statement->>'replayVersion')::int, 1)
            RETURNING (xmax = 0) AS inserted`,
          [stock.id, periodEnd, filing.xbrlUrl, statement.contentSha256, filing.broadcastAt, statement]);
          const replayed = rowCount && rows?.[0]?.inserted === false;
          outcome = !rowCount ? 'ALREADY_RECORDED' : replayed ? 'REPLAYED' : 'ADDED';
          if (!rowCount) summary.alreadyRecorded++; else if (replayed) summary.replayed++; else summary.added++;
        }
        log(JSON.stringify({ ticker: stock.ticker, status: outcome, statement }));
      } catch (error) {
        fail(stock.ticker, error, filing.xbrlUrl);
      }
    }
  }
  return summary;
}
