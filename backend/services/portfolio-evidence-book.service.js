import { buildOwnershipHistory } from './ownership-history.service.js';
import { reportedProfit } from './financial-validator.service.js';
import { guidanceMeasureMatchesUnit, validGuidanceDate } from './management-guidance-ledger.service.js';
import { latestConsolidatedRevisions } from './xbrl/integratedStatementReplay.js';

const validNumber = value => value !== null && value !== undefined && value !== '' && Number.isFinite(Number(value)) ? Number(value) : null;
const asList = value => Array.isArray(value) ? value.filter(v => typeof v === 'string' && v.trim()).map(v => v.trim()) : [];
const dateValue = value => Number.isFinite(Date.parse(value)) ? Date.parse(value) : 0;
const newest = (a, b) => dateValue(b.filing_date) - dateValue(a.filing_date);
const istDateParts = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' });
const displayDate = value => {
  const time = Date.parse(value);
  if (!Number.isFinite(time)) return 'date unavailable';
  const parts = Object.fromEntries(istDateParts.formatToParts(new Date(time)).map(part => [part.type, part.value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
};

function sourceOf(row) {
  const verdict = row.event_analysis?.institutional_verdict;
  if (!row.attachment_url || row.deep_dive_status !== 'completed' || !verdict) return null;
  if (verdict.source_document && verdict.source_document.announcement_id !== row.id) return null;
  if (verdict.source_filing && verdict.source_filing.announcement_id !== row.id) return null;
  const audioUrl = row.event_analysis?.audio_media_url;
  const legacyAudio = !verdict.source_document && typeof audioUrl === 'string' && /^https:\/\//.test(audioUrl);
  return { filingId: row.id, filingDate: row.filing_date,
    url: verdict.source_document?.extracted_url || (legacyAudio ? audioUrl : row.attachment_url),
    sourceHash: verdict.source_document?.text_sha256 || null,
    sourceStatus: verdict.source_document ? 'SOURCE_LINKED' : legacyAudio ? 'LEGACY_AUDIO_REVIEW' : 'LEGACY_SOURCE_REVIEW',
    coverage: verdict.highlight_extraction?.status || 'NOT_RECORDED' };
}

function sourcedItems(rows, field, limit = 12) {
  const seen = new Set();
  const items = [];
  for (const row of rows) {
    const source = sourceOf(row);
    if (!source) continue;
    const highlights = row.event_analysis.institutional_verdict.concall_highlights;
    for (const text of asList(highlights?.[field])) {
      const key = text.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
      if (seen.has(key)) continue;
      seen.add(key);
      items.push({ text, ...source });
      if (items.length >= limit) return items;
    }
  }
  return items;
}

function latestManagementTone(rows) {
  for (const row of rows) {
    const source = sourceOf(row);
    const tone = row.event_analysis?.institutional_verdict?.concall_highlights?.management_tone;
    if (source && typeof tone === 'string' && tone.trim().length >= 3) {
      return { text: tone.trim(), ...source, evidenceStatus: 'MODEL_LABEL_NO_QUOTE' };
    }
  }
  return null;
}

function toneHistory(rows, limit = 6) {
  const history = [];
  for (const row of rows) {
    const source = sourceOf(row);
    const tone = row.event_analysis?.institutional_verdict?.concall_highlights?.management_tone;
    if (!source || typeof tone !== 'string' || tone.trim().length < 3) continue;
    history.push({ text: tone.trim(), ...source, evidenceStatus: 'MODEL_LABEL_NO_QUOTE' });
    if (history.length >= limit) break;
  }
  return history;
}

function guidanceDirection(text) {
  const marker = String(text).match(/\((raised|cut|reaffirmed)\)/i);
  return marker ? marker[1].toUpperCase() : 'UNCLASSIFIED';
}

function guidanceMovement(changes) {
  if (!changes.length) return { direction: 'NO_RECORDED_REVISION', filingDate: null, changes: [] };
  const latestDate = dateValue(changes[0].filingDate);
  const latest = changes.filter(item => dateValue(item.filingDate) === latestDate).map(item =>
    ({ ...item, direction: guidanceDirection(item.text) }));
  const directions = new Set(latest.map(item => item.direction));
  const direction = directions.has('CUT') && directions.has('RAISED') ? 'MIXED' :
    directions.has('UNCLASSIFIED') && directions.size > 1 ? 'PARTIAL_CLASSIFICATION' :
      directions.has('CUT') ? 'CUT' : directions.has('RAISED') ? 'RAISED' :
      directions.has('REAFFIRMED') ? 'REAFFIRMED' : 'UNCLASSIFIED';
  return { direction, filingDate: changes[0].filingDate, changes: latest };
}

function recentDisclosures(items, generatedAt, days = 90) {
  const cutoff = dateValue(generatedAt) - days * 86400000;
  return items.filter(item => dateValue(item.filingDate) >= cutoff);
}

function resultHistory(rows, scope = 'CONSOLIDATED', limit = 4) {
  const byPeriod = new Map();
  for (const row of rows) {
    const source = sourceOf(row);
    const verdict = row.event_analysis?.institutional_verdict;
    const fin = verdict?.verified_financials;
    if (!source || verdict?.source_filing?.announcement_id !== row.id ||
        fin?.statementScope !== scope || fin?.isFinancialResult !== true ||
        !/^\d{4}-\d{2}-\d{2}$/.test(fin.quarterEnded || '')) continue;
    if (byPeriod.has(fin.quarterEnded)) continue;
    byPeriod.set(fin.quarterEnded, { periodEnd: fin.quarterEnded, revenueCr: validNumber(fin.revenue),
      revenueYoYPct: validNumber(fin.revenueYoYGrowthPct), groupPatCr: validNumber(fin.patTotalIncludingMinority),
      ebitdaMarginPct: validNumber(fin.ebitdaMarginPct), ebitdaMarginBpsDelta: validNumber(fin.ebitdaMarginBpsDelta),
      ...reportedProfit(fin), ...source });
  }
  return [...byPeriod.values()].sort((a, b) => b.periodEnd.localeCompare(a.periodEnd)).slice(0, limit);
}

function historyResults(docs = [], cutoff = Date.now()) {
  const byPeriod = new Map();
  for (const row of [...docs].sort(newest)) {
    const fin = row?.statement;
    if (!fin || fin.statementScope !== 'CONSOLIDATED' || fin.figuresFromOcr && !fin.quarterEnded) continue;
    const periodEnd = String(fin.quarterEnded || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(periodEnd) || dateValue(row.filing_date) > cutoff) continue;
    const rev = validNumber(fin.revenue);
    if (!(rev > 0) || byPeriod.has(periodEnd)) continue;
    byPeriod.set(periodEnd, {
      periodEnd, revenueCr: rev, revenueYoYPct: validNumber(fin.revenueYoYGrowthPct),
      groupPatCr: validNumber(fin.patTotalIncludingMinority ?? fin.pat),
      ebitdaMarginPct: validNumber(fin.ebitdaMarginPct), ebitdaMarginBpsDelta: validNumber(fin.ebitdaMarginBpsDelta),
      patCr: validNumber(fin.pat), patYoYPct: validNumber(fin.patYoYGrowthPct),
      patBasis: fin.patBasis || null, filingId: null, filingDate: row.filing_date || null,
      url: row.source_url || null, sourceHash: null, sourceStatus: 'HISTORY_PDF_VERIFIED', coverage: 'COMPLETE'
    });
  }
  return byPeriod;
}

function mergeIntegratedResults(results, records, asOf, historyDocs = []) {
  const historyByPeriod = historyResults(historyDocs, asOf);
  const byPeriod = new Map(results.map(item => [item.periodEnd, item]));
  for (const [periodEnd, item] of historyByPeriod) {
    if (!byPeriod.has(periodEnd)) byPeriod.set(periodEnd, item);
  }
  const latest = latestConsolidatedRevisions(records, asOf);
  const growth = (current, prior) => Number.isFinite(current) && Number.isFinite(prior) && prior > 0
    ? Math.round((current / prior - 1) * 10000) / 100 : null;
  const agrees = (pdfValue, exchangeValue) => Number.isFinite(pdfValue) && Number.isFinite(exchangeValue) &&
    Math.abs(pdfValue - exchangeValue) <= 0.015;
  const nearRevenue = (pdfVal, xbrlVal) => Number.isFinite(pdfVal) && Number.isFinite(xbrlVal) && xbrlVal > 0 &&
    Math.abs(pdfVal - xbrlVal) / xbrlVal <= 0.025;
  for (const [periodEnd, { record, conflict }] of latest) {
    if (conflict) continue;
    const { quarter, priorQuarter, ixbrlUrl, xbrlUrl } = record.statement;
    const pdf = byPeriod.get(periodEnd);
    const histPdf = historyByPeriod.get(periodEnd);
    const url = ixbrlUrl || xbrlUrl;
    const hasOwners = quarter.ownersPatStatus === 'RECONCILED' && Number.isFinite(quarter.ownersPatCr);
    // Keep supplemental PDF metrics and the result-score connection only when the underlying result agrees.
    const corroboratedPdf = pdf && pdf.filingId && agrees(pdf.revenueCr, quarter.revenueCr) &&
      (pdf.groupPatCr === null || agrees(pdf.groupPatCr, quarter.groupPatCr)) &&
      (pdf.patBasis !== 'OWNERS' || (hasOwners && agrees(pdf.patCr, quarter.ownersPatCr))) ? pdf : null;
    const matchedHist = histPdf && nearRevenue(histPdf.revenueCr, quarter.revenueCr) ? histPdf : null;
    const yearAgo = (Number(periodEnd.slice(0, 4)) - 1) + periodEnd.slice(4);
    const priorRecord = latest.get(yearAgo);
    const previousStatement = priorRecord && !priorRecord.conflict ? priorRecord.record.statement : null;
    const comparativeOwners = hasOwners ? priorQuarter?.ownersPatCr : null;
    const previouslyFiledOwners = hasOwners ? previousStatement?.quarter.ownersPatCr : null;
    const ownersPrior = comparativeOwners ?? previouslyFiledOwners;
    const canCompareGroup = Number.isFinite(quarter.groupPatCr) &&
      (priorQuarter?.groupPatCr != null || previousStatement?.quarter.groupPatCr != null);
    const useOwners = Boolean(hasOwners && (ownersPrior != null || !canCompareGroup));
    const patCr = useOwners ? quarter.ownersPatCr : quarter.groupPatCr;
    const comparativePat = useOwners ? priorQuarter?.ownersPatCr : priorQuarter?.groupPatCr;
    const previouslyFiledPat = useOwners ? previousStatement?.quarter.ownersPatCr : previousStatement?.quarter.groupPatCr;
    const priorPat = comparativePat ?? previouslyFiledPat;
    const patComparisonSourceUrl = comparativePat != null ? url
      : previouslyFiledPat != null ? previousStatement.ixbrlUrl || previousStatement.xbrlUrl : null;
    const xbrlRevYoY = growth(quarter.revenueCr, priorQuarter?.revenueCr ?? previousStatement?.quarter.revenueCr);
    const xbrlPatYoY = growth(patCr, priorPat);
    byPeriod.set(periodEnd, { periodEnd, revenueCr: quarter.revenueCr, groupPatCr: quarter.groupPatCr,
      revenueYoYPct: xbrlRevYoY ?? matchedHist?.revenueYoYPct ?? null,
      ebitdaMarginPct: corroboratedPdf?.ebitdaMarginPct ?? matchedHist?.ebitdaMarginPct ?? null,
      ebitdaMarginBpsDelta: corroboratedPdf?.ebitdaMarginBpsDelta ?? matchedHist?.ebitdaMarginBpsDelta ?? null,
      url, filingDate: corroboratedPdf?.filingDate ?? record.published_at,
      filingId: corroboratedPdf?.filingId ?? null, sourceStatus: 'EXCHANGE_XBRL',
      patCr, patYoYPct: xbrlPatYoY ?? matchedHist?.patYoYPct ?? null, patBasis: useOwners ? 'OWNERS' : 'GROUP',
      patSourceUrl: url, patComparisonSourceUrl });
  }
  return [...byPeriod.values()].sort((a, b) => b.periodEnd.localeCompare(a.periodEnd)).slice(0, 4);
}

function rankComparable(rows, field, outputField) {
  const groups = new Map();
  for (const row of rows) {
    const period = row.result?.periodEnd;
    const value = validNumber(row.result?.[field]);
    if (!period || value === null) continue;
    if (!groups.has(period)) groups.set(period, []);
    groups.get(period).push({ row, value });
  }
  for (const group of groups.values()) {
    group.sort((a, b) => b.value - a.value || a.row.ticker.localeCompare(b.row.ticker));
    let rank = 0;
    group.forEach((entry, index) => {
      if (index === 0 || entry.value !== group[index - 1].value) rank = index + 1;
      entry.row.result[outputField] = { rank, cohort: group.length, periodEnd: entry.row.result.periodEnd };
    });
  }
}

const reviewed = row => row?.review_status === 'REVIEWED' && typeof row.reviewed_by === 'string' && row.reviewed_by.trim() && dateValue(row.reviewed_at) > 0;
const sha256 = value => /^[0-9a-f]{64}$/.test(String(value || ''));
const ledgerClaim = claim => ({ id: claim.id, quote: claim.source_quote, url: claim.source_url,
  sourceAnnouncementId: claim.source_announcement_id, metric: claim.metric_key, businessScope: claim.business_scope,
  accountingScope: claim.accounting_scope, targetPeriod: claim.target_period, targetPeriodEnd: claim.target_period_end,
  unit: claim.unit, modality: claim.modality, reviewStatus: claim.review_status || 'CANDIDATE',
  filingDate: claim.source_filing_date || null,
  supersedesClaimId: claim.supersedes_claim_id || null });

function reviewedLedgerForTicker(ticker, claims, evaluations, asOf, ledgerStatus) {
  const cutoff = dateValue(asOf);
  const day = displayDate(asOf);
  const published = claim => claim.source_filing_date || claim.created_at;
  const reviewedByCutoff = row => reviewed(row) && dateValue(row.reviewed_at) <= cutoff;
  const own = claims.filter(claim => claim.ticker === ticker && claim.source_url && claim.source_quote &&
    guidanceMeasureMatchesUnit(claim.metric_key, claim.unit) &&
    dateValue(published(claim)) <= cutoff && dateValue(claim.created_at) <= cutoff);
  const visible = own.map(claim => ({ ...ledgerClaim(claim), sourceGrounded: sha256(claim.source_text_sha256) && ['MANAGEMENT', 'ISSUER'].includes(claim.speaker_role) }));
  const byClaim = new Map();
  for (const evaluation of evaluations) {
    if (!byClaim.has(evaluation.claim_id)) byClaim.set(evaluation.claim_id, []);
    byClaim.get(evaluation.claim_id).push(evaluation);
  }
  const original = new Map();
  const linkedOutcomes = claim => (byClaim.get(claim.id) || []).filter(evaluation => reviewedByCutoff(evaluation) &&
    evaluation.outcome_announcement_id && evaluation.outcome_announcement_id !== claim.source_announcement_id &&
    evaluation.outcome_source_url && evaluation.outcome_quote && sha256(evaluation.outcome_text_sha256) &&
    evaluation.period_end === claim.target_period_end &&
    dateValue(evaluation.outcome_filing_date || evaluation.created_at) > dateValue(published(claim)) &&
    displayDate(evaluation.outcome_filing_date || evaluation.created_at) >= claim.target_period_end &&
    dateValue(evaluation.outcome_filing_date || evaluation.created_at) <= cutoff &&
    ['metric_key', 'business_scope', 'accounting_scope', 'target_period', 'unit'].every(key => evaluation[key] === claim[key]));
  const evidenceRow = (claim, outcome) => ({ claimId: claim.id, fiscalYear: claim.target_period, kind: claim.metric_key,
    status: outcome.verdict, originalGuide: claim.source_quote, statement: outcome.outcome_quote, judgedAt: outcome.reviewed_at,
    sourceUrl: claim.source_url, resultSource: outcome.outcome_source_url });
  const newest = rows => rows.sort((a, b) => dateValue(b.created_at) - dateValue(a.created_at))[0];
  for (const claim of own) {
    if (claim.supersedes_claim_id || !reviewedByCutoff(claim) || claim.modality !== 'FIRM' ||
        !['MANAGEMENT', 'ISSUER'].includes(claim.speaker_role) || !['CONSOLIDATED', 'STANDALONE', 'SEGMENT'].includes(claim.accounting_scope) ||
        !validGuidanceDate(claim.target_period_end) || displayDate(published(claim)) >= claim.target_period_end ||
        claim.target_period === 'UNRESOLVED' || !sha256(claim.source_text_sha256)) continue;
    const key = [claim.metric_key, claim.business_scope, claim.accounting_scope, claim.target_period, claim.target_period_end, claim.unit].join('|');
    const earlier = original.get(key);
    if (!earlier || dateValue(claim.source_filing_date || claim.created_at) <
        dateValue(earlier.source_filing_date || earlier.created_at)) original.set(key, claim);
  }
  const pastPromises = [];
  const openPromises = [];
  for (const claim of original.values()) {
    const outcomes = linkedOutcomes(claim).filter(row => ['MET', 'MISSED'].includes(row.verdict));
    const status = claim.target_period_end > day ? 'NOT_DUE' : new Set(outcomes.map(row => row.verdict)).size > 1 ? 'CONFLICTING_OUTCOMES'
      : outcomes.length ? null : 'DUE_WITHOUT_VERIFIED_OUTCOME';
    if (status) openPromises.push({ ...ledgerClaim(claim), status });
    else pastPromises.push(evidenceRow(claim, newest(outcomes)));
  }
  const reviewedContext = [];
  for (const claim of own) {
    if (!reviewedByCutoff(claim) || !['CONDITIONAL', 'ASPIRATIONAL'].includes(claim.modality) ||
        !['MANAGEMENT', 'ISSUER'].includes(claim.speaker_role) || claim.accounting_scope === 'UNRESOLVED' ||
        !claim.target_period_end || !sha256(claim.source_text_sha256)) continue;
    const outcome = newest(linkedOutcomes(claim).filter(row => row.verdict === 'NOT_SCOREABLE'));
    if (outcome) reviewedContext.push({ ...evidenceRow(claim, outcome), modality: claim.modality });
  }
  const pending = openPromises.filter(row => row.status === 'NOT_DUE').length;
  const conflicts = openPromises.filter(row => row.status === 'CONFLICTING_OUTCOMES').length;
  return { visible, pastPromises, openPromises, reviewedContext, summary: { ledgerStatus, pending, conflicts,
    unresolved: openPromises.length - pending, met: pastPromises.filter(row => row.status === 'MET').length,
    missed: pastPromises.filter(row => row.status === 'MISSED').length,
    due: original.size - pending, candidates: own.filter(row => row.review_status === 'CANDIDATE').length } };
}

/** Read-only, source-linked observations. Unknown promise outcomes remain unknown rather than becoming failures or wins. */
export function buildPortfolioEvidenceBook({ stocks = [], filings = [], claims = [], evaluations = [], holdings = [], integratedResults = [], historyDocs = [], ledgerStatus = 'NOT_LOADED', generatedAt = new Date().toISOString() } = {}) {
  const byTicker = new Map();
  const historyByTicker = new Map();
  for (const doc of historyDocs) {
    if (!historyByTicker.has(doc.ticker)) historyByTicker.set(doc.ticker, []);
    historyByTicker.get(doc.ticker).push(doc);
  }
  const holdingsByStock = new Map();
  for (const holding of holdings) {
    if (!holdingsByStock.has(holding.stock_id)) holdingsByStock.set(holding.stock_id, []);
    holdingsByStock.get(holding.stock_id).push(holding);
  }
  for (const row of filings) {
    if (!byTicker.has(row.ticker)) byTicker.set(row.ticker, []);
    byTicker.get(row.ticker).push(row);
  }
  const rows = stocks.map(stock => {
    const ticker = String(stock.ticker || '').toUpperCase();
    const sourceRows = (byTicker.get(ticker) || []).sort(newest);
    const changes = sourcedItems(sourceRows, 'guidance_changes');
    const targets = [
      ...sourcedItems(sourceRows, 'annual_guidance'),
      ...sourcedItems(sourceRows, 'multi_year_targets')
    ].sort((a, b) => dateValue(b.filingDate) - dateValue(a.filingDate)).slice(0, 24);
    const ledger = reviewedLedgerForTicker(ticker, claims, evaluations, generatedAt, ledgerStatus);
    const initiatives = sourcedItems(sourceRows, 'growth_initiatives', 12);
    const commercialDevelopments = [];
    const seenDevelopments = new Set();
    for (const row of sourceRows) {
      const source = sourceOf(row);
      const items = row.event_analysis?.institutional_verdict?.commercial_developments;
      if (source?.sourceStatus !== 'SOURCE_LINKED' || !Array.isArray(items) || dateValue(row.filing_date) > dateValue(generatedAt)) continue;
      for (const item of items) {
        if (!['IN_EXECUTION', 'PIPELINE_DISCLOSURE'].includes(item?.stage) || typeof item.quote !== 'string') continue;
        const key = item.stage + '|' + item.quote.trim().toLowerCase();
        if (seenDevelopments.has(key)) continue;
        seenDevelopments.add(key);
        const url = Number.isInteger(item.page) && item.page > 0 ? source.url.split('#')[0] + '#page=' + item.page : source.url;
        commercialDevelopments.push({ text: item.quote, stage: item.stage, ...source, url });
      }
    }
    const results = mergeIntegratedResults(resultHistory(sourceRows), integratedResults.filter(row => row.stock_id === stock.id), dateValue(generatedAt), historyByTicker.get(ticker) || []);
    const standaloneResults = resultHistory(sourceRows, 'STANDALONE');
    return {
      ticker, companyName: stock.company_name || ticker,
      result: results[0] || null, resultHistory: results,
      standaloneResult: standaloneResults[0] || null,
      ownership: buildOwnershipHistory(holdingsByStock.get(stock.id) || [], { asOf: generatedAt }),
      management: { tone: latestManagementTone(sourceRows), toneHistory: toneHistory(sourceRows), confidence: 'NOT_EVIDENCE_SCORED' },
      guidance: { changes, latestMovement: guidanceMovement(changes), targets, ledgerClaims: ledger.visible,
        pastPromises: ledger.pastPromises, openPromises: ledger.openPromises, reviewedContext: ledger.reviewedContext, reviewedDeliverySummary: ledger.summary, deliveryRank: null,
        deliveryStatus: ledger.pastPromises.length ? 'REVIEWED_SOURCE_LINKED_HISTORY' : 'NO_VERIFIED_OUTCOMES' },
      commentary: { challenges: sourcedItems(sourceRows, 'key_challenges', 6), monitorables: sourcedItems(sourceRows, 'key_monitorables', 6),
        commercialDevelopments: recentDisclosures(commercialDevelopments, generatedAt).slice(0, 8) },
      newInitiatives: initiatives, recentInitiatives: recentDisclosures(initiatives, generatedAt),
      executionEvidence: { financial: sourcedItems(sourceRows, 'financial_performance', 12),
        business: sourcedItems(sourceRows, 'business_performance', 12),
        operational: sourcedItems(sourceRows, 'operational_highlights', 12) }
    };
  });
  rankComparable(rows, 'revenueYoYPct', 'revenueGrowthRank');
  rankComparable(rows.filter(row => row.result?.patBasis === 'OWNERS'), 'patYoYPct', 'patGrowthRank');
  const eligible = rows.filter(r => r.guidance.pastPromises.length >= 2 && r.guidance.reviewedDeliverySummary.unresolved === 0);
  eligible.sort((a, b) => {
    const rate = r => r.guidance.pastPromises.filter(o => o.status === 'MET').length / r.guidance.pastPromises.length;
    return rate(b) - rate(a) || a.ticker.localeCompare(b.ticker);
  });
  let rank = 0;
  eligible.forEach((row, index) => {
    const met = row.guidance.pastPromises.filter(o => o.status === 'MET').length;
    const rate = met / row.guidance.pastPromises.length;
    if (index === 0 || rate !== eligible[index - 1].guidance.deliveryRank?.metRate) rank = index + 1;
    row.guidance.deliveryRank = { rank, cohort: eligible.length, met, judged: row.guidance.pastPromises.length, metRate: rate };
  });
  return { generatedAt, ledgerStatus, note: 'Result ranks compare stored consolidated results from the same quarter only; rows marked LEGACY_SOURCE_REVIEW need source review. Management tone is an unquoted model label, not evidence-backed management confidence; system conviction is separate. Ownership changes are percentage points between adjacent quarters and require a current, valid shareholding row. Stored ownership comes from a secondary import without an original filing snapshot, so it is contextual evidence, not a standalone bullish alert. Promise delivery uses only reviewed original claims and reviewed source-linked outcomes from the new ledger; legacy outcomes are excluded. Unknown is not missed.', stocks: rows };
}

export function portfolioEvidenceMarkdown(report) {
  const lines = ['# Portfolio evidence book', '', `Generated: ${report.generatedAt}`, `Management ledger: ${report.ledgerStatus}`, '', report.note, '',
    '| Share | Latest result quarter | Result history | Source | Revenue YoY / rank | PAT YoY / rank | Latest guidance movement | Promise delivery | Recent initiative mentions (max 12) | Ownership | Management tone (model label) |',
    '|---|---|---:|---|---:|---:|---|---|---:|---|---|'];
  for (const row of report.stocks) {
    const result = row.result;
    const displayedResult = result || row.standaloneResult;
    const rank = r => r ? `${r.rank}/${r.cohort}` : '—';
    const growth = (value, ranking) => value === null || value === undefined ? '—' : `${value}% (${rank(ranking)})`;
    const ownership = row.ownership.status === 'COMPARABLE' ? (row.ownership.allThreeIncreased ? 'all three increased' : 'mixed/flat') : row.ownership.status.toLowerCase();
    const scope = result ? 'consolidated' : row.standaloneResult ? 'standalone only' : 'unavailable';
    const review = row.guidance.reviewedDeliverySummary;
    const delivery = review.due ? `${review.met} met, ${review.missed} missed, ${review.unresolved} unresolved` : 'no reviewed original promises due';
    lines.push(`| ${row.ticker} | ${displayedResult?.periodEnd || 'unavailable'} (${scope}) | ${row.resultHistory.length} consolidated quarter(s) | ${displayedResult?.sourceStatus || '—'} | ${growth(displayedResult?.revenueYoYPct, result?.revenueGrowthRank)} | ${growth(displayedResult?.patYoYPct, result?.patGrowthRank)} | ${row.guidance.latestMovement.direction} | ${delivery} | ${row.recentInitiatives.length} | ${ownership} | ${row.management.tone?.text || 'unavailable'} |`);
  }
  for (const row of report.stocks) {
    lines.push('', `## ${row.ticker} — ${row.companyName}`, '');
    const r = row.result;
    const patLabel = value => value?.patBasis === 'OWNERS' ? 'owners’ PAT' : value?.patBasis === 'GROUP' ? 'group PAT' : 'reported PAT';
    lines.push(r ? `- **Latest stored consolidated result:** ${r.periodEnd}; revenue ₹${r.revenueCr ?? '?'} Cr (${r.revenueYoYPct ?? '?'}% YoY), ${patLabel(r)} ₹${r.patCr ?? '?'} Cr (${r.patYoYPct ?? '?'}% YoY). [Filing](${r.url}); ${r.sourceStatus}.` : '- **Latest stored consolidated result:** unavailable.');
    if (!r && row.standaloneResult) {
      const standalone = row.standaloneResult;
      lines.push(`- **Standalone result only:** ${standalone.periodEnd}; revenue ₹${standalone.revenueCr ?? '?'} Cr (${standalone.revenueYoYPct ?? '?'}% YoY), PAT ₹${standalone.patCr ?? '?'} Cr (${standalone.patYoYPct ?? '?'}% YoY). [Filing](${standalone.url}); ${standalone.sourceStatus}. Excluded from consolidated result ranks; review whether a consolidated statement exists.`);
    }
    lines.push(`- **Stored result history:** ${row.resultHistory.length} quarter(s); limited to source-matched consolidated filings in the report window.`);
    for (const priorResult of row.resultHistory) lines.push(`  - ${priorResult.periodEnd}: revenue YoY ${priorResult.revenueYoYPct ?? '?'}%, ${patLabel(priorResult)} YoY ${priorResult.patYoYPct ?? '?'}% ([filing](${priorResult.url}); ${priorResult.sourceStatus}).`);
    const tone = row.management.tone;
    lines.push(tone ? `- **Management tone (model label):** ${tone.text}; [filing](${tone.url}); ${displayDate(tone.filingDate)}; ${tone.sourceStatus}; no linked supporting quote. **Management confidence:** not evidence scored.` : '- **Management tone:** unavailable. **Management confidence:** not evidence scored.');
    lines.push(`- **Tone history:** ${row.management.toneHistory.length ? '' : 'no recorded tone history.'}`);
    for (const priorTone of row.management.toneHistory) lines.push(`  - ${displayDate(priorTone.filingDate)}: ${priorTone.text} ([filing](${priorTone.url}); ${priorTone.sourceStatus}; model label without quote).`);
    lines.push(`- **Latest guidance movement:** ${row.guidance.latestMovement.direction}${row.guidance.latestMovement.filingDate ? ` (${displayDate(row.guidance.latestMovement.filingDate)})` : ''}; ${row.guidance.latestMovement.direction === 'NO_RECORDED_REVISION' ? 'no revision captured, which does not prove guidance was unchanged.' : 'see filing-linked revisions below.'}`);
    lines.push(`- **Initiatives mentioned in the last 90 days:** ${row.recentInitiatives.length}; these are disclosures, not proof a vertical is new or generating revenue.`);
    const ownership = row.ownership;
    const delta = key => ownership.changesPp[key] === null ? 'unknown' : `${ownership.changesPp[key] > 0 ? '+' : ''}${ownership.changesPp[key]} pp`;
    lines.push(`- **Ownership:** ${ownership.status}; latest ${ownership.latest?.quarter || 'unavailable'}, expected ${ownership.expectedQuarterEnd || 'unavailable'}; promoter ${delta('promoters')}, FII ${delta('fiis')}, DII ${delta('diis')}. ${ownership.allThreeIncreased ? 'All three increased in the adjacent current quarter.' : ''} ${ownership.sourceStatus}; secondary source${ownership.latest?.sourceUrl ? ` [page](${ownership.latest.sourceUrl})` : ' unavailable'}; no official filing attached.`);
    for (const holding of ownership.history.slice(0, 8)) lines.push(`  - ${holding.quarter}: promoter ${holding.promoters ?? '?'}%, FII ${holding.fiis ?? '?'}%, DII ${holding.diis ?? '?'}%; total ${holding.totalPct}%${holding.valid ? '' : ' (invalid total)'}.`);
    for (const [title, items] of [['Guidance revisions', row.guidance.changes], ['Current and historical targets', row.guidance.targets],
      ['Financial evidence extracted from calls', row.executionEvidence.financial], ['Business evidence extracted from calls', row.executionEvidence.business],
      ['Operational evidence extracted from calls', row.executionEvidence.operational],
      ['Commentary risks', row.commentary.challenges], ['What to monitor', row.commentary.monitorables], ['New initiatives', row.newInitiatives]]) {
      lines.push(`- **${title}:** ${items.length ? '' : 'none recorded.'}`);
      for (const item of items) lines.push(`  - ${item.text} ([filing](${item.url}); ${displayDate(item.filingDate)}; coverage ${item.coverage}; ${item.sourceStatus}).`);
    }
    lines.push(`- **Source-linked guidance ledger:** ${row.guidance.ledgerClaims.length ? '' : 'no claims recorded.'}`);
    for (const item of row.guidance.ledgerClaims) lines.push(`  - ${item.targetPeriod} ${item.metric} (${item.businessScope}; ${item.accountingScope}): “${item.quote}” ([source](${item.url}); ${item.reviewStatus === 'REVIEWED' ? 'reviewed' : 'not reviewed'}${item.supersedesClaimId ? `; revises claim ${item.supersedesClaimId}` : ''}).`);
    lines.push(`- **Past promises:** ${row.guidance.pastPromises.length ? '' : 'no reviewed, source-linked outcomes yet; delivery unknown.'}`);
    for (const item of row.guidance.pastPromises) lines.push(`  - ${item.fiscalYear} ${item.kind}: ${item.status}; “${item.originalGuide}” ([original filing](${item.sourceUrl})); outcome “${item.statement}” ([result filing](${item.resultSource})); reviewed ${displayDate(item.judgedAt)}.`);
    for (const item of row.guidance.openPromises) lines.push(`  - ${item.targetPeriod} ${item.metric} (${item.businessScope}, ${item.unit}), due ${item.targetPeriodEnd}. ${item.status.replaceAll('_', ' ').toLowerCase()}. [Original filing](${item.url}).`);
  }
  return lines.join('\n') + '\n';
}

export async function loadPortfolioEvidenceInputs(pool) {
  const { rows: stocks } = await pool.query("SELECT id,ticker,company_name FROM stocks WHERE category IN ('Core','Watchlist') ORDER BY ticker");
  if (!stocks.length) return { stocks, filings: [], claims: [], evaluations: [], holdings: [], ledgerStatus: 'AVAILABLE' };
  const tickers = stocks.map(s => s.ticker);
  const stockIds = stocks.map(s => s.id);
  const [{ rows: filings }, { rows: holdings }, { rows: ledgerTables }] = await Promise.all([
    pool.query(`SELECT x.id,x.ticker,x.filing_date,x.attachment_url,x.deep_dive_status,
      jsonb_build_object('audio_media_url', x.audio_media_url, 'institutional_verdict', jsonb_build_object(
        'source_document', x.verdict->'source_document', 'source_filing', x.verdict->'source_filing',
        'verified_financials', x.verdict->'verified_financials', 'highlight_extraction', x.verdict->'highlight_extraction',
        'commercial_developments', x.verdict->'commercial_developments',
        'concall_highlights', jsonb_build_object(
          'guidance_changes', x.verdict->'concall_highlights'->'guidance_changes',
          'annual_guidance', x.verdict->'concall_highlights'->'annual_guidance',
          'multi_year_targets', x.verdict->'concall_highlights'->'multi_year_targets',
          'growth_initiatives', x.verdict->'concall_highlights'->'growth_initiatives',
          'key_challenges', x.verdict->'concall_highlights'->'key_challenges',
          'key_monitorables', x.verdict->'concall_highlights'->'key_monitorables',
          'management_tone', x.verdict->'concall_highlights'->'management_tone',
          'financial_performance', x.verdict->'concall_highlights'->'financial_performance',
          'business_performance', x.verdict->'concall_highlights'->'business_performance',
          'operational_highlights', x.verdict->'concall_highlights'->'operational_highlights'))) AS event_analysis
      FROM (SELECT ca.id,ca.ticker,ca.filing_date,ca.attachment_url,ca.deep_dive_status,
        ca.event_analysis->>'audio_media_url' AS audio_media_url,
        ca.event_analysis->'institutional_verdict' AS verdict,
        ROW_NUMBER() OVER (PARTITION BY ca.ticker ORDER BY ca.filing_date DESC) AS rn
        FROM corporate_announcements ca WHERE ca.ticker=ANY($1::text[])
          AND ca.filing_date >= NOW()-INTERVAL '730 days'
          AND COALESCE(ca.event_analysis->>'foreign_filing','false')<>'true'
          AND ca.event_analysis->'institutional_verdict' IS NOT NULL) x WHERE x.rn<=40`, [tickers]),
    pool.query("SELECT stock_id,quarter,promoters,fiis,diis,public_holding,others,created_at,source_url,source_sha256,fetched_at FROM shareholding WHERE stock_id=ANY($1::uuid[])", [stockIds]),
    pool.query("SELECT to_regclass('public.management_guidance_claims') AS claims, to_regclass('public.management_guidance_evaluations') AS evaluations, to_regclass('public.integrated_result_evidence') AS integrated, to_regclass('public.guidance_history_documents') AS history")
  ]);
  const integratedResults = ledgerTables[0]?.integrated ? (await pool.query(`SELECT stock_id, published_at, first_verified_at, content_sha256, statement
    FROM integrated_result_evidence WHERE stock_id=ANY($1::uuid[]) AND period_end >= CURRENT_DATE - 730`, [stockIds])).rows : [];
  const historyDocs = ledgerTables[0]?.history ? (await pool.query(`SELECT ticker, filing_date, source_url, statement
    FROM guidance_history_documents WHERE ticker=ANY($1::text[]) AND doc_kind='RESULTS' AND status='COMPLETE'
      AND statement IS NOT NULL AND filing_date >= NOW()-INTERVAL '730 days' ORDER BY filing_date DESC`, [tickers])).rows : [];
  if (!ledgerTables[0]?.claims || !ledgerTables[0]?.evaluations) return { stocks, filings, claims: [], evaluations: [], holdings, integratedResults, historyDocs, ledgerStatus: 'MIGRATION_PENDING' };
  const [{ rows: claims }, { rows: evaluations }] = await Promise.all([
    pool.query(`SELECT c.*, c.target_period_end::text AS target_period_end, a.filing_date AS source_filing_date FROM management_guidance_claims c
      JOIN corporate_announcements a ON a.id=c.source_announcement_id AND a.ticker=c.ticker
      WHERE c.ticker=ANY($1::text[]) AND COALESCE(a.event_analysis->>'foreign_filing','false') <> 'true' ORDER BY c.created_at DESC`, [tickers]),
    pool.query(`SELECT e.*, e.period_end::text AS period_end, a.filing_date AS outcome_filing_date FROM management_guidance_evaluations e
      JOIN management_guidance_claims c ON c.id=e.claim_id
      JOIN corporate_announcements a ON a.id=e.outcome_announcement_id AND a.ticker=c.ticker
      WHERE c.ticker=ANY($1::text[]) AND COALESCE(a.event_analysis->>'foreign_filing','false') <> 'true' ORDER BY e.created_at DESC`, [tickers])
  ]);
  return { stocks, filings, claims, evaluations, holdings, integratedResults, historyDocs, ledgerStatus: 'AVAILABLE' };
}
