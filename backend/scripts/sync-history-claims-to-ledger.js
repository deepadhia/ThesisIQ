import { pool } from '../db/pool.js';
import { extractTextFromPdfUrl } from '../services/announcement.service.js';
import { ledgerClaimToGuide } from '../services/guidance-fulfilment.service.js';
import { importManagementGuidanceCandidates } from '../services/management-guidance-import.service.js';

const VALID_COMPARISONS = new Set(['AT_LEAST', 'AT_MOST', 'RANGE', 'MILESTONE']);
const VALID_ACCOUNTING = new Set(['CONSOLIDATED', 'STANDALONE', 'SEGMENT', 'UNRESOLVED']);
const VALID_SPEAKERS = new Set(['MANAGEMENT', 'ISSUER']);

function fiscalYearFromDate(filingDate) {
  const ist = new Date(Date.parse(filingDate) + 5.5 * 3600000);
  const year = ist.getUTCMonth() + 1 >= 4 ? ist.getUTCFullYear() + 1 : ist.getUTCFullYear();
  return `FY${String(year).slice(2)}`;
}

function normalizeHistoryClaim(claim, currentFy, companyName, fallbackSourceUrl) {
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

/**
 * Import paceable FIRM guidance claims from complete PDF CALL/DECK extractions into
 * management_guidance_claims as CANDIDATE rows via the validated, backed-up ledger importer.
 * Dry-run by default; pass --apply to insert rows.
 */
async function main() {
  const apply = process.argv.includes('--apply');
  try {
    const { rows: docs } = await pool.query(
      `SELECT g.stock_id, g.announcement_id, g.ticker, g.doc_kind, g.filing_date, g.source_url, g.claims,
              s.company_name
         FROM guidance_history_documents g
         JOIN stocks s ON s.id = g.stock_id
        WHERE g.doc_kind IN ('CALL', 'DECK')
          AND g.status = 'COMPLETE'
          AND g.source_url ILIKE 'https://%.pdf%'
          AND jsonb_array_length(COALESCE(g.claims, '[]'::jsonb)) > 0
        ORDER BY g.ticker, g.filing_date`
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

    const totalClaims = sources.reduce((sum, s) => sum + s.claims.length, 0);
    console.log(JSON.stringify({ mode: apply ? 'apply' : 'dry-run', sources: sources.length, claims: totalClaims }));

    const textCache = new Map();
    const cachedExtract = async (url, opts) => {
      if (!textCache.has(url)) textCache.set(url, await extractTextFromPdfUrl(url, opts));
      return textCache.get(url);
    };

    const result = await importManagementGuidanceCandidates(
      { sources },
      { database: pool, extract: cachedExtract, apply }
    );
    console.log(JSON.stringify({
      apply: result.apply,
      accepted: result.accepted,
      rejected: result.rejected,
      inserted: result.inserted,
      rejections: result.rejections
    }));
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
