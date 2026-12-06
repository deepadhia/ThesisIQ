/**
 * Full-quarter read-only shadow replay & Phase 3 release-gate verifier.
 *
 * Guarantees:
 * - Zero database mutations (all queries pass through an assertive read-only guard).
 * - Zero Telegram network sends (`telegramSendsAttempted: 0`).
 * - Measures gate invariants across tracked stocks + historical filings (>= 95 days):
 *   unsupported numeric claims, duplicate revision/milestone counts, scope swaps,
 *   missed critical events, duplicate alerts, native vs OCR/audio latency, and
 *   narrow milestone trigger candidates.
 */
import { getBoard, resetBoardCache, portfolioRows, trackedStocks } from './dashboard.service.js';
import { auditQuarterAlerts } from './quarter-alert-audit.service.js';
import { evaluateNarrowMilestoneTrigger } from './allocation-relevance.service.js';

const MUTATION_SQL_RE = /^\s*(?:INSERT|UPDATE|DELETE|ALTER|DROP|TRUNCATE|CREATE|GRANT|REVOKE)\b/i;

export const evaluateNarrowMilestoneTriggerCandidate = evaluateNarrowMilestoneTrigger;

function wrapReadOnlyDb(database) {
  return {
    async query(sql, params) {
      if (MUTATION_SQL_RE.test(String(sql || ''))) {
        throw new Error(`Read-only shadow replay blocked mutating SQL: ${String(sql).slice(0, 120)}`);
      }
      return database.query(sql, params);
    }
  };
}

function medianMaxP90(values) {
  if (!values.length) return { n: 0, median: null, p90: null, max: null };
  const sorted = [...values].sort((a, b) => a - b);
  const at = (p) => sorted[Math.min(sorted.length - 1, Math.floor(p * (sorted.length - 1) + 0.5))];
  return { n: sorted.length, median: at(0.5), p90: at(0.9), max: sorted[sorted.length - 1] };
}

function checkPortfolioRowsIntegrity(rows = [], snapshotScopes = []) {
  const unsupportedNumericClaims = [];
  const duplicateCounts = [];
  const scopeSwaps = [];

  const availableScopesByTicker = new Map();
  for (const s of snapshotScopes) {
    const t = String(s.ticker || '').toUpperCase();
    if (!availableScopesByTicker.has(t)) availableScopesByTicker.set(t, new Set());
    if (s.accountingScope) availableScopesByTicker.get(t).add(String(s.accountingScope).toUpperCase());
  }

  for (const row of rows) {
    const ticker = row.ticker;
    const exp = row.momentum?.expectations || row.expectations;
    if (exp && exp.valuationFresh && ['SOLVED', 'BELOW_RANGE', 'OK'].includes(String(exp.impliedGrowthStatus || exp.valuationStatus || ''))) {
      const pe = exp.peRatio ?? exp.trailingPe;
      if (pe === null || pe === undefined || exp.impliedGrowthPct === null || exp.impliedGrowthPct === undefined || !exp.valuationAsOf) {
        unsupportedNumericClaims.push({ ticker, issue: 'EXPECTATIONS_MISSING_VERIFIED_INPUT', status: exp.impliedGrowthStatus || exp.valuationStatus });
      }
    }

    const wc = row.weaknessCheck;
    if (wc?.eligible === true) {
      const series = (row.momentum?.quarterSeries || []).slice(-2);
      const latestQ = series[series.length - 1];
      if (series.length < 2 || series.some((q) => q.patYoYPct === null || q.patYoYPct === undefined) || latestQ?.patYoYPct <= 0) {
        unsupportedNumericClaims.push({ ticker, issue: 'WEAKNESS_ELIGIBLE_WITHOUT_2Q_POSITIVE_PAT' });
      }
      const forbidden = ['INSUFFICIENT_PROFIT_HISTORY', 'OWNERSHIP_UNAVAILABLE_OR_STALE', 'PROMOTER_SELLING', 'INSTITUTIONAL_EXIT', 'THESIS_DEVIATION', 'MARGIN_COMPRESSION', 'EARNINGS_NOT_GROWING', 'REVENUE_DECELERATING'];
      const leaked = (wc.disqualifiers || []).filter((d) => forbidden.includes(d));
      if (leaked.length) {
        unsupportedNumericClaims.push({ ticker, issue: 'WEAKNESS_ELIGIBLE_WITH_DISQUALIFIER', leaked });
      }
    }

    const revDetails = row.momentum?.revisionSummary?.details || [];
    const seenRev = new Set();
    for (const r of revDetails) {
      const key = `${r.direction || ''}|${r.metric || r.metricKey || ''}|${r.scope || ''}|${r.period || ''}|${r.fromValue ?? ''}|${r.toValue ?? ''}`;
      if (seenRev.has(key)) duplicateCounts.push({ ticker, issue: 'DUPLICATE_GUIDANCE_REVISION', key });
      seenRev.add(key);
    }

    const stages = row.milestones?.milestones || row.milestones?.allStages || [];
    const seenStageKeys = new Set();
    for (const m of stages) {
      const key = `${m.stage}|${String(m.summary || m.title || '').toLowerCase().slice(0, 80)}`;
      if (seenStageKeys.has(key)) duplicateCounts.push({ ticker, issue: 'DUPLICATE_MILESTONE_STAGE', key });
      seenStageKeys.add(key);
    }

    const quarters = row.momentum?.quarterSeries || row.momentum?.financials?.quarters || [];
    const scopesInSeries = new Set(quarters.map((q) => String(q.accountingScope || '').toUpperCase()).filter(Boolean));
    if (scopesInSeries.size > 1) {
      scopeSwaps.push({ ticker, issue: 'MIXED_SCOPE_IN_SERIES', scopes: [...scopesInSeries] });
    }
    const chosenScope = String(row.result?.statementScope || row.momentum?.financials?.accountingScope || '').toUpperCase();
    const availableScopes = availableScopesByTicker.get(String(ticker || '').toUpperCase());
    if (availableScopes?.has('CONSOLIDATED') && chosenScope === 'STANDALONE') {
      scopeSwaps.push({ ticker, issue: 'STANDALONE_USED_WHEN_CONSOLIDATED_EXISTS' });
    }
  }

  return { unsupportedNumericClaims, duplicateCounts, scopeSwaps };
}

function checkAnnouncementReplay({ rows = [], now = new Date() }) {
  const nativeLatencies = [];
  const ocrAudioLatencies = [];
  const unspecifiedLatencies = [];
  const missedCriticalEvents = [];
  const duplicateAlerts = [];
  const historicalObservations = [];
  const narrowTriggerCandidates = [];

  const sentBuckets = new Map();
  const CONTENT_FREE_OR_PROC_RE = /duplicate of|archived without alert|agm|egm|postal ballot|newspaper|reaffirmation|corrigendum|errata|immaterial|content-free|without (?:releasing|disclosing) any (?:quantitative|operational|financial|material)|disclosed only (?:an audio|a link)|contains no disclosed|routine (?:regulatory )?compliance|cost auditor|trading window|record date|investor meet|monitoring agency|wholly[- ]?owned (?:step[- ]?down )?subsidiary/i;
  const audited = auditQuarterAlerts({ expected: [], stored: rows, now });

  for (const row of rows) {
    const ea = row.event_analysis && typeof row.event_analysis === 'object' ? row.event_analysis : {};
    const filedMs = Date.parse(row.filing_date);
    const createdMs = Date.parse(row.created_at);
    const sentAtRaw = ea.alert_sent_at || ea.digest_sent_at || '';
    const sentMs = Date.parse(sentAtRaw);
    const isLiveIntake = Number.isFinite(filedMs) && Number.isFinite(createdMs) && (createdMs - filedMs) >= 0 && (createdMs - filedMs) < 24 * 3600000;

    if (row.sent_to_telegram && isLiveIntake && Number.isFinite(sentMs) && sentMs >= filedMs) {
      const mins = Math.round((sentMs - filedMs) / 60000);
      const mode = String(ea.extraction_mode || ea.source_mode || '').toLowerCase();
      const isAudio = Boolean(ea.audio_analysis || ea.processed_stage === 'audio' || /\.(?:mp3|wav|m4a|mp4)(?:[?#]|$)/i.test(row.attachment_url || '') || /audio|whisper/i.test(mode));
      const isOcr = Boolean(ea.institutional_verdict?.source_filing?.ocr === true || ea.ocr === true || /ocr|tesseract|paddle|vision/i.test(mode));
      const isNative = Boolean(ea.institutional_verdict?.source_filing?.ocr === false || /native|pdf|text|xbrl/i.test(mode) || (!isAudio && !isOcr && ea.institutional_verdict));
      if (isAudio || isOcr) {
        ocrAudioLatencies.push(mins);
      } else if (isNative) {
        nativeLatencies.push(mins);
      } else {
        unspecifiedLatencies.push(mins);
      }
    }

    if (row.sent_to_telegram && ea.alert_sent_at) {
      const day = String(row.filing_date || '').slice(0, 10);
      const normTitle = String(row.title || '').toLowerCase().replace(/\s+/g, ' ').slice(0, 80);
      const key = `${row.ticker}|${day}|${normTitle}`;
      if (!sentBuckets.has(key)) sentBuckets.set(key, []);
      sentBuckets.get(key).push({ id: row.id, sourceId: row.source_id, title: row.title, sentMs: Date.parse(ea.alert_sent_at) || 0 });
    }

    const cat = String(row.filing_category || '').toUpperCase();
    const summaryText = String(row.summary || '');
    const titleSummary = `${row.title || ''} ${summaryText}`.replace(/[\u2010-\u2015\u2212]/g, '-');
    const vf = ea.institutional_verdict?.verified_financials;
    const isResultsDoc = vf?.isFinancialResult === true || (/financial results/i.test(titleSummary) && !CONTENT_FREE_OR_PROC_RE.test(titleSummary));
    const isCritical = ['QUARTERLY_EARNINGS', 'RESULTS', 'CREDIT_EVENT', 'GOVERNANCE_RISK', 'REGULATORY_ACTION'].includes(cat);
    const hasDeliveryOrBoard = Boolean(row.sent_to_telegram || ea.alert_sent_at || ea.digest_sent_at || ea.board_pending || ea.digest_folded || ea.digest_pending || ea.alert_pending);
    const isLowRoutine = String(row.priority || '').toUpperCase() === 'LOW';
    const isLegacyZip = Number.isFinite(filedMs) && filedMs < Date.parse('2026-11-10T00:00:00Z') && /\.zip$/i.test(String(row.attachment_url || row.source_id || ''));
    const validSuppression = CONTENT_FREE_OR_PROC_RE.test(titleSummary) || !isLiveIntake;

    if (isCritical && row.deep_dive_status === 'needs_review') {
      missedCriticalEvents.push({ ticker: row.ticker, sourceId: row.source_id, title: row.title, reason: 'NEEDS_REVIEW' });
    } else if (isResultsDoc && row.deep_dive_status === 'completed' && !hasDeliveryOrBoard) {
      missedCriticalEvents.push({ ticker: row.ticker, sourceId: row.source_id, title: row.title, reason: 'COMPLETED_RESULTS_UNSENT' });
    } else if (isCritical && row.status === 'ignored' && row.deep_dive_status === 'not_required' && !hasDeliveryOrBoard && !validSuppression) {
      if (isLegacyZip) {
        historicalObservations.push({ ticker: row.ticker, sourceId: row.source_id, title: row.title, category: cat, reason: 'PRE_ZIP_SUPPORT_UNPARSED_ARCHIVE' });
      } else if (!isLowRoutine) {
        missedCriticalEvents.push({ ticker: row.ticker, sourceId: row.source_id, title: row.title, category: cat, reason: 'IGNORED_CRITICAL_WITHOUT_REASON' });
      } else {
        historicalObservations.push({ ticker: row.ticker, sourceId: row.source_id, title: row.title, category: cat, reason: 'LOW_PRIORITY_DIRECT_FILING' });
      }
    }

    const alreadyPushed = Boolean(row.sent_to_telegram && ea.alert_sent_at);
    if (!alreadyPushed) {
      const candidate = evaluateNarrowMilestoneTriggerCandidate({
        category: cat,
        impact: ea.impact || '',
        title: row.title || '',
        summary: row.summary || ''
      });
      if (candidate.match) {
        narrowTriggerCandidates.push({
          ticker: row.ticker,
          sourceId: row.source_id,
          filingDate: row.filing_date,
          title: row.title,
          filingCategory: cat,
          candidateKind: candidate.kind,
          reason: candidate.reason,
          currentlyBoarded: Boolean(ea.board_pending)
        });
      }
    }
  }

  for (const [key, list] of sentBuckets.entries()) {
    // Rows sharing the same digest batch timestamp (<60s apart) represent one combined send, not a duplicate alert.
    const distinctSendBatches = [];
    for (const item of [...list].sort((a, b) => a.sentMs - b.sentMs)) {
      if (!distinctSendBatches.length || Math.abs(item.sentMs - distinctSendBatches[distinctSendBatches.length - 1]) > 60000) {
        distinctSendBatches.push(item.sentMs);
      }
    }
    if (distinctSendBatches.length > 1) {
      historicalObservations.push({ key, count: distinctSendBatches.length, ids: list.map((x) => x.sourceId || x.id), reason: 'HISTORICAL_SEPARATE_SENDS_SAME_TITLE' });
    }
  }
  for (const d of audited.exceptions?.DUPLICATE_ALERT || []) {
    duplicateAlerts.push({ key: `${d.ticker}|${d.title}`, count: d.sentCount });
  }
  for (const m of audited.exceptions?.RESULTS_NOT_ALERTED || []) {
    const isGenuineResults = /\b(?:financial results|unaudited|audited)\b/i.test(`${m.title || ''} ${m.reason || ''}`);
    if (isGenuineResults) {
      missedCriticalEvents.push({ ticker: m.ticker, title: m.title, reason: 'AUDIT_RESULTS_NOT_ALERTED' });
    }
  }

  return {
    latency: {
      nativePdf: medianMaxP90(nativeLatencies),
      ocrOrAudio: medianMaxP90(ocrAudioLatencies),
      unspecifiedMode: medianMaxP90(unspecifiedLatencies)
    },
    missedCriticalEvents,
    duplicateAlerts,
    historicalObservations,
    narrowTriggerCandidates
  };
}

/**
 * Runs a strictly read-only shadow replay over `since..until` (default >= 95 days).
 * Can either load production DB state or accept an injected `boardDataLoader` for deterministic unit tests.
 */
export async function runFullQuarterShadowReplay({
  database,
  since,
  until,
  tickers = null,
  boardDataLoader = null,
  now = new Date()
} = {}) {
  const roDb = wrapReadOnlyDb(database);
  const untilDate = until ? new Date(`${until}T23:59:59Z`) : now;
  const sinceDate = since ? new Date(`${since}T00:00:00Z`) : new Date(untilDate.getTime() - 95 * 86400000);
  const sinceYmd = sinceDate.toISOString().slice(0, 10);
  const untilYmd = untilDate.toISOString().slice(0, 10);
  const windowDays = Math.round((untilDate.getTime() - sinceDate.getTime()) / 86400000);

  let stocks;
  let rows;
  let snapshotScopes = [];

  if (boardDataLoader) {
    const loaded = await boardDataLoader(roDb);
    stocks = loaded.stocks || [];
    rows = loaded.portfolioRows || [];
    snapshotScopes = loaded.snapshotScopes || [];
  } else {
    stocks = await trackedStocks(roDb);
    if (tickers?.length) {
      const wanted = new Set(tickers.map((t) => t.toUpperCase()));
      stocks = stocks.filter((s) => wanted.has(String(s.ticker || '').toUpperCase()));
    }
    resetBoardCache();
    const boardBundle = await getBoard(roDb, { now: untilDate.getTime() });
    rows = portfolioRows(boardBundle, stocks);
    const stockIds = stocks.map((s) => s.id).filter(Boolean);
    if (stockIds.length) {
      const hasIev = (await roDb.query("SELECT to_regclass('public.integrated_result_evidence') AS t")).rows[0]?.t;
      if (hasIev) {
        const snapRes = await roDb.query(
          `SELECT s.ticker, ire.period_end::text AS "periodEnd",
                  COALESCE(ire.statement->>'accountingScope', ire.statement->>'statementScope') AS "accountingScope"
           FROM integrated_result_evidence ire JOIN stocks s ON s.id = ire.stock_id
           WHERE ire.stock_id = ANY($1::uuid[]) AND ire.period_end >= $2::date`,
          [stockIds, sinceYmd]
        );
        snapshotScopes = snapRes.rows || [];
      }
    }
  }

  const tickerList = stocks.map((s) => s.ticker).filter(Boolean);
  const annRes = tickerList.length
    ? await roDb.query(
        `SELECT id, ticker, source_id, title, attachment_url, filing_date, created_at, status, priority, summary,
                deep_dive_status, sent_to_telegram, filing_category, event_analysis
         FROM corporate_announcements
         WHERE ticker = ANY($1::text[])
           AND filing_date >= $2::date
           AND filing_date < ($3::date + 1)
           AND COALESCE(event_analysis->>'foreign_filing', 'false') <> 'true'
         ORDER BY filing_date DESC`,
        [tickerList, sinceYmd, untilYmd]
      )
    : { rows: [] };

  const boardAudit = checkPortfolioRowsIntegrity(rows, snapshotScopes);
  const annAudit = checkAnnouncementReplay({ rows: annRes.rows || [], now });

  return {
    readOnlyVerified: true,
    telegramSendsAttempted: 0,
    since: sinceYmd,
    until: untilYmd,
    windowDays,
    stockCount: stocks.length,
    filingCount: (annRes.rows || []).length,
    gates: {
      unsupportedNumericClaims: boardAudit.unsupportedNumericClaims,
      duplicateCounts: [...boardAudit.duplicateCounts, ...annAudit.duplicateAlerts],
      scopeSwaps: boardAudit.scopeSwaps,
      missedCriticalEvents: annAudit.missedCriticalEvents
    },
    latency: annAudit.latency,
    historicalObservations: annAudit.historicalObservations,
    narrowTriggerCandidates: annAudit.narrowTriggerCandidates,
    pass: (
      boardAudit.unsupportedNumericClaims.length === 0 &&
      boardAudit.duplicateCounts.length === 0 &&
      annAudit.duplicateAlerts.length === 0 &&
      boardAudit.scopeSwaps.length === 0 &&
      annAudit.missedCriticalEvents.length === 0
    )
  };
}
