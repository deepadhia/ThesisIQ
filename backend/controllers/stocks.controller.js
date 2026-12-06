import { fetchAndStorePrice } from "../services/price.service.js";
import { fetchAndStoreFinancials } from "../services/financials.service.js";
import { pool } from "../db/pool.js";
import { syncAnnouncementsForTicker } from "../services/announcement.service.js";
import { resetBoardCache } from "../services/dashboard.service.js";
import { requiredWindowDays } from "../services/guidance-history.service.js";
import { currentSyntheses } from "../services/synthesis-freshness.service.js";

/**
 * POST /api/stocks/refresh-screener-data
 * Body: { stock_id: string, ticker: string, screener_slug?: string }
 * Runs live price fetch then Screener financials in one request (same work as two separate calls).
 */
export async function refreshScreenerDataHandler(req, res) {
  try {
    const { stock_id, ticker, screener_slug } = req.body ?? {};
    if (!stock_id || !ticker) {
      return res.status(400).json({
        ok: false,
        error: "stock_id and ticker are required",
      });
    }
    const t = String(ticker).trim().toUpperCase();
    const sid = String(stock_id);
    const slug = screener_slug ? String(screener_slug).trim() : t;

    const priceResult = await fetchAndStorePrice({ ticker: t, backfill: false });
    const financialsResult = await fetchAndStoreFinancials({
      stock_id: sid,
      ticker: t,
      screener_slug: slug,
    });

    const ok = Boolean(priceResult.success && financialsResult.success);
    return res.json({
      ok,
      price: priceResult,
      financials: financialsResult,
    });
  } catch (err) {
    console.error("refresh-screener-data error:", err);
    return res.status(500).json({
      ok: false,
      error: err instanceof Error ? err.message : "Unknown error",
    });
  }
}

/**
 * POST /api/stocks/scan-announcements
 * Triggers the corporate announcement scanner.
 */
import { scan } from "../scripts/scan-announcements.js";
export async function scanAnnouncementsHandler(_req, res) {
  try {
    // Run scan in background to avoid Render/LoadBalancer timeouts (usually 30s)
    // The first run (30-day catch-up) can take minutes.
    scan().catch(err => console.error("Background scan error:", err));
    
    res.json({ 
      ok: true, 
      message: "Scan initiated in background. Check Telegram for alerts." 
    });
  } catch (err) {
    console.error("scan-announcements error:", err);
    res.status(500).json({
      ok: false,
      error: err instanceof Error ? err.message : "Unknown error",
    });
  }
}

/**
 * Persist a new stock and enqueue its durable guidance/history onboarding job inside the same SQL transaction.
 * Never triggers multi-service network fetches on the HTTP request thread.
 */
export async function createStockWithBackfill({ database = pool, payload = {}, now = new Date() } = {}) {
  const {
    company_name, ticker, sector, category, buy_price,
    investment_thesis, screener_slug, bse_scrip_code, nse_symbol, next_results_date, profileConfig
  } = payload;
  const cleanName = String(company_name || '').trim();
  const normalizedTicker = String(ticker || '').trim().toUpperCase();
  if (!cleanName || !normalizedTicker) {
    throw new Error('company_name and ticker are required');
  }
  const normalizedCategory = category || 'Watchlist';
  const client = await database.connect();
  let insertedStock;
  let backfillJob = null;
  try {
    await client.query('BEGIN');
    const result = await client.query(
      `INSERT INTO stocks (company_name, ticker, sector, category, buy_price, investment_thesis, screener_slug, bse_scrip_code, nse_symbol, next_results_date)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *`,
      [
        cleanName, normalizedTicker, sector || null, normalizedCategory,
        buy_price || null, investment_thesis || null, screener_slug || normalizedTicker,
        bse_scrip_code || null, nse_symbol || normalizedTicker, next_results_date || null
      ]
    );
    insertedStock = result.rows[0];

    if (profileConfig) {
      await client.query(
        `INSERT INTO stock_tracking_profiles (stock_id, config) VALUES ($1, $2)
           ON CONFLICT (stock_id) DO UPDATE SET config = EXCLUDED.config`,
        [insertedStock.id, profileConfig]
      );
      const trackingDirectives = typeof profileConfig.tracking_directives === 'string' ? profileConfig.tracking_directives : null;
      const metricKeys = Array.isArray(profileConfig.metrics) ? profileConfig.metrics.filter((m) => m.key).map((m) => m.key) : null;
      if (trackingDirectives || metricKeys) {
        await client.query(
          `UPDATE stocks SET tracking_directives = COALESCE($1, tracking_directives), metric_keys = COALESCE($2, metric_keys) WHERE id = $3`,
          [trackingDirectives, metricKeys ? JSON.stringify(metricKeys) : null, insertedStock.id]
        );
      }
    }

    const hasJobsTable = (await client.query("SELECT to_regclass('public.guidance_backfill_jobs') AS t")).rows[0]?.t;
    if (hasJobsTable && ['Core', 'Watchlist'].includes(normalizedCategory)) {
      const windowDays = requiredWindowDays(now);
      const jobRes = await client.query(
        `INSERT INTO guidance_backfill_jobs (stock_id, ticker, status, window_days)
           VALUES ($1, $2, 'PENDING', $3)
           ON CONFLICT (stock_id) DO NOTHING RETURNING *`,
        [insertedStock.id, normalizedTicker, windowDays]
      );
      backfillJob = jobRes.rows[0] || null;
    }

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }

  resetBoardCache();
  return { stock: insertedStock, backfillJob };
}

/**
 * POST /api/stocks
 * Creates a stock and atomically enqueues its durable Oracle onboarding job (zero synchronous upstream fetches).
 */
export async function createStockHandler(req, res) {
  try {
    const cleanName = String(req.body?.company_name || '').trim();
    const cleanTicker = String(req.body?.ticker || '').trim();
    if (!cleanName || !cleanTicker) {
      return res.status(400).json({ ok: false, error: 'company_name and ticker are required' });
    }
    const { stock, backfillJob } = await createStockWithBackfill({ database: pool, payload: req.body });
    return res.json({ ok: true, stock, backfillJob });
  } catch (err) {
    console.error('create-stock error:', err);
    return res.status(500).json({
      ok: false,
      error: err instanceof Error ? err.message : 'Unknown error',
      hint: err?.code === '23505' ? 'Stock ticker already exists in the portfolio.' : undefined
    });
  }
}

/**
 * GET /api/stocks/:id/announcements
 * Fetches processed corporate announcements for a specific stock.
 */
export async function getAnnouncementsHandler(req, res) {
  try {
    const { id } = req.params;
    if (!id) {
      return res.status(400).json({ ok: false, error: "stock id is required" });
    }

    // First find the ticker to support old records or ticker-based lookup
    const stockRes = await pool.query("SELECT ticker FROM stocks WHERE id = $1", [id]);
    const ticker = stockRes.rows[0]?.ticker;

    // Deduplicate by title_hash and exclude XBRL filings unless they are results (exclude heavy raw_text for egress efficiency)
    const result = await pool.query(
      `SELECT DISTINCT ON (title_hash) 
         id, stock_id, ticker, title, title_hash, summary, priority, impact, 
         processed_at, is_earnings_release, attachment_url, filing_date, 
         source_type, deep_dive_status, event_analysis
       FROM corporate_announcements 
       WHERE (stock_id = $1 OR ticker = $2)
       AND (
         (title NOT ILIKE '%XBRL%' AND summary NOT ILIKE '%XBRL%')
         OR title ILIKE '%Results%'
         OR summary ILIKE '%Results%'
         OR is_earnings_release = true
       )
       ORDER BY title_hash, filing_date DESC 
       LIMIT 100`,
      [id, ticker]
    );

    // Re-sort by filing_date since DISTINCT ON requires sorting by the distinct column first
    const sorted = result.rows.sort((a, b) => 
      new Date(b.filing_date || b.processed_at).getTime() - 
      new Date(a.filing_date || a.processed_at).getTime()
    );

    return res.json({
      ok: true,
      announcements: sorted
    });
  } catch (err) {
    console.error("get-announcements error:", err);
    return res.status(500).json({
      ok: false,
      error: err instanceof Error ? err.message : "Unknown error",
    });
  }
}

/**
 * POST /api/stocks/:id/refresh-announcements
 * Manually triggers a fresh sync of NSE/BSE announcements for the given stock.
 */
export async function refreshAnnouncementsHandler(req, res) {
  try {
    const { id } = req.params;
    
    // 1. Get ticker
    const stockRes = await pool.query("SELECT ticker FROM stocks WHERE id = $1", [id]);
    if (stockRes.rows.length === 0) {
      return res.status(404).json({ ok: false, error: "Stock not found" });
    }
    const { ticker } = stockRes.rows[0];

    // 2. Trigger Sync (Lookback 30 days for quick refresh)
    const results = await syncAnnouncementsForTicker(id, ticker, 30);

    return res.json({
      ok: true,
      message: `Sync completed for ${ticker}`,
      results
    });
  } catch (err) {
    console.error("Refresh announcements error:", err);
    return res.status(500).json({ ok: false, error: err.message });
  }
}

/**
 * GET /api/stocks/:id/syntheses
 * Returns the 4 Institutional Synthesis Reports + quarterly filing verdicts for a stock.
 */
export async function getSynthesesHandler(req, res) {
  try {
    const { id } = req.params;

    const stockRes = await pool.query("SELECT ticker FROM stocks WHERE id = $1", [id]);
    if (stockRes.rows.length === 0) {
      return res.status(404).json({ ok: false, error: "Stock not found" });
    }
    const { ticker } = stockRes.rows[0];

    // 1. Fetch 4 Multi-Quarter Synthesis Reports
    const { rows: syntheses } = await pool.query(
      `SELECT prompt_name, prompt_title, report_content, updated_at 
       FROM stock_syntheses WHERE stock_id = $1 ORDER BY prompt_name`,
      [id]
    );
    const {rows: verifiedSources} = await pool.query(
      `SELECT raw_ai_output->'source_filing'->>'announcement_id' AS source_id
       FROM quarterly_snapshots
       WHERE stock_id = $1
         AND raw_ai_output->'verified_financials'->>'isFinancialResult' = 'true'
       ORDER BY COALESCE((substring(quarter from 'FY([0-9]{2})')::integer * 100
                + substring(quarter from 'Q([1-4])')::integer), 0) DESC, created_at DESC
       LIMIT 1`, [id]
    );
    const freshSyntheses = currentSyntheses(syntheses, verifiedSources[0]?.source_id);

    // 2. Fetch Quarterly Filing Deep-Dive Verdicts
    const { rows: quarterlyVerdicts } = await pool.query(
      `SELECT id, title, filing_date, attachment_url, event_analysis 
       FROM corporate_announcements 
       WHERE stock_id = $1 AND deep_dive_status = 'completed'
         AND COALESCE(event_analysis->>'foreign_filing', 'false') <> 'true'
       ORDER BY filing_date DESC`,
      [id]
    );

    return res.json({
      ok: true,
      ticker,
      syntheses: freshSyntheses,
      reportsPending: freshSyntheses.length < syntheses.length,
      quarterlyVerdicts
    });
  } catch (err) {
    console.error("Get syntheses error:", err);
    return res.status(500).json({ ok: false, error: err.message });
  }
}
