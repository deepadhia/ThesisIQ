/**
 * Durable multi-stage new-share onboarding bootstrap (zero AI calls):
 *   1. 8-quarter consolidated XBRL results backfill (coveragePeriods + reconcileIntegratedResults)
 *   2. Adjusted price history backfill (fetchAndStorePrice({ backfill: true }))
 *   3. Reg 31 XBRL shareholding import with --skip-conflicts safety
 *   4. Automatic guidance candidate sync to /review (CANDIDATE rows only, batched & backed up)
 *
 * Designed for crash-safe resumption on Oracle: completed stages record synced_at timestamps on
 * guidance_backfill_jobs so subsequent runs never repeat already-synced XBRL/price/ownership work.
 */
import fs from 'node:fs';
import path from 'node:path';
import { pool as defaultPool } from '../db/pool.js';
import { extractTextFromPdfUrl } from './announcement.service.js';
import { coveragePeriods } from './coverage-status.service.js';
import { syncHistoryClaimsToLedger } from './guidance-history-claim-sync.service.js';
import { fetchAndStorePrice } from './price.service.js';
import { fetchNseReg31Shareholding } from './shareholding-xbrl.service.js';
import { reconcileIntegratedResults } from './xbrl/integratedResultReconciler.js';

const SHP_FIELDS = ['promoters', 'fiis', 'diis', 'public_holding', 'others'];
const PROGRESS_COLS = [
  'xbrl_synced_at', 'xbrl_quarters', 'price_synced_at',
  'ownership_synced_at', 'ownership_quarters',
  'candidates_synced_at', 'candidates_count', 'stages'
];

export async function detectOnboardingProgressColumns(database) {
  const hasTable = (await database.query("SELECT to_regclass('public.guidance_backfill_jobs') AS t")).rows[0]?.t;
  if (!hasTable) return new Set();
  const { rows } = await database.query(
    `SELECT column_name FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'guidance_backfill_jobs' AND column_name = ANY($1)`,
    [PROGRESS_COLS]
  );
  return new Set(rows.map((r) => r.column_name));
}

/**
 * Sync NSE Reg 31 XBRL shareholding quarters without failing on minor prior-period restatement differences
 * when `skipConflicts = true` (required for autonomous onboarding of newly added shares).
 */
export async function syncReg31ShareholdingForTickers({
  database = defaultPool, tickers = null, apply = false, skipConflicts = true, limit = 8,
  fetchReg31 = (sym) => fetchNseReg31Shareholding(sym, { limit }),
  backupDir = path.resolve('scratch/shareholding-backups'),
  writeBackup = (file, content) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  },
  log = console.log
} = {}) {
  const filterTickers = Array.isArray(tickers) && tickers.length ? tickers.map((t) => String(t).toUpperCase()) : null;
  const { rows: stocks } = await database.query(
    `SELECT id, ticker, nse_symbol, COALESCE(NULLIF(screener_slug, ''), ticker) AS slug
       FROM stocks WHERE category IN ('Core', 'Watchlist') AND ($1::text[] IS NULL OR ticker = ANY($1::text[])) ORDER BY ticker`,
    [filterTickers]
  );
  if (!stocks.length) return { stocks: 0, inserted: 0, upgraded: 0, skippedConflicts: 0, failed: 0 };

  const { rows: existing } = await database.query('SELECT * FROM shareholding WHERE stock_id = ANY($1::uuid[])', [stocks.map((s) => s.id)]);
  const byKey = new Map(existing.map((r) => [`${r.stock_id}:${r.quarter}`, r]));

  const ready = [];
  let skippedConflicts = 0;
  let failed = 0;
  for (const stock of stocks) {
    try {
      const sym = String(stock.nse_symbol || stock.ticker || '').replace(/\.(NS|BO)$/i, '');
      let source = await fetchReg31(sym);
      if (!source?.rows?.length && sym !== stock.ticker) source = await fetchReg31(stock.ticker);
      const additions = [];
      const provenanceUpgrades = [];
      let stockConflicts = 0;
      for (const row of (source?.rows || [])) {
        const previous = byKey.get(`${stock.id}:${row.quarter}`);
        const rowSourceUrl = row.sourceUrl || source.sourceUrl || null;
        const rowSourceSha = row.sourceSha256 || source.sourceSha256 || null;
        if (!previous) { additions.push({ ...row, rowSourceUrl, rowSourceSha }); continue; }
        const mismatch = SHP_FIELDS.some((f) => previous[f] !== null && row[f] !== null && Math.abs(Number(previous[f]) - Number(row[f])) > 0.05);
        if (mismatch) {
          stockConflicts++;
          skippedConflicts++;
          log(`[ONBOARD SHP] ${stock.ticker} ${row.quarter}: skipped historical mismatch (${previous.promoters} vs ${row.promoters})`);
        } else if (rowSourceUrl && !String(previous.source_url || '').includes('nseindia')) {
          provenanceUpgrades.push({ id: previous.id, rowSourceUrl, rowSourceSha });
        }
      }
      if (stockConflicts && !skipConflicts) { failed++; continue; }
      ready.push({ stock, additions, provenanceUpgrades });
    } catch (err) {
      failed++;
      log(`[ONBOARD SHP] ${stock.ticker}: source read failed: ${err.message}`);
    }
  }

  const pendingAdds = ready.reduce((n, item) => n + item.additions.length, 0);
  const pendingUpgrades = ready.reduce((n, item) => n + item.provenanceUpgrades.length, 0);
  if (!apply) {
    return { apply: false, stocks: stocks.length, inserted: pendingAdds, upgraded: pendingUpgrades, skippedConflicts, failed };
  }

  if (!pendingAdds && !pendingUpgrades) {
    return { apply: true, stocks: stocks.length, inserted: 0, upgraded: 0, skippedConflicts, failed };
  }

  const backupFile = path.join(backupDir, `shareholding-onboard-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  writeBackup(backupFile, JSON.stringify(existing, null, 2));

  let inserted = 0;
  let upgraded = 0;
  const client = await database.connect();
  try {
    await client.query('BEGIN');
    for (const { stock, additions, provenanceUpgrades } of ready) {
      for (const row of additions) {
        const res = await client.query(
          `INSERT INTO shareholding (stock_id, quarter, promoters, fiis, diis, public_holding, others, source_url, source_sha256, fetched_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,NOW()) ON CONFLICT (stock_id, quarter) DO NOTHING`,
          [stock.id, row.quarter, row.promoters, row.fiis, row.diis, row.public_holding, row.others, row.rowSourceUrl, row.rowSourceSha]
        );
        inserted += res.rowCount || 0;
      }
      for (const up of provenanceUpgrades) {
        const res = await client.query(
          `UPDATE shareholding SET source_url = $1, source_sha256 = $2, fetched_at = NOW() WHERE id = $3`,
          [up.rowSourceUrl, up.rowSourceSha, up.id]
        );
        upgraded += res.rowCount || 0;
      }
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
  return { apply: true, stocks: stocks.length, inserted, upgraded, skippedConflicts, failed };
}

async function persistStageUpdate(database, cols, job, patch = {}) {
  const nextStages = { ...(job.stages || {}), ...(patch.stages || {}) };
  if (cols.has('stages')) {
    await database.query('UPDATE guidance_backfill_jobs SET stages = $2::jsonb, last_run_at = now() WHERE stock_id = $1', [job.stock_id, JSON.stringify(nextStages)]);
  }
  if (patch.xbrlOk && cols.has('xbrl_synced_at')) {
    await database.query('UPDATE guidance_backfill_jobs SET xbrl_synced_at = now(), xbrl_quarters = $2 WHERE stock_id = $1', [job.stock_id, patch.xbrlQuarters || 0]);
  }
  if (patch.priceOk && cols.has('price_synced_at')) {
    await database.query('UPDATE guidance_backfill_jobs SET price_synced_at = now() WHERE stock_id = $1', [job.stock_id]);
  }
  if (patch.ownershipOk && cols.has('ownership_synced_at')) {
    await database.query('UPDATE guidance_backfill_jobs SET ownership_synced_at = now(), ownership_quarters = $2 WHERE stock_id = $1', [job.stock_id, patch.ownershipQuarters || 0]);
  }
  if (patch.candidatesOk && cols.has('candidates_synced_at')) {
    await database.query('UPDATE guidance_backfill_jobs SET candidates_synced_at = now(), candidates_count = $2 WHERE stock_id = $1', [job.stock_id, patch.candidatesCount || 0]);
  }
  job.stages = nextStages;
}

/** Run durable, resumable deterministic bootstrap + candidate sync for pending or targeted shares. */
export async function runShareOnboardingBootstrap({
  database = defaultPool, tickers = null, apply = false, force = false, now = new Date(),
  reconcileXbrl = reconcileIntegratedResults,
  fetchPrice = fetchAndStorePrice,
  syncOwnership = syncReg31ShareholdingForTickers,
  syncCandidates = syncHistoryClaimsToLedger,
  extract = extractTextFromPdfUrl,
  log = console.log
} = {}) {
  const cols = await detectOnboardingProgressColumns(database);
  const hasJobsTable = (await database.query("SELECT to_regclass('public.guidance_backfill_jobs') AS t")).rows[0]?.t;
  if (!hasJobsTable) return [];

  const filterTickers = Array.isArray(tickers) && tickers.length ? tickers.map((t) => String(t).toUpperCase()) : null;
  const { rows: jobs } = await database.query(
    `SELECT j.* FROM guidance_backfill_jobs j JOIN stocks s ON s.id = j.stock_id
      WHERE s.category IN ('Core', 'Watchlist')
        AND ($1::text[] IS NULL OR j.ticker = ANY($1::text[]))
      ORDER BY j.ticker`,
    [filterTickers]
  );

  const periods = coveragePeriods(now, 8);
  const results = [];

  for (const job of jobs) {
    const out = { ticker: job.ticker, xbrl: null, price: null, ownership: null, candidates: null };
    const stages = typeof job.stages === 'object' && job.stages ? { ...job.stages } : {};

    // 1. 8Q XBRL consolidated results backfill
    const xbrlAlreadyDone = !force && (Boolean(job.xbrl_synced_at) || stages.xbrl?.status === 'COMPLETE');
    if (xbrlAlreadyDone) {
      out.xbrl = { ok: true, skipped: true, quarters: job.xbrl_quarters || periods.length };
    } else {
      try {
        const existingRows = (await database.query(
          'SELECT DISTINCT period_end::text AS period_end FROM integrated_result_evidence WHERE stock_id = $1',
          [job.stock_id]
        )).rows;
        const have = new Set(existingRows.map((r) => String(r.period_end).slice(0, 10)));
        const missing = periods.filter((p) => !have.has(p));
        let added = 0;
        let errors = 0;
        for (const periodEnd of missing) {
          const sum = await reconcileXbrl({ database, periodEnd, tickers: [job.ticker], apply });
          added += (sum?.added || 0) + (sum?.replayed || 0);
          errors += sum?.errors || 0;
        }
        const qCount = have.size + added;
        out.xbrl = { ok: errors === 0, quarters: qCount, queried: missing.length, added, errors };
        if (apply) {
          await persistStageUpdate(database, cols, job, {
            xbrlOk: errors === 0,
            xbrlQuarters: qCount,
            stages: { xbrl: { status: errors === 0 ? 'COMPLETE' : 'PARTIAL', quarters: qCount, updatedAt: new Date().toISOString() } }
          });
        }
      } catch (err) {
        out.xbrl = { ok: false, error: err.message };
        if (apply) {
          await persistStageUpdate(database, cols, job, { stages: { xbrl: { status: 'ERROR', error: err.message } } });
        }
        log(`[ONBOARD XBRL] ${job.ticker} failed: ${err.message}`);
      }
    }

    // 2. Price history (1Y+ via backfill: true)
    const priceAlreadyDone = !force && (Boolean(job.price_synced_at) || stages.price?.status === 'COMPLETE');
    if (priceAlreadyDone) {
      out.price = { ok: true, skipped: true };
    } else if (!apply) {
      out.price = { ok: true, dryRun: true };
    } else {
      try {
        const pr = await fetchPrice({ ticker: job.ticker, backfill: true });
        const ok = Boolean(pr?.success);
        out.price = { ok, inserted: pr?.inserted ?? 0, error: pr?.error || null };
        await persistStageUpdate(database, cols, job, {
          priceOk: ok,
          stages: { price: { status: ok ? 'COMPLETE' : 'FAILED', inserted: pr?.inserted ?? 0, updatedAt: new Date().toISOString(), error: pr?.error || null } }
        });
      } catch (err) {
        out.price = { ok: false, error: err.message };
        await persistStageUpdate(database, cols, job, { stages: { price: { status: 'ERROR', error: err.message } } });
        log(`[ONBOARD PRICE] ${job.ticker} failed: ${err.message}`);
      }
    }

    // 3. Reg 31 XBRL ownership (--skip-conflicts)
    const ownAlreadyDone = !force && (Boolean(job.ownership_synced_at) || stages.ownership?.status === 'COMPLETE');
    if (ownAlreadyDone) {
      out.ownership = { ok: true, skipped: true, quarters: job.ownership_quarters || 0 };
    } else {
      try {
        const shp = await syncOwnership({ database, tickers: [job.ticker], apply, skipConflicts: true });
        const ok = !(shp?.failed > 0 && shp?.inserted === 0 && shp?.upgraded === 0);
        const quarters = (shp?.inserted || 0) + (shp?.upgraded || 0);
        out.ownership = { ok, ...shp };
        if (apply) {
          await persistStageUpdate(database, cols, job, {
            ownershipOk: ok,
            ownershipQuarters: quarters,
            stages: { ownership: { status: ok ? 'COMPLETE' : 'PARTIAL', quarters, skippedConflicts: shp?.skippedConflicts || 0, updatedAt: new Date().toISOString() } }
          });
        }
      } catch (err) {
        out.ownership = { ok: false, error: err.message };
        if (apply) {
          await persistStageUpdate(database, cols, job, { stages: { ownership: { status: 'ERROR', error: err.message } } });
        }
        log(`[ONBOARD SHP] ${job.ticker} failed: ${err.message}`);
      }
    }

    // 4. Sync extracted call/deck guidance into /review as CANDIDATEs
    try {
      const cand = await syncCandidates({ database, tickers: [job.ticker], apply, extract });
      out.candidates = { ok: true, accepted: cand?.accepted || 0, inserted: cand?.inserted || 0 };
      if (apply) {
        await persistStageUpdate(database, cols, job, {
          candidatesOk: true,
          candidatesCount: cand?.accepted || 0,
          stages: { candidates: { status: 'COMPLETE', count: cand?.accepted || 0, inserted: cand?.inserted || 0, updatedAt: new Date().toISOString() } }
        });
      }
    } catch (err) {
      out.candidates = { ok: false, error: err.message };
      if (apply) {
        await persistStageUpdate(database, cols, job, { stages: { candidates: { status: 'ERROR', error: err.message } } });
      }
      log(`[ONBOARD CANDIDATES] ${job.ticker} failed: ${err.message}`);
    }

    results.push(out);
  }
  return results;
}

/** Persist post-read guidance candidate counts onto guidance_backfill_jobs cleanly. */
export async function recordCandidateSyncProgress({ database = defaultPool, byTicker = {}, apply = false } = {}) {
  if (!apply) return 0;
  const entries = Object.entries(byTicker || {});
  if (!entries.length) return 0;
  const cols = await detectOnboardingProgressColumns(database);
  if (!cols.has('candidates_synced_at')) return 0;
  let updated = 0;
  const nowIso = new Date().toISOString();
  for (const [ticker, rawCount] of entries) {
    const count = Number(rawCount) || 0;
    const stagePatch = JSON.stringify({ candidates: { status: 'COMPLETE', count, updatedAt: nowIso } });
    const res = cols.has('stages')
      ? await database.query(
          `UPDATE guidance_backfill_jobs
              SET candidates_synced_at = now(), candidates_count = $2, stages = COALESCE(stages, '{}'::jsonb) || $3::jsonb
            WHERE ticker = $1`,
          [ticker, count, stagePatch]
        )
      : await database.query(
          `UPDATE guidance_backfill_jobs SET candidates_synced_at = now(), candidates_count = $2 WHERE ticker = $1`,
          [ticker, count]
        );
    updated += res.rowCount || 0;
  }
  return updated;
}
