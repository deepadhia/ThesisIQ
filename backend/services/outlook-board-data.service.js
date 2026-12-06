/**
 * Assembles the management outlook board (evidence book + thesis health + guidance fulfilment + 2-year trajectory) from the
 * database. Read-only. Shared by the report script and the dashboard API so both always compute the same thing.
 */
import { buildPortfolioEvidenceBook, loadPortfolioEvidenceInputs } from './portfolio-evidence-book.service.js';
import { buildThesisHealthReport, loadThesisHealthInputs } from './thesis-health-tracker.service.js';
import { loadEarningsReactionBoard } from './earnings-reaction-board.service.js';
import { buildManagementOutlookBoard } from './management-outlook-board.service.js';
import { buildPortfolioGuidanceFulfilment, loadGuidanceFulfilmentInputs } from './guidance-fulfilment.service.js';
import { loadGuidanceHistory } from './guidance-history.service.js';
import { buildPortfolioTrajectory } from './guidance-trajectory.service.js';
import { operatingInsightRows } from './operating-insights.service.js';

/**
 * @param {object} database pg pool
 * @param {{asOf?: string, discovery?: Record<string, {discovered: object[], coverage: object[]}>, log?: Function}} [opts]
 */
export async function assembleOutlookBoard(database, { asOf = new Date().toISOString(), discovery = {}, log = console.warn } = {}) {
  const [evidenceInputs, healthInputs, fulfilmentInputs, reactions] = await Promise.all([
    loadPortfolioEvidenceInputs(database), loadThesisHealthInputs(database), loadGuidanceFulfilmentInputs(database, { asOf }),
    loadEarningsReactionBoard(database, { now: new Date(asOf) }).then(report => report.stocks || []).catch(err => {
      log(`[MANAGEMENT OUTLOOK] Market reaction unavailable: ${err.message}`);
      return [];
    })
  ]);
  const evidence = buildPortfolioEvidenceBook({ ...evidenceInputs, generatedAt: asOf });
  const health = buildThesisHealthReport({ ...healthInputs, reactions });
  for (const [ticker, slot] of Object.entries(fulfilmentInputs.byTicker)) {
    if (discovery[ticker]) Object.assign(slot, { discovered: discovery[ticker].discovered, discoveryCoverage: discovery[ticker].coverage });
  }
  const fulfilment = buildPortfolioGuidanceFulfilment({ byTicker: fulfilmentInputs.byTicker, asOf });
  const board = buildManagementOutlookBoard({ evidence, health, fulfilment, generatedAt: asOf });
  // 2-year guidance trajectory and delivery record (absent until the history tables exist)
  const hasHistory = (await database.query("SELECT to_regclass('public.guidance_history_documents') AS t")).rows[0]?.t;
  const history = hasHistory ? await loadGuidanceHistory(database) : { documents: [], jobs: [] };
  board.trajectory = buildPortfolioTrajectory({ ...history, stocks: evidenceInputs.stocks, claims: evidenceInputs.claims,
    integratedResults: evidenceInputs.integratedResults, asOf });
  const cutoff = Date.parse(asOf);
  const recentOperating = history.documents.filter(doc => doc.status === 'COMPLETE' && Date.parse(doc.filing_date) <= cutoff &&
    Date.parse(doc.filing_date) >= cutoff - 120 * 86400000);
  const outlook = new Map(operatingInsightRows(board.stocks.map(row => row.ticker), [], recentOperating)
    .map(row => [row.ticker, row.leads]));
  for (const row of board.stocks) row.operatingOutlook = outlook.get(row.ticker) || [];
  return { board, evidence, health };
}
