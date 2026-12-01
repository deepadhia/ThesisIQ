/** Read-only, same-run management guidance and thesis attention screen for every tracked share. */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pool } from '../db/pool.js';
import { buildPortfolioEvidenceBook, loadPortfolioEvidenceInputs } from '../services/portfolio-evidence-book.service.js';
import { buildThesisHealthReport, loadThesisHealthInputs } from '../services/thesis-health-tracker.service.js';
import { loadEarningsReactionBoard } from '../services/earnings-reaction-board.service.js';
import { buildManagementOutlookBoard, managementOutlookMarkdown } from '../services/management-outlook-board.service.js';
import { buildPortfolioGuidanceFulfilment, loadGuidanceFulfilmentInputs } from '../services/guidance-fulfilment.service.js';
import { loadGuidanceHistory } from '../services/guidance-history.service.js';
import { buildPortfolioTrajectory } from '../services/guidance-trajectory.service.js';

/**
 * Claims from offline discovery runs (scratch JSON written by discover-management-guidance.js), not imported into the ledger.
 * Every claim there already passed the exact-quote/number check against the source PDF. A partial (INCOMPLETE) read still
 * contributes its validated claims, and its coverage is shown so an absent guide is not read as "no guidance".
 */
export function loadDiscoveryResults(discoveryDir) {
  const byTicker = {};
  if (!discoveryDir) return byTicker;
  const dir = path.resolve(discoveryDir);
  const files = new Set();
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    if (name.endsWith('.json') && name.startsWith('management-guidance-discovery-')) files.add(full);
    if (name.endsWith('.log')) {
      const match = /"output":\s*"([^"]+)"/.exec(fs.readFileSync(full, 'utf8'));
      if (match) files.add(JSON.parse(`"${match[1]}"`));
    }
  }
  // file names carry an ISO timestamp: a later run for a ticker (a re-read) replaces that ticker's earlier one
  const seenIn = {};
  for (const file of [...files].sort()) {
    if (!fs.existsSync(file)) continue;
    const result = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const source of result.sources || []) {
      if (seenIn[source.ticker] !== file) { byTicker[source.ticker] = { discovered: [], coverage: [] }; seenIn[source.ticker] = file; }
      const slot = byTicker[source.ticker];
      const src = source.input?.sources?.[0] || {};
      slot.coverage.push({ status: source.status || source.sourceStatus || 'UNKNOWN', url: src.sourceUrl || null, kind: src.documentKind || null,
        accepted: source.accepted || 0, rejected: source.rejected || 0, error: source.error || source.reason || null });
      for (const claim of src.claims || []) slot.discovered.push({ ...claim, sourceUrl: src.sourceUrl, sourceAnnouncementId: src.sourceAnnouncementId, coverage: source.status });
    }
  }
  return byTicker;
}

export async function reportManagementOutlookBoard({ database = pool, output = 'reports/thesis_board', discoveryDir = null } = {}) {
  const asOf = new Date().toISOString();
  const [evidenceInputs, healthInputs, fulfilmentInputs, reactions] = await Promise.all([
    loadPortfolioEvidenceInputs(database), loadThesisHealthInputs(database), loadGuidanceFulfilmentInputs(database, { asOf }),
    loadEarningsReactionBoard(database).then(report => report.stocks || []).catch(err => {
      console.warn(`[MANAGEMENT OUTLOOK] Market reaction unavailable: ${err.message}`);
      return [];
    })
  ]);
  const evidence = buildPortfolioEvidenceBook(evidenceInputs);
  const health = buildThesisHealthReport({ ...healthInputs, reactions });
  const discovery = loadDiscoveryResults(discoveryDir);
  for (const [ticker, slot] of Object.entries(fulfilmentInputs.byTicker)) {
    if (discovery[ticker]) Object.assign(slot, { discovered: discovery[ticker].discovered, discoveryCoverage: discovery[ticker].coverage });
  }
  const fulfilment = buildPortfolioGuidanceFulfilment({ byTicker: fulfilmentInputs.byTicker, asOf });
  const board = buildManagementOutlookBoard({ evidence, health, fulfilment, generatedAt: asOf });
  // 2-year guidance trajectory and delivery record (absent until the history tables exist)
  const hasHistory = (await database.query("SELECT to_regclass('public.guidance_history_documents') AS t")).rows[0]?.t;
  board.trajectory = hasHistory ? buildPortfolioTrajectory({ ...(await loadGuidanceHistory(database)), asOf }) : [];
  const dir = path.resolve(output);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'management-outlook-board.json'), JSON.stringify(board, null, 2));
  fs.writeFileSync(path.join(dir, 'management-outlook-board.md'), managementOutlookMarkdown(board));
  return board;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const discoveryDir = process.argv.find(arg => arg.startsWith('--discovery-dir='))?.slice('--discovery-dir='.length) || null;
    const board = await reportManagementOutlookBoard({ discoveryDir });
    console.log(`Management outlook: ${board.stocks.length} tracked shares; ${board.stocks.filter(row => row.highFundamentalScreen).length} provisional strong result screens; ${board.stocks.filter(row => row.highConvictionReady).length} reviewed combined evidence sets; ${board.stocks.filter(row => row.attention === 'RETHINK_RECORDED_THESIS').length} recorded rethink flags.`);
    const counts = {};
    for (const row of board.stocks) { const v = row.guidanceFulfilment?.verdict || 'NOT_LOADED'; counts[v] = (counts[v] || 0) + 1; }
    console.log(`Guidance fulfilment: ${JSON.stringify(counts)}`);
  } catch (err) { console.error(`[MANAGEMENT OUTLOOK] ${err.message}`); process.exitCode = 1; }
  finally { await pool.end(); }
}
