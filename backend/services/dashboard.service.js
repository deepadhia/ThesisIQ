/**
 * Read model for the admin dashboard. Everything the browser shows comes from here, behind requireAuth; the browser never
 * reads the database directly. Read-only: no writes, no raw filing text, no secrets.
 *
 * The outlook board takes ~20 s to assemble (it reads every tracked share's filings, statements and history), so it is cached
 * in-process and refreshed in the background (stale-while-revalidate). Small queries (alerts, filings, system) run live.
 */
import { assembleOutlookBoard } from './outlook-board-data.service.js';
import { evaluatePipelineHealth, gatherHealthSnapshot } from './pipeline-health.service.js';
import { isPlausibleResultPeriod, reportedProfit } from './financial-validator.service.js';
import { isOperatingGuidanceMetric } from './operating-insights.service.js';
import { evaluateBusinessMomentum } from './business-momentum.service.js';
import { getThesisContract } from './thesis-driver-context.service.js';
import { evaluateOperatingMilestones, evaluateWeaknessWatchlist } from './operating-milestones.service.js';

export const BOARD_TTL_MS = 5 * 60 * 1000;
const cache = { value: null, at: 0, inFlight: null, error: null };

/** The assembled board, cached. A stale copy is served at once while a fresh one is built in the background. */
export async function getBoard(database, { now = Date.now(), assemble = assembleOutlookBoard } = {}) {
  const refresh = () => {
    if (!cache.inFlight) {
      cache.inFlight = assemble(database, { log: () => {} })
        .then((value) => { cache.value = value; cache.at = Date.now(); cache.error = null; return value; })
        .catch((err) => { cache.error = err.message; throw err; })
        .finally(() => { cache.inFlight = null; });
    }
    return cache.inFlight;
  };
  if (cache.value) {
    if (now - cache.at > BOARD_TTL_MS) refresh().catch(() => {});
    return { ...cache.value, cachedAt: new Date(cache.at).toISOString(), refreshing: Boolean(cache.inFlight) };
  }
  const value = await refresh();
  return { ...value, cachedAt: new Date(cache.at).toISOString(), refreshing: false };
}
export function resetBoardCache() { Object.assign(cache, { value: null, at: 0, inFlight: null, error: null }); }

const num = (v) => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
const pickFulfilment = (f) => !f ? null : ({
  verdict: f.verdict, verdictText: f.verdictText, fulfilment: f.fulfilment, outlook: f.outlook, fiscalYear: f.fiscalYear, statement: f.statement,
  items: (f.items || []).map((i) => ({ kind: i.kind, fy: i.fy, status: i.status, guidedText: i.guidedText, ytdLabel: i.ytdLabel,
    ytdGrowthPct: num(i.ytdGrowthPct), requiredLowPct: num(i.requiredLowPct), gapPts: num(i.gapPts), basis: i.basis, line: i.line, quote: i.quote,
    source: { tier: i.source?.tier || null, url: i.source?.url || null }, flags: i.flags || [] })),
  growthGuides: (f.growthGuides || []).map((g) => ({ fy: g.fy, lo: g.lo, hi: g.hi, subject: g.subject, text: g.text, url: g.source?.url || null })),
  revisions: (f.revisions || []).map((r) => ({ direction: r.direction, text: r.text, url: r.source?.url || null })),
  legacy: (f.legacy || []).map((l) => ({ kind: l.kind, status: l.status, guidedText: l.guidedText, flags: l.flags, usableAsLead: Boolean(l.usableAsLead) })),
  caveat: f.caveat
});
const pickJob = (j, stockMeta = null) => !j ? null : ({
  status: j.status,
  documentsTotal: j.documents_total,
  documentsDone: j.documents_done,
  lastRunAt: j.last_run_at,
  lastError: j.last_error,
  filingsIngestedAt: j.filings_ingested_at ?? null,
  xbrlSyncedAt: j.xbrl_synced_at ?? j.stages?.xbrl?.updatedAt ?? null,
  xbrlQuarters: num(j.xbrl_quarters ?? j.stages?.xbrl?.quarters) ?? 0,
  priceSyncedAt: j.price_synced_at ?? j.stages?.price?.updatedAt ?? null,
  ownershipSyncedAt: j.ownership_synced_at ?? j.stages?.ownership?.updatedAt ?? null,
  ownershipQuarters: num(j.ownership_quarters ?? j.stages?.ownership?.quarters) ?? 0,
  candidatesSyncedAt: j.candidates_synced_at ?? j.stages?.candidates?.updatedAt ?? null,
  candidatesCount: num(j.candidates_count ?? j.stages?.candidates?.count) ?? 0,
  thesisProvisional: isThesisProvisional({ ticker: j.ticker || stockMeta?.ticker, stockMeta })
});
const pickDelivery = (t, stockMeta = null) => !t ? null : ({ ...t.delivery, coverage: t.coverage, statementsRead: t.statementsRead,
  job: pickJob(t.job, stockMeta) });

export function isThesisProvisional({ ticker, stockMeta }) {
  const contract = ticker ? getThesisContract(ticker) : null;
  if (!contract || contract.provisional === true) return true;
  const raw = String(stockMeta?.investment_thesis || '').trim();
  if (!raw) return true;
  if (raw.startsWith('{')) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed?.enrichment?.provisional === true) return true;
      return String(parsed?.primary_thesis || '').trim().length < 80;
    } catch {
      return raw.length < 80;
    }
  }
  return raw.length < 80;
}

function pickOperatingHighlights(ev) {
  const highlights = [...(ev?.executionEvidence?.business || []), ...(ev?.executionEvidence?.operational || [])]
    .filter(item => item.sourceStatus === 'SOURCE_LINKED' && item.coverage === 'COMPLETE')
    .sort((a, b) => Date.parse(b.filingDate) - Date.parse(a.filingDate));
  const seen = new Set();
  return highlights.filter(item => {
    const key = String(item.text || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  }).slice(0, 6);
}

function pickOperatingOutlook(row, generatedAt) {
  const cutoff = Date.parse(generatedAt) - 120 * 86400000;
  const ledgerTargets = (row.ledgerClaims || []).filter(item => item.sourceGrounded && ['CANDIDATE', 'REVIEWED'].includes(item.reviewStatus) &&
    Date.parse(item.filingDate) >= cutoff && isOperatingGuidanceMetric(item.metric, item.accountingScope, item.businessScope));
  const historyTargets = (row.operatingOutlook || []).map(item => ({ quote: item.sourceQuote, url: item.sourceUrl, filingDate: item.filingDate,
    metric: item.metricKey, unit: item.unit || null, businessScope: item.businessScope, targetPeriod: item.targetPeriod, modality: item.modality, reviewStatus: 'CANDIDATE' }));
  const outlook = new Map();
  for (const item of [...ledgerTargets, ...historyTargets]) {
    const key = item.quote?.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    if (key && /^https:\/\//i.test(item.url || '') && !outlook.has(key)) outlook.set(key, {
      quote: item.quote, url: item.url, filingDate: item.filingDate, metric: item.metric, unit: item.unit || null,
      businessScope: item.businessScope, targetPeriod: item.targetPeriod, modality: item.modality, reviewStatus: item.reviewStatus
    });
  }
  return [...outlook.values()];
}

/** One compact row per tracked share for the Portfolio page. */
export function portfolioRows(boardBundle, stocks = []) {
  const { board, health, evidence } = boardBundle;
  const meta = new Map(stocks.map((s) => [s.ticker, s]));
  const traj = new Map((board.trajectory || []).map((t) => [t.ticker, t]));
  const healthBy = new Map((health?.stocks || []).map((h) => [h.ticker, h]));
  const evBy = new Map((evidence?.stocks || []).map((e) => [e.ticker, e]));
  return board.stocks.map((row) => {
    const h = healthBy.get(row.ticker)?.fundamental || {};
    const m = meta.get(row.ticker);
    const ev = evBy.get(row.ticker);
    const t = traj.get(row.ticker);
    const sharePrice = num(m?.share_price), peRatio = num(m?.pe_ratio), marketCapCr = num(m?.market_cap), rocePct = num(m?.roce_pct);
    const asOf = m?.market_data_as_of ? new Date(m.market_data_as_of).toISOString() : null;
    const valuation = sharePrice !== null || peRatio !== null || marketCapCr !== null || rocePct !== null
      ? { sharePrice, peRatio, marketCapCr, rocePct, asOf } : null;
    const resultHistory = ev?.resultHistory?.length ? ev.resultHistory : (row.result ? [row.result] : []);
    const momentum = evaluateBusinessMomentum({
      resultHistory, ownership: ev?.ownership || null, guidanceFulfilment: row.guidanceFulfilment,
      trajectoryTracks: t?.tracks || null, delivery: t?.delivery || null, market: row.market,
      valuation, thesisStatus: row.thesisStatus, asOf: board.generatedAt
    });
    const operatingHighlights = pickOperatingHighlights(ev);
    const milestoneHighlights = [...(ev?.executionEvidence?.business || []), ...(ev?.executionEvidence?.operational || [])]
      .filter(item => item.sourceStatus === 'SOURCE_LINKED' && item.coverage === 'COMPLETE')
      .sort((a, b) => Date.parse(b.filingDate) - Date.parse(a.filingDate));
    const operatingOutlook = pickOperatingOutlook(row, board.generatedAt);
    const milestones = evaluateOperatingMilestones({
      commercialDevelopments: ev?.commentary?.commercialDevelopments || [],
      initiatives: ev?.recentInitiatives || row.initiatives || [],
      operatingHighlights: milestoneHighlights.length ? milestoneHighlights : operatingHighlights,
      guidanceFulfilment: row.guidanceFulfilment,
      operatingOutlook,
      targets: row.targets || [],
      result: row.result
    });
    const weaknessCheck = evaluateWeaknessWatchlist({
      momentum,
      milestones,
      market: row.market,
      thesisStatus: row.thesisStatus,
      guidanceFulfilment: row.guidanceFulfilment,
      result: row.result
    });
    return {
      ticker: row.ticker, companyName: row.companyName, category: m?.category || null, stockId: m?.id || null,
      nextResultsDate: m?.next_results_date || null,
      attention: row.attention, thesisStatus: row.thesisStatus, thesisStatusQuarter: h.statusQuarter || null, currentness: h.currentness || null,
      result: row.result ? { periodEnd: row.result.periodEnd, revenueCr: num(row.result.revenueCr), revenueYoYPct: num(row.result.revenueYoYPct),
        patCr: num(row.result.patCr), patYoYPct: num(row.result.patYoYPct), patBasis: row.result.patBasis || null,
        ebitdaMarginPct: num(row.result.ebitdaMarginPct), ebitdaMarginBpsDelta: num(row.result.ebitdaMarginBpsDelta),
        url: row.result.url || null, filingId: row.result.filingId || null, patSourceUrl: row.result.patSourceUrl || null,
        patComparisonSourceUrl: row.result.patComparisonSourceUrl || null } : null,
      resultScore: { strict: row.verifiedConviction, sourceMatched: row.resultLinkedConviction, snapshot: row.recordedSnapshotConviction,
        tier: row.fundamentalEvidenceTier, strongScreen: row.highFundamentalScreen },
      guidanceMovement: row.latestGuidanceMovement,
      fulfilment: pickFulfilment(row.guidanceFulfilment),
      delivery: pickDelivery(t, m),
      reviewedDeliverySummary: row.reviewedDeliverySummary || null,
      thesisProvisional: isThesisProvisional({ ticker: row.ticker, stockMeta: m }),
      valuation,
      momentum,
      milestones,
      weaknessCheck,
      market: row.market
    };
  });
}

/** Everything about one share for the Share page (null when the ticker is not tracked). */
export function shareDetail(boardBundle, ticker, stocks = []) {
  const { board, evidence, health } = boardBundle;
  const row = board.stocks.find((s) => s.ticker === ticker);
  if (!row) return null;
  const ev = evidence.stocks.find((s) => s.ticker === ticker) || {};
  const h = health.stocks.find((s) => s.ticker === ticker) || {};
  const traj = (board.trajectory || []).find((t) => t.ticker === ticker) || null;
  const stock = stocks.find((s) => s.ticker === ticker) || {};
  const operatingHighlights = pickOperatingHighlights(ev);
  const operatingOutlook = pickOperatingOutlook(row, board.generatedAt).slice(0, 10);
  return {
    ...portfolioRows(boardBundle, stocks).find((r) => r.ticker === ticker),
    investmentThesis: stock.investment_thesis || null, codes: { nse: stock.nse_symbol || null, bse: stock.bse_scrip_code || null },
    thesis: { status: h.fundamental?.status || null, basis: h.fundamental?.statusBasis || null, drivers: h.fundamental?.drivers || [],
      reviewReasons: h.fundamental?.reviewReasons || [], quarterlyHistory: h.fundamental?.quarterlyHistory || [] },
    results: { latest: ev.result || null, history: ev.resultHistory || [], standalone: ev.standaloneResult || null },
    guidance: { targets: row.targets, changes: row.guidanceChanges, ledgerClaims: row.ledgerClaims, trajectory: traj ? traj.tracks : [],
      reviewedDelivery: ev.guidance?.pastPromises || [], openPromises: ev.guidance?.openPromises || [], reviewedContext: ev.guidance?.reviewedContext || [],
      operatingOutlook },
    commentary: { challenges: row.challenges, initiatives: row.initiatives, management: ev.management || null,
      commercialDevelopments: ev.commentary?.commercialDevelopments || [], operatingHighlights },
    ownership: ev.ownership || null,
    market: { ...row.market, attribution: h.attribution || null }
  };
}

/** Where a filing's alert stands, from its own row. One value, most specific first. */
export function alertState(r) {
  if (r.foreign === 'true') return 'FOREIGN_SET_ASIDE';
  if (r.alert_pending === 'true') return 'PARKED_RETRYING';
  if (r.board_pending === 'true') return 'ON_EVENING_BOARD';
  if (r.digest_pending === 'true') return 'WAITING_FOR_DIGEST';
  if (r.digest_folded === 'true') return 'FOLDED_INTO_DIGEST';
  if (['pending_stage1', 'pending_stage2', 'pending_audio'].includes(r.deep_dive_status)) return 'PROCESSING';
  if (r.deep_dive_status === 'needs_review') return 'NEEDS_REVIEW';
  if (r.deep_dive_status === 'failed' || r.status === 'failed') return 'FAILED_RETRYING';
  if (r.sent_to_telegram) return 'SENT';
  return 'NO_ALERT';
}

const FILING_COLUMNS = `ca.id, ca.ticker, ca.title, ca.filing_date, ca.attachment_url, ca.status, ca.deep_dive_status, ca.sent_to_telegram,
  ca.filing_category, ca.priority, ca.summary,
  ca.event_analysis->>'alert_pending' AS alert_pending, ca.event_analysis->>'board_pending' AS board_pending,
  ca.event_analysis->>'digest_pending' AS digest_pending, ca.event_analysis->>'digest_folded' AS digest_folded,
  ca.event_analysis->>'foreign_filing' AS foreign, ca.event_analysis->>'alert_sent_at' AS alert_sent_at,
  ca.event_analysis->>'pipeline_error' AS pipeline_error, ca.event_analysis->>'deep_dive_attempts' AS attempts,
  ca.event_analysis->'digest_item'->>'kind' AS digest_kind,
  ca.event_analysis->'institutional_verdict'->>'final_action' AS final_action,
  ca.event_analysis->'institutional_verdict'->>'conviction_score' AS conviction,
  ca.event_analysis->'institutional_verdict'->>'verdict_summary' AS verdict_summary,
  ca.event_analysis->'board_item'->>'reason' AS board_reason`;

const shapeFiling = (r) => ({ id: r.id, ticker: r.ticker, title: r.title, filedAt: r.filing_date, url: r.attachment_url, category: r.filing_category,
  priority: r.priority, summary: r.summary ? String(r.summary).slice(0, 600) : null, alertState: alertState(r), alertSentAt: r.alert_sent_at || null,
  pipelineStatus: r.deep_dive_status, attempts: num(r.attempts), error: r.pipeline_error ? String(r.pipeline_error).slice(0, 300) : null,
  documentKind: r.digest_kind || null, stance: r.final_action || null, conviction: num(r.conviction),
  verdictSummary: r.verdict_summary ? String(r.verdict_summary).slice(0, 800) : null, boardReason: r.board_reason || null });

/** Filings of one share, newest first, keyset-paginated by filing date. */
export async function listFilings(database, { ticker, before = null, limit = 30 }) {
  const lim = Math.max(1, Math.min(100, Number(limit) || 30));
  const { rows } = await database.query(`SELECT ${FILING_COLUMNS} FROM corporate_announcements ca
    WHERE ca.ticker = $1 AND ($2::timestamptz IS NULL OR ca.filing_date < $2::timestamptz)
    ORDER BY ca.filing_date DESC NULLS LAST LIMIT $3`, [ticker, before, lim + 1]);
  const page = rows.slice(0, lim).map(shapeFiling);
  return { filings: page, nextBefore: rows.length > lim ? page[page.length - 1].filedAt : null };
}

/** Recent filings that produced (or should have produced) an alert, across tracked shares. */
export async function listAlerts(database, { days = 14, state = null, limit = 200 } = {}) {
  const d = Math.max(1, Math.min(90, Number(days) || 14));
  const { rows } = await database.query(`SELECT ${FILING_COLUMNS} FROM corporate_announcements ca
    JOIN stocks s ON s.ticker = ca.ticker AND s.category IN ('Core','Watchlist')
    WHERE ca.filing_date >= now() - ($1::int * interval '1 day')
      AND (ca.sent_to_telegram OR ca.deep_dive_status IN ('completed','pending_stage1','pending_stage2','pending_audio','needs_review','failed')
        OR ca.event_analysis ? 'alert_pending' OR ca.event_analysis ? 'board_pending')
    ORDER BY ca.filing_date DESC NULLS LAST LIMIT $2`, [d, Math.max(1, Math.min(500, Number(limit) || 200))]);
  const all = rows.map(shapeFiling);
  const counts = all.reduce((acc, f) => ({ ...acc, [f.alertState]: (acc[f.alertState] || 0) + 1 }), {});
  return { days: d, counts, alerts: state ? all.filter((f) => f.alertState === state) : all };
}

const SETTINGS_KEYS = ['scan_lease', 'llm_quota_pause', 'llm_model_registry'];
/** Pipeline health for the System page. Never returns keys or secrets: only timestamps, counts and model names. */
export async function systemStatus(database, { now = Date.now() } = {}) {
  const snapshot = await gatherHealthSnapshot(database, { now });
  const findings = evaluatePipelineHealth(snapshot);
  const settings = (await database.query(`SELECT key, value, updated_at FROM system_settings WHERE key = ANY($1) OR key LIKE 'llm_billing_cooldown_%'`,
    [SETTINGS_KEYS])).rows;
  const byKey = new Map(settings.map((s) => [s.key, s]));
  const registry = byKey.get('llm_model_registry')?.value;
  const reg = typeof registry === 'string' ? (() => { try { return JSON.parse(registry); } catch { return null; } })() : registry;
  const providers = reg?.providers ? Object.fromEntries(Object.entries(reg.providers).map(([kind, list]) => [kind, (list || []).map((m) => m.model)])) : {};
  const cooldowns = settings.filter((s) => s.key.startsWith('llm_billing_cooldown_'))
    .map((s) => ({ provider: s.key.replace('llm_billing_cooldown_', ''), until: String(s.value).replace(/"/g, '') }))
    .filter((c) => Date.parse(c.until) > now);
  const jobs = (await database.query(`SELECT to_regclass('public.guidance_backfill_jobs') AS t`)).rows[0]?.t
    ? (await database.query(`SELECT j.*, s.investment_thesis,
        (SELECT count(*) FROM guidance_history_documents d WHERE d.ticker = j.ticker AND d.status IN ('INCOMPLETE','FAILED'))::int AS retrying
        FROM guidance_backfill_jobs j LEFT JOIN stocks s ON s.id = j.stock_id ORDER BY j.ticker`)).rows : [];
  const counts = (await database.query(`SELECT deep_dive_status AS status, count(*)::int AS n FROM corporate_announcements
    WHERE filing_date >= now() - interval '30 days' AND deep_dive_status IN ('pending_stage1','pending_stage2','pending_audio','needs_review','failed')
    GROUP BY 1`)).rows;
  return {
    checkedAt: new Date(now).toISOString(),
    findings,
    pipeline: { open: Object.fromEntries(counts.map((c) => [c.status, c.n])), parkedAlerts: snapshot.parkedAlerts?.length || 0,
      stuck: snapshot.stuck?.length || 0, boardBacklog: snapshot.boardBacklog?.length || 0, gateEnabled: snapshot.gateEnabled !== false },
    scanner: { lease: byKey.get('scan_lease') ? { updatedAt: byKey.get('scan_lease').updated_at } : null },
    ai: { registryRefreshedAt: reg?.fetchedAt || byKey.get('llm_model_registry')?.updated_at || null, providers, billingCooldowns: cooldowns,
      quotaPause: byKey.get('llm_quota_pause') ? { value: byKey.get('llm_quota_pause').value, updatedAt: byKey.get('llm_quota_pause').updated_at } : null },
    guidanceBackfill: jobs.map((j) => ({
      ticker: j.ticker, status: j.status, documentsTotal: j.documents_total, documentsDone: j.documents_done,
      retrying: j.retrying, filingsIngestedAt: j.filings_ingested_at, lastRunAt: j.last_run_at, lastError: j.last_error,
      xbrlSyncedAt: j.xbrl_synced_at ?? j.stages?.xbrl?.updatedAt ?? null,
      xbrlQuarters: num(j.xbrl_quarters ?? j.stages?.xbrl?.quarters) ?? 0,
      priceSyncedAt: j.price_synced_at ?? j.stages?.price?.updatedAt ?? null,
      ownershipSyncedAt: j.ownership_synced_at ?? j.stages?.ownership?.updatedAt ?? null,
      ownershipQuarters: num(j.ownership_quarters ?? j.stages?.ownership?.quarters) ?? 0,
      candidatesSyncedAt: j.candidates_synced_at ?? j.stages?.candidates?.updatedAt ?? null,
      candidatesCount: num(j.candidates_count ?? j.stages?.candidates?.count) ?? 0,
      thesisProvisional: isThesisProvisional({ ticker: j.ticker, stockMeta: j })
    }))
  };
}

/** Parsed results statements of one share from the 2-year history (deterministic parser; OCR noted). Newest period first. */
export async function listStatements(database, { ticker }) {
  const exists = (await database.query(`SELECT to_regclass('public.guidance_history_documents') AS t`)).rows[0]?.t;
  if (!exists) return { statements: [] };
  const { rows } = await database.query(`SELECT filing_date, source_url, statement FROM guidance_history_documents
    WHERE ticker = $1 AND doc_kind = 'RESULTS' AND status = 'COMPLETE' AND statement IS NOT NULL ORDER BY filing_date DESC`, [ticker]);
  const seen = new Set();
  const statements = [];
  for (const r of rows) {
    const s = r.statement || {};
    if (!isPlausibleResultPeriod(s.quarterEnded, r.filing_date)) continue;
    const key = `${s.quarterEnded || r.filing_date}|${s.statementScope || ''}`;
    if (seen.has(key)) continue;   // a later filing of the same period and scope (a revision) wins: rows are newest first
    seen.add(key);
    statements.push({ periodEnd: s.quarterEnded || null, fyEnded: s.fyEnded || null, ytdMonths: num(s.ytdMonths), scope: s.statementScope || null,
      revenueCr: num(s.revenue), revenueYoYPct: num(s.revenueYoYGrowthPct), ebitdaMarginPct: num(s.ebitdaMarginPct),
      ...reportedProfit(s),
      ytdRevenueCr: num(s.ytdRevenue), ytdRevenueYoYPct: num(s.ytdRevenueYoYGrowthPct), fyRevenueCr: num(s.fyRevenue), fyRevenueYoYPct: num(s.fyRevenueYoYGrowthPct),
      figuresFromOcr: Boolean(s.figuresFromOcr), filedAt: r.filing_date, url: r.source_url });
  }
  statements.sort((a, b) => String(b.periodEnd).localeCompare(String(a.periodEnd)) || String(a.scope).localeCompare(String(b.scope)));
  return { statements };
}

export async function listReviewCandidates(database, { ticker = null, status = 'CANDIDATE', limit = 200 } = {}) {
  const exists = (await database.query(`SELECT to_regclass('public.management_guidance_claims') AS t`)).rows[0]?.t;
  if (!exists) return { candidates: [] };
  const lim = Math.max(1, Math.min(500, Number(limit) || 200));
  const reviewStatus = ['CANDIDATE', 'REVIEWED', 'REJECTED'].includes(status) ? status : 'CANDIDATE';
  const { rows } = await database.query(`
    SELECT c.id, c.ticker, c.review_status, c.metric_key, c.business_scope, c.accounting_scope,
           c.target_period, c.target_period_end::text AS target_period_end, c.unit,
           c.target_low, c.target_high, c.comparison, c.modality, c.speaker_role,
           c.source_quote, c.source_url, a.filing_date, c.claim_identity_sha256,
           c.reviewed_by, c.reviewed_at
      FROM management_guidance_claims c
      JOIN corporate_announcements a ON a.id = c.source_announcement_id AND a.ticker = c.ticker
     WHERE COALESCE(a.event_analysis->>'foreign_filing', 'false') <> 'true'
       AND c.review_status = $1
       AND ($2::text IS NULL OR c.ticker = $2)
     ORDER BY c.ticker, c.target_period_end NULLS LAST, a.filing_date DESC
     LIMIT $3`, [reviewStatus, ticker, lim]);
  return {
    candidates: rows.map((r) => ({
      id: r.id, ticker: r.ticker, reviewStatus: r.review_status, metricKey: r.metric_key,
      businessScope: r.business_scope, accountingScope: r.accounting_scope,
      targetPeriod: r.target_period, targetPeriodEnd: r.target_period_end || null,
      unit: r.unit, targetLow: num(r.target_low), targetHigh: num(r.target_high),
      comparison: r.comparison, modality: r.modality, speakerRole: r.speaker_role,
      sourceQuote: r.source_quote, sourceUrl: r.source_url, filingDate: r.filing_date || null,
      claimIdentitySha256: r.claim_identity_sha256,
      reviewedBy: r.reviewed_by || null, reviewedAt: r.reviewed_at || null
    }))
  };
}

export async function trackedStocks(database) {
  return (await database.query(`SELECT s.id, s.ticker, s.company_name, s.category, s.nse_symbol, s.bse_scrip_code, s.next_results_date, s.investment_thesis,
    m.share_price, m.pe_ratio, m.market_cap, m.roce_pct, m.market_data_as_of
    FROM stocks s
    LEFT JOIN LATERAL (
      SELECT share_price, pe_ratio, market_cap, roce_pct, market_data_as_of
      FROM market_data_snapshots m WHERE m.ticker = s.ticker ORDER BY m.market_data_as_of DESC LIMIT 1
    ) m ON true
    WHERE s.category IN ('Core','Watchlist') ORDER BY s.ticker`)).rows;
}
