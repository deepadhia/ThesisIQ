/**
 * Syncs paceable FIRM forward guidance claims from completed guidance_history_documents into
 * management_guidance_claims as unreviewed CANDIDATE rows, batched within the importer's limits.
 */
import { pool as defaultPool } from '../db/pool.js';
import { extractTextFromPdfUrl } from './announcement.service.js';
import { ledgerClaimToGuide } from './guidance-fulfilment.service.js';
import { importManagementGuidanceCandidates } from './management-guidance-import.service.js';

const VALID_COMPARISONS = new Set(['AT_LEAST', 'AT_MOST', 'RANGE', 'MILESTONE']);
const VALID_ACCOUNTING = new Set(['CONSOLIDATED', 'STANDALONE', 'SEGMENT', 'UNRESOLVED']);
const VALID_SPEAKERS = new Set(['MANAGEMENT', 'ISSUER']);
const BATCH_MAX_SOURCES = 95;
const BATCH_MAX_CLAIMS = 450;

export function fiscalYearFromDate(filingDate) {
  const ist = new Date(Date.parse(filingDate) + 5.5 * 3600000);
  const year = ist.getUTCMonth() + 1 >= 4 ? ist.getUTCFullYear() + 1 : ist.getUTCFullYear();
  return `FY${String(year).slice(2)}`;
}

export function normalizeHistoryClaim(claim, currentFy, companyName, fallbackSourceUrl) {
  const guide = ledgerClaimToGuide(
    { ...claim, tier: 'DISCOVERED_CANDIDATE', sourceUrl: claim.sourceUrl || fallbackSourceUrl },
    { currentFy, companyName }
  );
  if (guide.skip) return null;

  const lo = claim.targetLow == null ? null : Number(claim.targetLow);
  const hi = claim.targetHigh == null ? null : Number(claim.targetHigh);
  if (lo == null && hi == null) return null;

  const comparison = claim.comparison && VALID_COMPARISONS.has(claim.comparison)
    ? (claim.comparison === 'MILESTONE' ? 'AT_LEAST' : claim.comparison)
    : (hi != null && lo != null && hi > lo ? 'RANGE' : 'AT_LEAST');
  const accounting = String(claim.accountingScope || '').toUpperCase();

  return {
    metricKey: String(claim.metricKey),
    businessScope: String(claim.businessScope || 'CONSOLIDATED'),
    accountingScope: VALID_ACCOUNTING.has(accounting) ? accounting : 'UNRESOLVED',
    targetPeriod: String(claim.targetPeriod),
    targetPeriodEnd: claim.targetPeriodEnd || null,
    unit: String(claim.unit),
    targetLow: comparison === 'AT_LEAST' ? (lo ?? hi) : comparison === 'AT_MOST' ? null : lo,
    targetHigh: comparison === 'AT_MOST' ? (hi ?? lo) : comparison === 'RANGE' ? (hi ?? lo) : hi,
    comparison,
    modality: 'FIRM',
    speakerRole: VALID_SPEAKERS.has(claim.speakerRole) ? claim.speakerRole : 'MANAGEMENT',
    sourceQuote: String(claim.sourceQuote)
  };
}

function chunkSources(sources) {
  const batches = [];
  let current = [];
  let currentClaims = 0;
  for (const src of sources) {
    const count = src.claims?.length || 0;
    if (current.length && (current.length >= BATCH_MAX_SOURCES || currentClaims + count > BATCH_MAX_CLAIMS)) {
      batches.push(current);
      current = [];
      currentClaims = 0;
    }
    current.push(src);
    currentClaims += count;
  }
  if (current.length) batches.push(current);
  return batches;
}

export async function syncHistoryClaimsToLedger({
  database = defaultPool, tickers = null, apply = false, extract = extractTextFromPdfUrl,
  importer = importManagementGuidanceCandidates, backupDir = 'scratch/management-guidance-backups'
} = {}) {
  const filterTickers = Array.isArray(tickers) && tickers.length ? tickers.map((t) => String(t).toUpperCase()) : null;
  const { rows: docs } = await database.query(
    `SELECT g.stock_id, g.announcement_id, g.ticker, g.doc_kind, g.filing_date, g.source_url, g.claims, s.company_name
       FROM guidance_history_documents g
       JOIN stocks s ON s.id = g.stock_id
       LEFT JOIN corporate_announcements ca ON ca.id = g.announcement_id AND ca.ticker = g.ticker
      WHERE g.doc_kind IN ('CALL', 'DECK')
        AND g.status = 'COMPLETE'
        AND g.source_url ILIKE 'https://%.pdf%'
        AND jsonb_array_length(COALESCE(g.claims, '[]'::jsonb)) > 0
        AND COALESCE(ca.event_analysis->>'foreign_filing', 'false') <> 'true'
        AND ($1::text[] IS NULL OR g.ticker = ANY($1::text[]))
      ORDER BY g.ticker, g.filing_date`,
    [filterTickers]
  );

  const sources = [];
  for (const doc of docs) {
    const fy = fiscalYearFromDate(doc.filing_date);
    const claims = (doc.claims || [])
      .map((c) => normalizeHistoryClaim(c, fy, doc.company_name, doc.source_url))
      .filter(Boolean);
    if (claims.length) {
      sources.push({
        stockId: doc.stock_id,
        ticker: doc.ticker,
        sourceAnnouncementId: doc.announcement_id,
        sourceUrl: doc.source_url,
        claims
      });
    }
  }

  const byTicker = {};
  for (const s of sources) byTicker[s.ticker] = (byTicker[s.ticker] || 0) + s.claims.length;

  const totalClaims = sources.reduce((sum, s) => sum + s.claims.length, 0);
  if (!sources.length) {
    return { apply, sources: 0, claims: 0, accepted: 0, rejected: 0, inserted: 0, rejections: [], byTicker };
  }

  const textCache = new Map();
  const cachedExtract = async (url, opts) => {
    if (!textCache.has(url)) textCache.set(url, await extract(url, opts));
    return textCache.get(url);
  };

  let accepted = 0;
  let rejected = 0;
  let inserted = 0;
  const acceptedByTicker = {};
  const rejections = [];
  for (const batch of chunkSources(sources)) {
    const res = await importer({ sources: batch }, { database, extract: cachedExtract, apply, backupDir });
    accepted += res.accepted || 0;
    rejected += res.rejected || 0;
    inserted += res.inserted || 0;
    for (const cand of (res.candidates || [])) {
      if (cand?.ticker) acceptedByTicker[cand.ticker] = (acceptedByTicker[cand.ticker] || 0) + 1;
    }
    if (Array.isArray(res.rejections) && res.rejections.length) rejections.push(...res.rejections);
  }
  return { apply, sources: sources.length, claims: totalClaims, accepted, rejected, inserted, rejections, byTicker: Object.keys(acceptedByTicker).length ? acceptedByTicker : byTicker };
}
