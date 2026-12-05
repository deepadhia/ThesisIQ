/**
 * 🌙 NIGHTLY RECONCILIATION & THESIS WATCHDOG RUNNER
 * 
 * Scheduled to run every night (e.g., 23:00 IST / 17:30 UTC).
 * 
 * Responsibilities:
 * 1. Daily Price Sync: Refreshes latest closing prices for all stocks in the database.
 * 2. Asynchronous Filing Reconciler: Ingests transcripts/presentations filed days after results.
 * 3. XBRL Financial Reconciler: Updates missing financial metrics in `xbrl_quarterly_metrics`.
 * 4. Material Event & Multi-Year Catalyst Detector: Captures AGM announcements & order wins with 2-year impact.
 * 5. Idempotent Morning Digest: Compiles and dispatches clean, deduplicated Telegram morning alerts.
 */

import { pool } from "../db/pool.js";
import { writeLog } from "../services/logger.service.js";
import { fetchAndStorePrice } from "../services/price.service.js";
import { getAllStocks } from "../services/stocks.service.js";
import { downloadTranscriptsPipeline } from "../services/transcripts.service.js";
import { scan } from "./scan-announcements.js";
import { generatePortfolioThesisBoard } from "./generate-portfolio-thesis-board.js";
import { sendTelegramMessage } from "../services/telegram.service.js";
import { evaluateAndDispatchDislocationAlerts } from "../services/valuation-dislocation-watchdog.service.js";
import { syncDynamicMarketHolidays } from "../services/market-holidays.service.js";
import { deliveryYearEnds, expectedResultPeriods, reconcileIntegratedResults } from "../services/xbrl/integratedResultReconciler.js";
import { resolveCoveredDeadLetters } from "../services/dead-letter-resolution.service.js";
import crypto from "crypto";

// Table to guarantee strict idempotency across nightly/morning runs
async function ensureAlertTrackingTable() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS reconciliation_alerts_sent (
      id SERIAL PRIMARY KEY,
      alert_hash VARCHAR(64) UNIQUE NOT NULL,
      ticker VARCHAR(20) NOT NULL,
      alert_type VARCHAR(50) NOT NULL,
      summary TEXT NOT NULL,
      sent_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
    );
  `);
}

export async function runNightlyReconciliation({ isDryRun = false } = {}) {
  const startTime = Date.now();
  console.log("==========================================================================");
  console.log(`=== 🌙 EXECUTING NIGHTLY RECONCILIATION & DATA REPAIR RUNNER ===`);
  console.log(`=== Mode: ${isDryRun ? "DRY RUN (No Telegram Alerts)" : "LIVE PRODUCTION"} ===`);
  console.log("==========================================================================\n");

  await ensureAlertTrackingTable();
  const summaryReport = {
    pricesRefreshed: 0,
    priceErrors: 0,
    newFilingsIngested: 0,
    announcementsScanned: 0,
    newAlerts: []
  };

  // ──────────────────────────────────────────────────────────────────────────
  // STEP 1: Daily Price Refresh & Sync
  // ──────────────────────────────────────────────────────────────────────────
  console.log("--- 📈 Step 1: Refreshing Daily Closing Prices ---");
  try {
    const stocks = await getAllStocks();
    console.log(`Found ${stocks.length} portfolio & watchlist stocks to refresh prices.`);

    for (const stock of stocks) {
      try {
        await new Promise((r) => setTimeout(r, 600)); // Respect rate limits
        const res = await fetchAndStorePrice({ ticker: stock.ticker, backfill: false });
        if (res.success) {
          summaryReport.pricesRefreshed++;
        } else {
          summaryReport.priceErrors++;
          console.warn(`[WARN] Price fetch failed for ${stock.ticker}: ${res.error}`);
        }
      } catch (err) {
        summaryReport.priceErrors++;
        console.error(`[ERROR] Price error for ${stock.ticker}: ${err.message}`);
      }
    }
    console.log(`✅ Prices refreshed: ${summaryReport.pricesRefreshed}/${stocks.length} (Errors: ${summaryReport.priceErrors})\n`);
  } catch (err) {
    console.error("[FATAL] Step 1 Price Refresh failed:", err.message);
  }

  // ──────────────────────────────────────────────────────────────────────────
  // STEP 2: Asynchronous Late Filings & Transcripts Reconciliation
  // (Catches transcripts filed 6+ days after initial results board meetings)
  // ──────────────────────────────────────────────────────────────────────────
  console.log("--- 📑 Step 2: Reconciling Missing Filings & Late Transcripts ---");
  try {
    const universeStocks = await pool.query(
      "SELECT ticker FROM stocks WHERE category IN ('Core', 'Watchlist') OR category IS NULL ORDER BY ticker"
    );
    const symbols = universeStocks.rows.map(r => r.ticker);

    const pipeRes = await downloadTranscriptsPipeline({
      window: "3q",
      symbols,
      useWatchlist: false,
      onlyMissing: true,
      uploadAfterDownload: false
    });

    if (pipeRes.downloadedSymbols && pipeRes.downloadedSymbols.length > 0) {
      console.log(`⚡ Ingested new late filings for symbols: ${pipeRes.downloadedSymbols.join(", ")}`);
      summaryReport.newFilingsIngested = pipeRes.downloadedSymbols.length;

      const todayIst = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
      for (const sym of pipeRes.downloadedSymbols) {
        summaryReport.newAlerts.push({
          ticker: sym,
          type: "LATE_FILING_RECONCILED",
          key: `${sym}_LATE_FILING_${todayIst}`,
          text: `📑 Ingested newly filed Concall Transcript / Presentation for **${sym}** (${todayIst})`
        });
      }
    } else {
      console.log("✅ All quarters fully covered; no missing transcripts or presentations.");
    }
  } catch (err) {
    console.error("[ERROR] Step 2 Transcript Reconciliation failed:", err.message);
  }

  // ──────────────────────────────────────────────────────────────────────────
  // STEP 3: Corporate Announcement & AGM Catalyst Scanner
  // (Captures 2-year revenue impact disclosures, capex, and order wins)
  // ──────────────────────────────────────────────────────────────────────────
  console.log("\n--- 📢 Step 3: Scanning Corporate Announcements & AGM Disclosures ---");
  try {
    const scanRes = await scan({ isDryRun }); // Ingest and persist events in DB unless nightly is in dry-run
    summaryReport.announcementsScanned = scanRes.newAnnouncements || 0;
    console.log(`✅ Scanned announcements. New filings detected: ${summaryReport.announcementsScanned}`);
  } catch (err) {
    console.error("[ERROR] Step 3 Announcement scan failed:", err.message);
  }

  // ──────────────────────────────────────────────────────────────────────────
  // STEP 3b: Official exchange results (XBRL) for the quarters whose results can still arrive, and the last two fiscal year-ends (guidance
  // delivery is judged on full-year figures). Evidence only, no alerts; idempotent, so a share already recorded costs one lookup.
  // ──────────────────────────────────────────────────────────────────────────
  console.log("\n--- 🧾 Step 3b: Recording Exchange XBRL Results for the Latest Quarters and Year-Ends ---");
  for (const periodEnd of [...new Set([...deliveryYearEnds(new Date()), ...expectedResultPeriods(new Date())])]) {
    try {
      const xbrl = await reconcileIntegratedResults({ database: pool, periodEnd, apply: !isDryRun, log: () => {} });
      summaryReport.xbrlResults = [...(summaryReport.xbrlResults || []), { periodEnd, added: xbrl.added, missing: xbrl.missing.length, errors: xbrl.errors }];
      console.log(`✅ ${periodEnd}: ${xbrl.sourcesValidated}/${xbrl.tracked} shares have validated exchange results (${xbrl.added} new); ` +
        `not filed yet: ${xbrl.missing.join(", ") || "none"}${xbrl.errors ? `; errors: ${xbrl.failures.map(f => `${f.ticker} ${f.error}`).join("; ")}` : ""}`);
    } catch (err) {
      console.error(`[ERROR] Step 3b Exchange XBRL results for ${periodEnd} failed:`, err.message);
    }
  }

  // ──────────────────────────────────────────────────────────────────────────
  // STEP 3c: Close dead letters whose content was delivered by another filing (needs_review rows otherwise stay forever;
  // 2026-12-05 replay found six, the oldest from 14 October). The uncovered ones stay for the self-audit's DEAD_LETTER_REVIEW.
  // ──────────────────────────────────────────────────────────────────────────
  console.log("\n--- 📭 Step 3c: Closing Dead Letters Covered by a Delivered Filing ---");
  try {
    const deadLetters = await resolveCoveredDeadLetters({ apply: !isDryRun, log: line => console.log(`   ${line}`) });
    summaryReport.deadLetters = { examined: deadLetters.examined, closed: deadLetters.closed.length, open: deadLetters.open.map(r => r.ticker) };
    console.log(`✅ ${deadLetters.examined} dead letter(s): ${deadLetters.closed.length} ${isDryRun ? "would be closed" : "closed"} as covered; ` +
      `still in review: ${deadLetters.open.map(r => `${r.ticker} "${r.title}"`).join("; ") || "none"}`);
  } catch (err) {
    console.error("[ERROR] Step 3c Dead-letter closing failed:", err.message);
  }

  // ──────────────────────────────────────────────────────────────────────────
  // STEP 4: Check for Verified Multi-Year Growth Catalysts & Material Order Wins
  // ──────────────────────────────────────────────────────────────────────────
  console.log("\n--- 🔍 Step 4: Auditing Verified Multi-Year Growth Catalysts & Order Wins ---");
  try {
    const recentEvents = await pool.query(`
      SELECT ca.id, ca.ticker, ca.title, ca.summary, ca.filing_category, ca.filing_date, ca.attachment_url, ca.impact
      FROM corporate_announcements ca
      WHERE ca.filing_date >= NOW() - INTERVAL '48 hours'
        AND ca.priority = 'HIGH'
        AND ca.impact IN ('POSITIVE', 'NEGATIVE')
        AND ca.title NOT ILIKE '%shareholders meeting%'
        AND ca.title NOT ILIKE '%record date%'
        AND ca.title NOT ILIKE '%newspaper publication%'
        AND ca.title NOT ILIKE '%loss of share%'
        AND ca.title NOT ILIKE '%trading window%'
        AND (
          ca.filing_category IN ('ORDER_WIN', 'CAPEX_COMMISSIONING', 'SCHEME_OF_ARRANGEMENT', 'REGULATORY_ACTION', 'CREDIT_EVENT')
          OR (ca.title ILIKE '%order win%' OR ca.title ILIKE '%contract award%' OR ca.title ILIKE '%commercial operation%')
        )
      ORDER BY ca.filing_date DESC
    `);

    for (const ev of recentEvents.rows) {
      const icon = ev.impact === 'NEGATIVE' ? '⚠️' : '🚀';
      summaryReport.newAlerts.push({
        id: ev.id,
        ticker: ev.ticker,
        type: "MATERIAL_GROWTH_CATALYST",
        key: `${ev.id}_${ev.ticker}`,
        text: `${icon} *${ev.ticker}* | ${ev.title}\n   ${ev.summary ? `_${ev.summary.substring(0, 180)}..._` : ""}`
      });
    }
  } catch (err) {
    console.error("[ERROR] Step 4 Multi-Year Catalyst Audit failed:", err.message);
  }

  // ──────────────────────────────────────────────────────────────────────────
  // STEP 5: Update Portfolio Thesis State Board
  // ──────────────────────────────────────────────────────────────────────────
  console.log("\n--- 📊 Step 5: Updating Portfolio Thesis State Board ---");
  try {
    await generatePortfolioThesisBoard();
    console.log("✅ Portfolio Thesis State Board synchronized with latest market & operational data.");
  } catch (err) {
    console.error("[ERROR] Step 5 Portfolio Thesis State Board update failed:", err.message);
  }

  // ──────────────────────────────────────────────────────────────────────────
  // STEP 5b: Asymmetric Valuation Dislocation Watchdog (HBL/Time Techno Alert with 7-Day Cooldown)
  // ──────────────────────────────────────────────────────────────────────────
  console.log("\n--- 🎯 Step 5b: Auditing Asymmetric Valuation Dislocations (7-Day Anti-Spam Cooldown) ---");
  try {
    const dislocationRes = await evaluateAndDispatchDislocationAlerts({
      pool,
      isDryRun
    });
    console.log(`✅ Valuation Dislocation Watchdog: ${dislocationRes.alertsDispatched} dispatched, ${dislocationRes.alertsSuppressed} suppressed under 7-day cooldown.`);
  } catch (err) {
    console.error("[ERROR] Step 5b Valuation Dislocation Watchdog failed:", err.message);
  }

  // ──────────────────────────────────────────────────────────────────────────
  // STEP 5c: Dynamic Market Holiday Calendar Sync (NSE Live Sync)
  // ──────────────────────────────────────────────────────────────────────────
  console.log("\n--- 📅 Step 5c: Syncing Dynamic Market Holiday Calendar (NSE API) ---");
  try {
    const holidaySync = await syncDynamicMarketHolidays(pool);
    console.log(`✅ Market Holidays Synced: ${holidaySync.source} (${holidaySync.count} total active holidays loaded).`);
  } catch (err) {
    console.warn(`[WARN] Step 5c Market Holiday sync failed: ${err.message}`);
  }


  // ──────────────────────────────────────────────────────────────────────────
  // STEP 6: Idempotent Morning Alert Compilation & Dispatch
  // ──────────────────────────────────────────────────────────────────────────
  console.log("\n--- 📬 Step 6: Generating Idempotent Morning Digest ---");
  let dispatchedCount = 0;
  const pendingMorningDigest = [];

  for (const alert of summaryReport.newAlerts) {
    const hashInput = alert.key || (alert.id ? `${alert.id}_${alert.ticker}_${alert.type}` : `${alert.ticker}_${alert.type}_${alert.text}`);
    const hash = crypto.createHash("sha256")
      .update(hashInput)
      .digest("hex");

    // Check if this exact alert was already dispatched previously
    const check = await pool.query("SELECT id FROM reconciliation_alerts_sent WHERE alert_hash = $1", [hash]);
    if (check.rows.length === 0) {
      // New unsent alert (attach hash for post-delivery persistence)
      pendingMorningDigest.push({ ...alert, hash });
    }
  }

  console.log(`Found ${pendingMorningDigest.length} fresh deduplicated alerts (Filtered ${summaryReport.newAlerts.length - pendingMorningDigest.length} duplicates).`);

  // Deliver up to 10 alerts in the digest
  const toDeliver = pendingMorningDigest.slice(0, 10);

  if (toDeliver.length > 0) {
    if (!isDryRun) {
      const dateStr = new Date().toLocaleDateString("en-IN", {
        timeZone: "Asia/Kolkata",
        day: "numeric",
        month: "short",
        year: "numeric"
      });

      let msg = `🌅 *MORNING THESIS RECONCILIATION DIGEST*\n`;
      msg += `📅 *Date:* ${dateStr}\n`;
      msg += `──────────────────────────────\n`;
      msg += `📊 *Nightly Summary:*\n`;
      msg += `• Prices Synced: ${summaryReport.pricesRefreshed}\n`;
      msg += `• Filings Reconciled: ${summaryReport.newFilingsIngested}\n`;
      msg += `• Verified Catalysts: ${toDeliver.length}\n`;
      msg += `──────────────────────────────\n\n`;

      for (const item of toDeliver) {
        msg += `${item.text}\n\n`;
      }

      msg += `──────────────────────────────\n`;
      msg += `_ThesisIQ Automated Nightly Governance_`;

      try {
        await sendTelegramMessage(msg);
        console.log("✅ Sent Morning Reconciliation Digest to Telegram.");

        // Invariant I1: Mark alerts as sent in DB ONLY after successful Telegram delivery
        for (const item of toDeliver) {
          await pool.query(
            "INSERT INTO reconciliation_alerts_sent (alert_hash, ticker, alert_type, summary) VALUES ($1, $2, $3, $4) ON CONFLICT (alert_hash) DO NOTHING",
            [item.hash, item.ticker, item.type, item.text]
          );
          dispatchedCount++;
        }
      } catch (err) {
        console.warn("[WARN] Could not send Telegram digest:", err.message);
        // Do NOT commit to reconciliation_alerts_sent if delivery failed (Invariant I2 / I3)
      }
    } else {
      console.log(`[DRY RUN] Would send ${toDeliver.length} morning digest alerts to Telegram.`);
      dispatchedCount = toDeliver.length;
    }
  }

  const durationSec = ((Date.now() - startTime) / 1000).toFixed(1);
  console.log(`\n==========================================================================`);
  console.log(`=== ✅ NIGHTLY RECONCILIATION COMPLETED IN ${durationSec}s ===`);
  console.log(`==========================================================================\n`);

  return {
    success: true,
    durationSec,
    ...summaryReport,
    dispatchedAlerts: dispatchedCount
  };
}

// Execute directly when run as CLI script
if (process.argv[1] && (process.argv[1].replace(/\\/g, "/").endsWith("run-nightly-reconciliation.js") || process.argv[1].includes("run-nightly-reconciliation"))) {
  const isDryRun = process.argv.includes("--dry-run");
  runNightlyReconciliation({ isDryRun })
    .then(() => pool.end())
    .catch((err) => {
      console.error(err);
      pool.end();
      process.exit(1);
    });
}
