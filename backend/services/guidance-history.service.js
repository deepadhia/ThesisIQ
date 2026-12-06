/**
 * Guidance history backfill: read two years of each tracked share's earnings calls, investor presentations and results
 * statements ONCE, resumably, so the guidance trajectory (what was guided, raised, cut) and its fulfilment (what the statements
 * then showed) can be judged. Writes only guidance_history_documents / guidance_backfill_jobs. Never sends Telegram, never
 * changes corporate_announcements, never marks anything reviewed.
 *
 * Cost control (free-tier AI): results statements use the deterministic parser (no AI); invitations and cover letters are
 * recognised from their text and skipped without AI; NSE/BSE twins are skipped by content hash; the AI extractor stops the run
 * at the first rate-limit exhaustion and the document is retried on a later run.
 */
import { pool as defaultPool } from '../db/pool.js';
import { documentContentHash, extractPdfTextDetailed, extractTextFromPdfUrl, getConcallType, isEarningsConcallInvite, isSubstantiveConcallTranscript, needsCoverLinkOcr, presentationPdfLinkFromCover,
  syncAnnouncementsForTicker, transcriptPdfLinkFromCover } from './announcement.service.js';
import { detectDocumentUnit, extractDeterministicFinancials, isPlausibleResultPeriod, quarterEndBefore } from './financial-validator.service.js';
import { isResultsOutcomeFiling } from './filing-classifier.service.js';
import { discoverManagementGuidanceCandidates } from './management-guidance-discovery.service.js';
import { measureContext, metricMentionInContext, needsMetricConfirmation } from './guidance-measure-basis.service.js';
import { archiveTranscriptPageFromCover, resolveIssuerTranscriptArchive } from './issuer-transcript-archive.service.js';
import { geminiOcrCooldownUntil } from './ocr-quota.service.js';
import { extractAudioUrlFromFiling } from './audio-transcript-analyzer.service.js';

// .2: full-year (March-quarter) results re-read with page OCR when the text layer fails; only those rows are re-read (see `due`)
// .3: every quarter's results statement may be OCR'd (bounded per run), and the parser builds cumulative EBITDA on PBT before
//     exceptional items and never with a misread cost cell as zero: every older results row is re-read once (no AI unless OCR)
// .4: exclude a re-read result's own saved hash from duplicate detection; retry old DUPLICATE results affected by that bug
// .6: accept abbreviated owners' profit rows, including punctuation, under the profit attribution heading
// .7: a statement read without a provable period goes to page OCR and is never COMPLETE unproven; a recording-only call is
//     transcribed (bounded, only for a quarter with no written transcript); every older-version skipped call cover is re-read
//     once (download only; archive links and recordings the old reader skipped)
// .8: results statements keep the cumulative other income (a rupee target stated on total income is judged on total income);
//     calls and decks are not re-read for it (annotateStoredMeasures re-reads their text without AI)
export const EXTRACTOR_VERSION = 'guidance-history-2026-12-05.8';
/** A recording is transcribed only once its written transcript is overdue (SEBI asks for it within five working days). */
export const AUDIO_MIN_AGE_DAYS = 10;
const RESULTS_REREAD_BEFORE = new Set(['NO_STATEMENT', 'UNREADABLE', 'COMPLETE', 'DUPLICATE']);
export const HISTORY = { minDeckChars: 3000, maxAttempts: 5, retryMinutes: 45 };   // window: historyWindowStart()
const FINAL = new Set(['COMPLETE', 'SKIPPED', 'UNREADABLE', 'DUPLICATE', 'NO_STATEMENT']);
/** Legacy capacity waits and cached page progress can be resumed even if an older reader exhausted the attempt counter. */
export const isResumableOcrDeferral = lastError => lastError === 'OCR_PARTIAL' || /OCR deferred: OCR_(?:RATE_LIMITED|BUSY)\b/.test(String(lastError || ''));

/** What a filing is, from its exchange title, attachment URL, category, and extracted summary. XBRL and pure audio-titled notices are skipped. */
export function classifyHistoryFiling({ title = '', attachment_url = '', filing_category = '', summary = '' } = {}) {
  // NSE uses a dash for a notice with no document. Its archive URL returns 404.
  if (/^https:\/\/nsearchives\.nseindia\.(?:com|in)\/corporate\/-(?:[?#]|$)/i.test(attachment_url)) return null;
  const t = String(title);
  if (/\bxbrl\b/i.test(t) || (/\baudio\b|\brecording\b/i.test(t) && !/\btranscript\b/i.test(t))) return null;
  const urlPath = String(attachment_url || '').split(/[?#]/)[0];
  const isProceduralNotice = /investor[-_ ]?complaints|grievance|shareholding|voting[-_ ]?results?|scrutinizer|postal[-_ ]?ballot|newspaper|agm[-_ ]?notice|notice[-_ ]?of[-_ ]?agm/i.test(`${t} ${urlPath}`);
  if (isProceduralNotice) return null;

  const sum = String(summary || '');
  const isGenericUpdate = /^(?:updates?|general\s+updates?|press\s+release|shareholders\s+meeting|announcement\s+under\s+regulation\s+30\s*\(lodr\)-?updates?)$/i.test(t.trim());

  if (/presentation/i.test(t)) return 'DECK';
  if (/(?:investor|earnings|results|corporate)[-_ ]?presentation|(?:investor|earnings)[-_ ]?deck/i.test(urlPath)) return 'DECK';
  if (isGenericUpdate && /(?:investor|earnings|results)\s+presentation/i.test(sum)) return 'DECK';

  if (/transcript|con[^a-z0-9]{0,3}call|earnings call|investor meet|analyst/i.test(t)) return 'CALL';
  if (/(?:^|[^a-z])(?:transcript|concall|con[-_ ]?call|earnings[-_ ]?call|investor[-_ ]?meet|agm[-_ ]?transcript)/i.test(urlPath)) return 'CALL';
  if (isGenericUpdate && (
    /(?:video|audio)[-_ ]?recor(?:d)?ing|webcast/i.test(urlPath) ||
    /(?:transcript|earnings\s+call|conference\s+call)/i.test(sum) ||
    (filing_category === 'AGM_DISCLOSURE' && /(?:recording|transcript|video|call)/i.test(urlPath))
  )) return 'CALL';

  if (/financial results|outcome of (?:the )?board meeting|board meeting outcome|\bresults\b/i.test(t)) return 'RESULTS';
  // Titles the exchanges actually used for statements: NSE's "Financial Result Updates" (singular) and the integrated filing
  // (live: SBCL / JYOTICNC / MOREPENLAB Dec 2024 were never queued)
  if (/\bfinancial\s+result\b|integrated\s+filing[-\s]*\(?financials?\)?/i.test(t)) return 'RESULTS';
  // A results PDF filed under another subject ("Dividend": HBL Mar 2025) is recognised by its own file name
  if (/financial[-_ ]?results?|outcome[-_ ]?and[-_ ]?(?:financial[-_ ]?)?results?|results?[-_ ]?(?:q[1-4]|fy\s?\d)/i.test(urlPath.split('/').pop() || '')) return 'RESULTS';
  return null;
}

/** Each rupee revenue claim with its measure/anchor, plus surrounding-passage metric confirmation where a quote omits the metric. */
export function annotateMeasures(claims, text) {
  return claims.map(claim => {
    const context = measureContext(claim, text);
    let next = context ? { ...claim, ...context } : claim;
    if (needsMetricConfirmation(next)) next = { ...next, metricConfirmedInContext: metricMentionInContext(next, text) };
    return next;
  });
}

/**
 * Calls and decks read before the measure/context was kept: re-read each one's text (no AI) and annotate pending rupee measures
 * or unstated metric confirmations. Each claim is marked once so nothing is downloaded twice; download failures stay pending.
 */
export async function annotateStoredMeasures({ database = defaultPool, tickers = null, apply = false, extract = extractTextFromPdfUrl,
  limit = 25, log = console.log } = {}) {
  const { rows } = await database.query(`SELECT id, ticker, source_url, claims FROM guidance_history_documents
    WHERE doc_kind IN ('CALL','DECK') AND status IN ('COMPLETE','INCOMPLETE') AND jsonb_typeof(claims) = 'array'
      AND ($1::text[] IS NULL OR ticker = ANY($1::text[])) ORDER BY filing_date`, [tickers]);
  const pendingMeasure = claim => measureContext(claim, '') && !Object.prototype.hasOwnProperty.call(claim, 'ytdAnchorCr');
  const pendingMetric = claim => needsMetricConfirmation(claim) && !Object.prototype.hasOwnProperty.call(claim, 'metricConfirmedInContext');
  const pending = claim => pendingMeasure(claim) || pendingMetric(claim);
  const due = rows.filter(row => Array.isArray(row.claims) && row.claims.some(pending));
  const summary = { candidates: due.length, annotated: 0, anchors: 0, confirmedMetrics: 0, noText: 0, failed: 0 };
  for (const row of due.slice(0, limit)) {
    let text;
    try {
      text = await extract(row.source_url, { allowOcr: false });
    } catch (err) {
      summary.failed++;
      log(`[GUIDANCE MEASURES] ${row.ticker} ${row.source_url}: ${err.message}`);
      continue;
    }
    if (!text?.trim()) summary.noText++;
    const claims = row.claims.map(claim => {
      let next = claim;
      if (pendingMeasure(next)) next = { ...next, ...measureContext(next, text || '') };
      if (pendingMetric(next)) next = { ...next, metricConfirmedInContext: metricMentionInContext(next, text || '') };
      return next;
    });
    summary.anchors += claims.filter((claim, i) => pendingMeasure(row.claims[i]) && claim.ytdAnchorCr).length;
    summary.confirmedMetrics += claims.filter((claim, i) => pendingMetric(row.claims[i]) && claim.metricConfirmedInContext).length;
    if (apply) {
      const { rowCount } = await database.query(`UPDATE guidance_history_documents SET claims = $2::jsonb WHERE id = $1 AND claims = $3::jsonb`,
        [row.id, JSON.stringify(claims), JSON.stringify(row.claims)]);
      if (rowCount) summary.annotated++;
    }
  }
  return summary;
}

/** The statement figures kept for trajectory and fulfilment (numbers and labels only; never raw text). */
export function compactStatement(fin) {
  if (!fin || typeof fin !== 'object') return null;
  const out = {};
  for (const [key, value] of Object.entries(fin)) {
    if (key.startsWith('_')) continue;
    if (typeof value === 'number' || typeof value === 'boolean' || (typeof value === 'string' && value.length <= 40)) out[key] = value;
  }
  return out;
}

/** Read one filing. Pure apart from the injected extract / callLlm. */
export async function readHistoryDocument(doc, { extract = extractTextFromPdfUrl, extractDetailed = extractPdfTextDetailed, ocrFullYear = true,
  ocrQuarters = false, ocrUnreadableCall = false, callLlm, knownHashes = new Set(), resolveArchiveTranscript = resolveIssuerTranscriptArchive,
  transcribeAudio = null, audioDeferred = false } = {}) {
  const base = { stockId: doc.stock_id, ticker: doc.ticker, announcementId: doc.id, docKind: doc.doc_kind, filingDate: doc.filing_date,
    title: doc.title, sourceUrl: doc.attachment_url, extractorVersion: EXTRACTOR_VERSION };
  let text = await extract(doc.attachment_url, { allowOcr: false });
  if (ocrUnreadableCall && doc.doc_kind === 'CALL' && !text?.trim()) {
    const ocr = await extractDetailed(doc.attachment_url, { allowOcr: true });
    base.ocrUsed = true;
    if (/^OCR_/.test(ocr.reason || '')) {
      return { ...base, status: 'INCOMPLETE', lastError: 'call cover OCR deferred: ' + ocr.reason, ocrDeferred: true, ocrReason: ocr.reason };
    }
    text = ocr.text;
  }
  // an image-only results PDF still goes to the OCR step below (full year always; other quarters while the run's OCR cap allows);
  // anything else without text is unreadable here
  const fullYearResults = doc.doc_kind === 'RESULTS' && String(quarterEndBefore(doc.filing_date)).endsWith('-03-31');
  const ocrThis = ocrFullYear && (fullYearResults || ocrQuarters);
  const resultsFiling = doc.doc_kind === 'RESULTS' && classifyHistoryFiling(doc) === 'RESULTS';
  if ((!text || !text.trim()) && resultsFiling && !ocrThis) return { ...base, status: 'UNREADABLE', skipReason: 'NO_TEXT_LAYER', ocrWanted: true };
  if ((!text || !text.trim()) && !(ocrThis && resultsFiling)) return { ...base, status: 'UNREADABLE', skipReason: 'NO_TEXT_LAYER' };
  text = text || '';
  if (doc.doc_kind !== 'RESULTS') {
    let child = transcriptPdfLinkFromCover(text) || presentationPdfLinkFromCover(text);
    const hasTranscriptArchive = doc.doc_kind === 'CALL' && archiveTranscriptPageFromCover(text);
    if (!child && !hasTranscriptArchive && needsCoverLinkOcr(text)) {
      if (!ocrUnreadableCall && !(ocrFullYear && ocrQuarters)) {
        return { ...base, status: 'INCOMPLETE', ocrWanted: true };
      }
      const coverOcr = await extractDetailed(doc.attachment_url, { forceOcr: true, ocrMode: 'cover' });
      base.ocrUsed = true;
      if (/^OCR_/.test(coverOcr.reason || '')) {
        return { ...base, status: 'INCOMPLETE', lastError: 'cover link OCR deferred: ' + coverOcr.reason, ocrDeferred: true,
          ocrReason: coverOcr.reason, ocrRetryAfterMs: coverOcr.retryAfterMs };
      }
      if (coverOcr.text?.trim()) {
        text = coverOcr.text;
        child = transcriptPdfLinkFromCover(text) || presentationPdfLinkFromCover(text);
      }
    }
    let fromAudio = false;
    if (!child && doc.doc_kind === 'CALL' && !isSubstantiveConcallTranscript(text) &&
        getConcallType(doc.title, text, doc.attachment_url) === 'audio') {
      // A recording-only call (no written transcript was ever filed for it) is the only record of what management said that
      // quarter. The caller asks for it to be transcribed only when the quarter has no written transcript; otherwise it is skipped.
      const media = isEarningsConcallInvite(doc.title, text) ? null : extractAudioUrlFromFiling(text, doc.attachment_url);
      const transcribable = media && !/\.pdf(?:[?#]|$)/i.test(media) ? media : null;
      if (transcribable && audioDeferred) return { ...base, status: 'PENDING', audioWanted: true };
      if (!transcribable || typeof transcribeAudio !== 'function') {
        return { ...base, textSha256: documentContentHash(text), textChars: text.length, status: 'SKIPPED', skipReason: 'AUDIO_RECORDING_NOTICE' };
      }
      let spoken;
      try { spoken = await transcribeAudio(transcribable); }
      catch (err) { return { ...base, sourceUrl: transcribable, status: 'INCOMPLETE', audioUsed: true, lastError: `recording transcription: ${err.message}` }; }
      if (!spoken || spoken.trim().length < 1500) {
        return { ...base, sourceUrl: transcribable, status: 'INCOMPLETE', audioUsed: true, lastError: 'recording transcription returned too little text' };
      }
      text = spoken;
      base.sourceUrl = transcribable;
      base.fromAudio = true;
      base.audioUsed = true;
      fromAudio = true;
    }
    if (!child && !fromAudio && doc.doc_kind === 'CALL' && archiveTranscriptPageFromCover(text)) {
      try { child = await resolveArchiveTranscript(text); }
      catch (err) { return { ...base, status: 'INCOMPLETE', lastError: `issuer transcript archive: ${err.message}` }; }
      if (!child) return { ...base, status: 'INCOMPLETE', lastError: 'issuer transcript archive did not identify a unique PDF' };
    }
    if (child) {
      const childText = await extract(child, { allowOcr: false });
      if (!childText || !childText.trim()) return { ...base, sourceUrl: child, status: 'INCOMPLETE', lastError: 'Linked PDF unreadable' };
      text = childText;
      base.sourceUrl = child;
    }
  }
  const hash = text.trim() ? documentContentHash(text) : null;
  const common = { ...base, textSha256: hash, textChars: text.length };
  if (knownHashes.has(`${doc.doc_kind}|${hash}`)) return { ...common, status: 'DUPLICATE', skipReason: 'SAME_TEXT_ALREADY_READ' };
  if (doc.doc_kind === 'RESULTS') {
    const periodEndHint = quarterEndBefore(doc.filing_date);
    let periodMismatch = false;
    const acceptPeriodEnd = periodEnd => {
      const plausible = isPlausibleResultPeriod(periodEnd, doc.filing_date);
      periodMismatch ||= !plausible;
      return plausible;
    };
    const parse = t => { try { return extractDeterministicFinancials(t, { periodEndHint, declaredUnit: detectDocumentUnit(t), acceptPeriodEnd }); } catch { return null; } };
    let fin = parse(text);
    const printsConsolidated = value => /consolidated\s+(?:un-?audited\s+|audited\s+)?financial\s+results|statement\s+of\s+(?:un-?audited\s+|audited\s+)?consolidated/i.test(value);
    let hasConsolidated = printsConsolidated(text);
    const usable = (f, candidateText = '') => Number(f?.revenue) > 0 &&
      (!(hasConsolidated || printsConsolidated(candidateText)) || f.statementScope === 'CONSOLIDATED');
    // When the embedded text layer is scanned noise, the statement is re-read with the same page OCR the live worker uses (shared
    // OCR quota lease and cache); the OCR text is accepted only if the deterministic parser (income identity included) reads it.
    // The full-year (March-quarter) statement, which a guide is judged on, always qualifies; other quarters (in-year pacing,
    // corroboration) only while the run's OCR cap allows. Only filings that look like a results outcome are OCR'd.
    let ocrUsed = false;
    let ocrPeriodUnproven = false;
    // Figures without a provable period cannot be placed in a quarter (a scanned layer that garbles the header dates, live: HBL
    // Dec 2024 "31Dec2d | 30Sep24"). The page OCR reads the printed header; until it does, the read is never COMPLETE.
    const periodUnproven = f => usable(f) && !f.quarterEnded;
    const missingFullYear = f => fullYearResults && usable(f) && !(Number(f?.fyRevenue) > 0);
    const needsOcr = ((!usable(fin) || periodUnproven(fin)) && (hasConsolidated || !text.trim() || isResultsOutcomeFiling({ title: doc.title, text }))) ||
      missingFullYear(fin);
    // OCR would be tried but this run may not (cap reached, quota deferred): the caller leaves the filing due instead of storing a
    // final "no statement" that would never be retried
    if (needsOcr && !ocrThis) return { ...common, status: missingFullYear(fin) ? 'INCOMPLETE' : 'NO_STATEMENT',
      skipReason: periodMismatch ? 'REPORTING_PERIOD_MISMATCH' : periodUnproven(fin) ? 'REPORTING_PERIOD_UNPROVEN'
        : missingFullYear(fin) ? 'FULL_YEAR_COLUMN_MISSING'
        : hasConsolidated ? 'CONSOLIDATED_STATEMENT_UNREADABLE' : 'NO_PARSEABLE_STATEMENT', ocrWanted: true };
    if (needsOcr && ocrThis) {
      ocrUsed = true;
      const requireFullYear = missingFullYear(fin);
      const acceptOcrResult = (candidate, candidateText) => {
        if (!usable(candidate, candidateText)) return false;
        ocrPeriodUnproven ||= !candidate.quarterEnded;
        if (!candidate.quarterEnded) return false;
        return !requireFullYear || Number(candidate.fyRevenue) > 0;
      };
      const ocr = await extractDetailed(doc.attachment_url, { forceOcr: true, acceptOcr: t => acceptOcrResult(parse(t), t) });
      if (/^OCR_/.test(ocr.reason || '')) return { ...common, status: 'INCOMPLETE', lastError: `results statement OCR deferred: ${ocr.reason}`,
        ocrDeferred: true, ocrReason: ocr.reason, ocrRetryAfterMs: ocr.retryAfterMs, ocrUsed };
      const ocrFin = ocr.text ? parse(ocr.text) : null;
      hasConsolidated ||= printsConsolidated(ocr.text || '');
      if (acceptOcrResult(ocrFin, ocr.text || '')) fin = { ...ocrFin, figuresFromOcr: true };
      else if (requireFullYear) fin = { ...fin, fyOcrChecked: true };
    }
    if (!usable(fin)) return { ...common, status: periodMismatch || ocrPeriodUnproven ? 'INCOMPLETE' : 'NO_STATEMENT',
      skipReason: periodMismatch ? 'REPORTING_PERIOD_MISMATCH' : ocrPeriodUnproven ? 'OCR_REPORTING_PERIOD_UNPROVEN'
        : hasConsolidated ? 'CONSOLIDATED_STATEMENT_UNREADABLE' : 'NO_PARSEABLE_STATEMENT', ocrUsed };
    if (periodUnproven(fin)) return { ...common, status: 'INCOMPLETE',
      skipReason: ocrPeriodUnproven ? 'OCR_REPORTING_PERIOD_UNPROVEN' : 'REPORTING_PERIOD_UNPROVEN', ocrUsed };
    return { ...common, status: 'COMPLETE', statement: compactStatement(fin), ocrUsed };
  }
  if (doc.doc_kind === 'CALL' && !base.fromAudio && (isEarningsConcallInvite(doc.title, text) || !isSubstantiveConcallTranscript(text))) {
    return { ...common, status: 'SKIPPED', skipReason: 'NOT_A_TRANSCRIPT' };
  }
  if (doc.doc_kind === 'DECK' && text.length < HISTORY.minDeckChars) return { ...common, status: 'SKIPPED', skipReason: 'NOT_A_PRESENTATION' };
  const found = await discoverManagementGuidanceCandidates({
    source: { stockId: doc.stock_id, ticker: doc.ticker, sourceAnnouncementId: doc.id, sourceUrl: base.sourceUrl, documentKind: doc.doc_kind === 'DECK' ? 'DECK' : 'CONCALL' },
    sourceText: text, callLlm });
  const claims = annotateMeasures(found.input?.sources?.[0]?.claims || [], text);
  return { ...common, status: found.status === 'COMPLETE' ? 'COMPLETE' : 'INCOMPLETE', claims, acceptedCount: claims.length,
    rejectedCount: found.rejected || 0, lastError: found.error || null, rateLimited: Boolean(found.rateLimited), usedLlm: true };
}

/**
 * Start of the history window: 1 April two fiscal years before the current one (IST). In FY27 (Apr 2026 - Mar 2027) that is
 * 1 Apr 2024, so the last two COMPLETED fiscal years (FY25, FY26) are covered from their start: the ORIGINAL guide of a year is
 * given around its first quarter (or in the previous year's last call), and judging management on a later, mid-year version
 * would flatter it. The window rolls forward every April.
 */
export function historyWindowStart(now = new Date()) {
  const ist = new Date(now.getTime() + 5.5 * 3600000);
  const fyStartYear = ist.getUTCMonth() + 1 >= 4 ? ist.getUTCFullYear() : ist.getUTCFullYear() - 1;
  return new Date(`${fyStartYear - 2}-04-01T00:00:00+05:30`);
}
export const requiredWindowDays = (now = new Date()) => Math.ceil((now.getTime() - historyWindowStart(now).getTime()) / 86400000) + 7;

/** Classified filings in the history window, oldest first (original guides before their revisions). */
export async function listHistoryFilings(database, { tickers, since = historyWindowStart() }) {
  const { rows } = await database.query(`SELECT ca.id, ca.stock_id, ca.ticker, ca.title, ca.filing_date, ca.attachment_url,
      ca.filing_category, COALESCE(NULLIF(BTRIM(ca.summary), ''), ca.event_analysis->>'summary', '') AS summary
    FROM corporate_announcements ca JOIN stocks s ON s.ticker = ca.ticker
    WHERE ca.ticker = ANY($1::text[]) AND ca.filing_date >= $2::timestamptz
      AND ca.attachment_url IS NOT NULL AND COALESCE(ca.event_analysis->>'foreign_filing','false') <> 'true'
    ORDER BY ca.filing_date ASC`, [tickers, since.toISOString()]);
  return rows.map(row => ({ ...row, doc_kind: classifyHistoryFiling(row) })).filter(row => row.doc_kind);
}

export async function upsertHistoryDocument(database, r) {
  await database.query(`INSERT INTO guidance_history_documents (stock_id, ticker, announcement_id, doc_kind, filing_date, title, source_url,
      text_sha256, text_chars, status, skip_reason, claims, accepted_count, rejected_count, statement, extractor_version, attempts, last_error,
      next_attempt_at, processed_at, updated_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13,$14,$15::jsonb,$16,1,$17,$18,now(),now())
    ON CONFLICT (announcement_id, doc_kind) DO UPDATE SET source_url=EXCLUDED.source_url, text_sha256=EXCLUDED.text_sha256,
      text_chars=EXCLUDED.text_chars, status=EXCLUDED.status, skip_reason=EXCLUDED.skip_reason, claims=EXCLUDED.claims,
      accepted_count=EXCLUDED.accepted_count, rejected_count=EXCLUDED.rejected_count, statement=EXCLUDED.statement,
      extractor_version=EXCLUDED.extractor_version, attempts=guidance_history_documents.attempts + 1, last_error=EXCLUDED.last_error,
      next_attempt_at=EXCLUDED.next_attempt_at, processed_at=now(), updated_at=now()`,
  [r.stockId, r.ticker, r.announcementId, r.docKind, r.filingDate, r.title, r.sourceUrl, r.textSha256 || null, r.textChars || null,
    r.status, r.skipReason || null, JSON.stringify(r.claims || []), r.acceptedCount || 0, r.rejectedCount || 0,
    r.statement ? JSON.stringify(r.statement) : null, r.extractorVersion, r.lastError ? String(r.lastError).slice(0, 500) : null,
    r.status === 'INCOMPLETE' || r.status === 'FAILED' ? new Date(Date.now() + HISTORY.retryMinutes * 60000) : null]);
}

/** Every tracked share has a job row; a share added later gets one automatically (status PENDING, filings not yet ingested). */
export async function ensureBackfillJobs(database, { tickers = null } = {}) {
  const { rowCount } = await database.query(`INSERT INTO guidance_backfill_jobs (stock_id, ticker)
    SELECT id, ticker FROM stocks WHERE category IN ('Core','Watchlist')
      AND ($1::text[] IS NULL OR ticker = ANY($1::text[])) ON CONFLICT (stock_id) DO NOTHING`, [tickers]);
  return rowCount;
}

/** Remember a confirmed text-layer failure without completing the filing or spending an attempt. */
async function rememberHistoryOcrNeeded(database, doc, partial = false) {
  await database.query(`INSERT INTO public.guidance_history_documents AS h
    (stock_id, ticker, announcement_id, doc_kind, filing_date, title, source_url, status, skip_reason, extractor_version, last_error)
    VALUES ($1,$2,$3,$4,$5,$6,$7,'PENDING','OCR_REQUIRED',$8,$9)
    ON CONFLICT (announcement_id, doc_kind) DO UPDATE SET skip_reason=EXCLUDED.skip_reason,
      last_error=COALESCE(EXCLUDED.last_error,h.last_error), updated_at=now()
    WHERE h.source_url=EXCLUDED.source_url AND h.extractor_version=EXCLUDED.extractor_version
      AND h.status IN ('PENDING','INCOMPLETE','FAILED')
      AND (EXCLUDED.last_error IS NOT NULL OR h.skip_reason IS DISTINCT FROM EXCLUDED.skip_reason)`,
  [doc.stock_id, doc.ticker, doc.id, doc.doc_kind, doc.filing_date, doc.title, doc.attachment_url, EXTRACTOR_VERSION, partial ? 'OCR_PARTIAL' : null]);
}

/**
 * Sync an unchecked fiscal history window and record the date and depth of the completed sweep.
 * Process at most maxSyncs shares per run. Recovered announcements are stored as historical.
 */
export async function ingestPendingShares(database, { sync = syncAnnouncementsForTicker, log = console.log, apply = true, maxSyncs = 2,
  syncTimeoutMs = 10 * 60000, now = new Date(), tickers = null, resyncSources = false } = {}) {
  const start = historyWindowStart(now);
  const needDays = requiredWindowDays(now);
  const { rows } = await database.query(`SELECT j.stock_id, j.ticker
    FROM guidance_backfill_jobs j JOIN stocks s ON s.id = j.stock_id
    WHERE s.category IN ('Core','Watchlist')
      AND (j.filings_ingested_at IS NULL OR j.status = 'INGESTING' OR $3::boolean
        OR j.filings_ingested_at - j.window_days * INTERVAL '24 hours' > $1::timestamptz)
      AND ($2::text[] IS NULL OR j.ticker = ANY($2::text[]))
    ORDER BY j.last_run_at NULLS FIRST, j.created_at`, [start, tickers, resyncSources]);
  const out = [];
  let syncs = 0;
  for (const job of rows) {
    if (tickers && !tickers.includes(job.ticker)) continue;
    if (!apply) { out.push({ ticker: job.ticker, action: 'SYNC_TO_WINDOW_START' }); continue; }
    // a network sync is slow: at most maxSyncs per run, so one share never delays reading the others
    if (syncs >= maxSyncs) { out.push({ ticker: job.ticker, action: 'SYNC_NEXT_RUN' }); continue; }
    syncs++;
    try {
      await database.query("UPDATE guidance_backfill_jobs SET status='INGESTING', last_run_at=now() WHERE stock_id=$1", [job.stock_id]);
      let timer;
      const result = await Promise.race([sync(job.stock_id, job.ticker, needDays, { historical: true }),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`filing sync exceeded ${syncTimeoutMs / 60000} min`)), syncTimeoutMs); })])
        .finally(() => clearTimeout(timer));
      log(`[GUIDANCE HISTORY] ${job.ticker}: synced ${result?.saved ?? 0} filings (${needDays} days, from ${start.toISOString().slice(0, 10)})`);
      await database.query(`UPDATE guidance_backfill_jobs SET status='READING', window_days=$2, last_error=NULL,
        filings_ingested_at=$3 WHERE stock_id=$1`, [job.stock_id, needDays, now]);
      out.push({ ticker: job.ticker, action: 'SYNC_TO_WINDOW_START' });
    } catch (err) {
      await database.query('UPDATE guidance_backfill_jobs SET last_error=$2, last_run_at=now() WHERE stock_id=$1', [job.stock_id, String(err.message).slice(0, 500)]);
      out.push({ ticker: job.ticker, action: 'SYNC_FAILED', error: err.message });
    }
  }
  return out;
}

/**
 * One bounded run. Results statements first (no AI), then calls/decks oldest first. Stops at the deadline, after maxLlmDocs AI
 * documents, or at the first rate-limit exhaustion (that document is retried on a later run).
 */
export async function runGuidanceHistoryBackfill({ database = defaultPool, tickers = null, maxLlmDocs = 40, maxOcrDocs = 3, deadline = null, apply = false,
  revisitSkipped = false, revisitEmpty = false, revisitUnreadable = false, allowOcr = true, transcribeAudio = null, maxAudioDocs = 4,
  extract = extractTextFromPdfUrl, extractDetailed = extractPdfTextDetailed, callLlm, log = console.log } = {}) {
  if (typeof callLlm !== 'function') throw new Error('callLlm is required');
  const list = tickers?.length ? tickers : (await database.query(`SELECT j.ticker FROM guidance_backfill_jobs j JOIN stocks s ON s.id = j.stock_id
      WHERE s.category IN ('Core','Watchlist') AND j.filings_ingested_at IS NOT NULL ORDER BY j.ticker`)).rows.map(r => r.ticker);
  const filings = await listHistoryFilings(database, { tickers: list });
  const { rows: done } = await database.query(`SELECT announcement_id, doc_kind, status, skip_reason, extractor_version, attempts, next_attempt_at, text_sha256, ticker, accepted_count, source_url, last_error, updated_at,
    statement->>'quarterEnded' AS statement_period, statement->>'figuresFromOcr' = 'true' AS statement_from_ocr,
    (statement->>'fyRevenue') IS NULL AS statement_missing_fy, COALESCE(statement->>'fyOcrChecked', 'false') = 'true' AS statement_fy_ocr_checked,
    ((statement->>'revenue')::numeric > 0 AND (statement->>'ytdRevenue')::numeric > (statement->>'revenue')::numeric * 25) AS statement_scale_mismatch
    FROM guidance_history_documents WHERE ticker = ANY($1::text[])`, [list]);
  const state = new Map(done.map(r => [`${r.announcement_id}|${r.doc_kind}`, r]));
  const due = filings.filter(f => {
    const s = state.get(`${f.id}|${f.doc_kind}`);
    if (!s) return true;
    const emptyRead = revisitEmpty && f.doc_kind !== 'RESULTS' && s.status === 'COMPLETE' && Number(s.accepted_count) === 0;
    const unreadableCall = revisitUnreadable && f.doc_kind === 'CALL' && s.status === 'UNREADABLE';
    // an older reader skipped covers this one can follow (issuer archive pages) or transcribe (recordings): each is re-read once
    const skippedCallCover = f.doc_kind === 'CALL' && s.status === 'SKIPPED' &&
      ((revisitSkipped && s.skip_reason === 'NOT_A_TRANSCRIPT') || s.extractor_version !== EXTRACTOR_VERSION);
    const missingFy = s.statement_missing_fy ?? (Boolean(s.statement) && !(Number(s.statement?.fyRevenue) > 0));
    const scaleMismatch = s.statement_scale_mismatch ?? (Number(s.statement?.revenue) > 0 && Number(s.statement?.ytdRevenue) > Number(s.statement?.revenue) * 25);
    const missingFullYearResult = f.doc_kind === 'RESULTS' && s.status === 'COMPLETE' &&
      String(s.statement_period || '').endsWith('-03-31') && missingFy && !s.statement_fy_ocr_checked;
    const staleResult = f.doc_kind === 'RESULTS' && s.status === 'COMPLETE' &&
      ((s.statement_from_ocr && !s.statement_period) || !isPlausibleResultPeriod(s.statement_period, f.filing_date) || missingFullYearResult || scaleMismatch);
    if (staleResult) return true;
    if (FINAL.has(s.status) && s.extractor_version === EXTRACTOR_VERSION && !emptyRead && !unreadableCall && !skippedCallCover) return false;
    // an older version's final row is re-read only where the new version can do better: results statements (OCR for every
    // quarter, corrected cumulative EBITDA). Calls and decks are never re-read for a parser change (they cost AI reads).
    if (FINAL.has(s.status) && !(f.doc_kind === 'RESULTS' && RESULTS_REREAD_BEFORE.has(s.status)) && !skippedCallCover && !emptyRead && !unreadableCall) return false;
    if (s.attempts >= HISTORY.maxAttempts && !isResumableOcrDeferral(s.last_error)) return false;
    return !s.next_attempt_at || Date.parse(s.next_attempt_at) <= Date.now();
  });
  // A prior COMPLETE result can be due for a new extractor version. Its saved hash must not make the same
  // announcement appear to be a duplicate of itself; another completed announcement may still deduplicate it.
  const dueKeys = new Set(due.map(f => `${f.id}|${f.doc_kind}`));
  const hashes = new Map();
  for (const r of done) if (r.text_sha256 && FINAL.has(r.status) && r.status !== 'DUPLICATE' &&
      !dueKeys.has(`${r.announcement_id}|${r.doc_kind}`)) {
    (hashes.get(r.ticker) || hashes.set(r.ticker, new Set()).get(r.ticker)).add(`${r.doc_kind}|${r.text_sha256}`);
  }
  // results first (no AI), full-year (March-quarter) statements before other quarters so they get the run's OCR first
  const isFullYear = f => f.doc_kind === 'RESULTS' && String(quarterEndBefore(f.filing_date)).endsWith('-03-31');
  const lastPartial = filing => {
    const previous = state.get(`${filing.id}|${filing.doc_kind}`);
    return previous?.last_error === 'OCR_PARTIAL' && previous.source_url === filing.attachment_url &&
      previous.extractor_version === EXTRACTOR_VERSION ? Date.parse(previous.updated_at) || 0 : 0;
  };
  // A long scan retains its cached pages, but yields the next batch to statements that have waited longer.
  const results = due.filter(f => f.doc_kind === 'RESULTS').sort((a,b) => lastPartial(a) - lastPartial(b));
  const ordered = [...results.filter(isFullYear), ...results.filter(f => !isFullYear(f)), ...due.filter(f => f.doc_kind !== 'RESULTS')];
  const summary = { tickers: list.length, due: ordered.length, read: 0, llmDocs: 0, ocrDocs: 0, waitingForOcr: 0,
    ocrDeferrals: {}, knownOcrWaits: 0, audioDocs: 0, waitingForAudio: 0, byStatus: {}, stoppedBy: null };
  // A quarter whose call was already read from a written transcript (or an earlier recording) never needs a recording transcribed.
  const callQuarter = f => `${f.ticker}|${quarterEndBefore(f.filing_date)}`;
  const coveredCalls = new Set();
  const filingById = new Map(filings.map(f => [`${f.id}|${f.doc_kind}`, f]));
  for (const r of done) {
    const filing = filingById.get(`${r.announcement_id}|${r.doc_kind}`);
    if (filing && r.doc_kind === 'CALL' && ['COMPLETE', 'INCOMPLETE'].includes(r.status) && r.text_sha256) coveredCalls.add(callQuarter(filing));
  }
  let ocrAllowed = true;
  let ocrBusyUntil = 0;
  if (apply && allowOcr && results.length) {
    try {
      if (await geminiOcrCooldownUntil(database) > Date.now()) {
        ocrAllowed = false;
        log('[GUIDANCE HISTORY] Gemini OCR is already cooling down');
      }
    } catch (err) {
      log('[GUIDANCE HISTORY] Could not read OCR cooldown: ' + err.message);
    }
  }
  const finishedThisRun = [];
  const failedRead = (doc, err) => ({ stockId: doc.stock_id, ticker: doc.ticker, announcementId: doc.id, docKind: doc.doc_kind, filingDate: doc.filing_date,
    title: doc.title, sourceUrl: doc.attachment_url, extractorVersion: EXTRACTOR_VERSION, status: 'FAILED', lastError: err.message });
  /** Store one finished read and keep the run's counters; returns true when the run must stop (AI rate limit). */
  const record = async (doc, result) => {
    await upsertHistoryDocument(database, result);
    if (result.textSha256 && FINAL.has(result.status) && result.status !== 'DUPLICATE') (hashes.get(doc.ticker) || hashes.set(doc.ticker, new Set()).get(doc.ticker)).add(`${doc.doc_kind}|${result.textSha256}`);
    if (doc.doc_kind === 'CALL' && ['COMPLETE', 'INCOMPLETE'].includes(result.status) && result.textSha256) coveredCalls.add(callQuarter(doc));
    summary.read++;
    if (FINAL.has(result.status)) finishedThisRun.push(doc.ticker);
    if (result.usedLlm) summary.llmDocs++;
    if (result.audioUsed) summary.audioDocs++;
    summary.byStatus[result.status] = (summary.byStatus[result.status] || 0) + 1;
    log(`[GUIDANCE HISTORY] ${doc.ticker} ${String(doc.filing_date?.toISOString?.() || doc.filing_date).slice(0, 10)} ${doc.doc_kind} ${result.status}${result.skipReason ? ` (${result.skipReason})` : ''}${result.fromAudio ? ' from recording' : ''}${result.acceptedCount ? ` ${result.acceptedCount} claims` : ''}`);
    return Boolean(result.rateLimited);
  };
  // Recordings found in this pass are transcribed after it, once every written transcript in the batch has had its chance.
  const recordings = [];
  for (const doc of ordered) {
    if (deadline && Date.now() >= deadline) { summary.stoppedBy = 'DEADLINE'; break; }
    if (doc.doc_kind !== 'RESULTS' && summary.llmDocs >= maxLlmDocs) { summary.stoppedBy = 'LLM_BUDGET'; break; }
    if (!apply) { summary.byStatus.WOULD_READ = (summary.byStatus.WOULD_READ || 0) + 1; continue; }
    const previous = state.get(`${doc.id}|${doc.doc_kind}`);
    const ocrReady = ocrAllowed && Date.now() >= ocrBusyUntil;
    const knownOcr = doc.doc_kind === 'RESULTS' && previous?.skip_reason === 'OCR_REQUIRED' &&
      previous.source_url === doc.attachment_url && previous.extractor_version === EXTRACTOR_VERSION;
    if (knownOcr && (!allowOcr || !ocrReady || (!isFullYear(doc) && summary.ocrDocs >= maxOcrDocs))) {
      summary.waitingForOcr++;
      summary.knownOcrWaits++;
      continue;
    }
    let result;
    try {
      result = await readHistoryDocument(doc, { extract, extractDetailed, ocrFullYear: allowOcr && ocrReady,
        ocrQuarters: allowOcr && summary.ocrDocs < maxOcrDocs,
        ocrUnreadableCall: revisitUnreadable && allowOcr && ocrReady && summary.ocrDocs < maxOcrDocs,
        callLlm, knownHashes: hashes.get(doc.ticker) || new Set(), audioDeferred: doc.doc_kind === 'CALL' && !coveredCalls.has(callQuarter(doc)) });
    } catch (err) {
      result = failedRead(doc, err);
    }
    if (result.audioWanted) { recordings.push(doc); continue; }
    if (result.ocrWanted) {
      summary.waitingForOcr++;
      if (allowOcr && !ocrReady) await rememberHistoryOcrNeeded(database, doc);
      continue;
    }
    if (result.ocrUsed && !isFullYear(doc)) summary.ocrDocs++;
    if (result.ocrReason) {
      const sharedPause = ['OCR_RATE_LIMITED', 'OCR_BUSY'].includes(result.ocrReason);
      summary.ocrDeferrals[result.ocrReason] = (summary.ocrDeferrals[result.ocrReason] || 0) + 1;
      if (sharedPause) {
        if (result.ocrReason === 'OCR_BUSY') {
          ocrBusyUntil = Date.now() + Math.max(1000, Number(result.ocrRetryAfterMs) || 15000);
        } else {
          ocrAllowed = false;
        }
        if (doc.doc_kind === 'RESULTS' && !knownOcr) await rememberHistoryOcrNeeded(database, doc);
      }
      // The quota gate manages shared cooldown; partially read pages are cached. Neither consumed a filing retry.
      if (sharedPause || result.ocrReason === 'OCR_PARTIAL') {
        if (result.ocrReason === 'OCR_PARTIAL' && doc.doc_kind === 'RESULTS') await rememberHistoryOcrNeeded(database, doc, true);
        summary.waitingForOcr++;
        log('[GUIDANCE HISTORY] ' + doc.ticker + ' ' + doc.doc_kind + ' deferred (' + result.ocrReason + ')');
        continue;
      }
    }
    if (await record(doc, result)) { summary.stoppedBy = 'RATE_LIMITED'; break; }
  }
  // Recording-only calls: skipped where a written transcript covers the quarter; otherwise transcribed (bounded per run) once the
  // written transcript is overdue. Anything not done here stays due for a later run.
  for (const doc of recordings) {
    if (summary.stoppedBy) { summary.waitingForAudio++; continue; }
    if (deadline && Date.now() >= deadline) { summary.stoppedBy = 'DEADLINE'; summary.waitingForAudio++; continue; }
    const covered = coveredCalls.has(callQuarter(doc));
    const ageDays = (Date.now() - Date.parse(doc.filing_date)) / 86400000;
    const canTranscribe = typeof transcribeAudio === 'function' && ageDays >= AUDIO_MIN_AGE_DAYS &&
      summary.audioDocs < maxAudioDocs && summary.llmDocs < maxLlmDocs;
    if (!covered && !canTranscribe) { summary.waitingForAudio++; continue; }
    let result;
    try {
      result = await readHistoryDocument(doc, { extract, extractDetailed, ocrFullYear: false, callLlm, knownHashes: hashes.get(doc.ticker) || new Set(),
        transcribeAudio: covered ? null : transcribeAudio });
    } catch (err) {
      result = failedRead(doc, err);
    }
    if (await record(doc, result)) summary.stoppedBy = 'RATE_LIMITED';
  }
  // The total is every classified filing in the window (read or not), and "done" counts only those that need nothing more
  // (final, and not due again for this extractor version). Counting only rows already read made a share look COMPLETE while
  // hundreds of its filings were still due.
  if (apply) {
    const remaining = new Map(), total = new Map();
    for (const f of filings) total.set(f.ticker, (total.get(f.ticker) || 0) + 1);
    for (const f of filings) {
      const key = f.id + '|' + f.doc_kind;
      if (dueKeys.has(key) || !FINAL.has(state.get(key)?.status)) {
        remaining.set(f.ticker, (remaining.get(f.ticker) || 0) + 1);
      }
    }
    for (const ticker of finishedThisRun) remaining.set(ticker, Math.max(0, (remaining.get(ticker) || 0) - 1));
    const rows = list.map((ticker) => ({ ticker, total: total.get(ticker) || 0, done: Math.max(0, (total.get(ticker) || 0) - (remaining.get(ticker) || 0)) }));
    await database.query(`UPDATE guidance_backfill_jobs j SET last_run_at = now(), documents_total = c.total, documents_done = c.done,
        status = CASE WHEN j.status = 'INGESTING' OR j.filings_ingested_at IS NULL THEN j.status
          WHEN c.done >= c.total THEN 'COMPLETE' ELSE 'READING' END,
        completed_at = CASE WHEN j.status = 'INGESTING' OR j.filings_ingested_at IS NULL THEN NULL
          WHEN c.done >= c.total THEN COALESCE(j.completed_at, now()) ELSE NULL END
      FROM jsonb_to_recordset($1::jsonb) AS c(ticker text, total int, done int) WHERE c.ticker = j.ticker`, [JSON.stringify(rows)]);
  }
  return summary;
}

/** Stored history for the trajectory report (read-only). */
export async function loadGuidanceHistory(database, { tickers = null } = {}) {
  const { rows } = await database.query(`SELECT ticker, announcement_id, doc_kind, filing_date, title, source_url, status, skip_reason, claims, statement,
      accepted_count, rejected_count FROM guidance_history_documents WHERE ($1::text[] IS NULL OR ticker = ANY($1::text[])) ORDER BY ticker, filing_date`, [tickers]);
  const jobs = (await database.query('SELECT ticker, status, documents_total, documents_done, filings_ingested_at, last_run_at, last_error FROM guidance_backfill_jobs')).rows;
  return { documents: rows, jobs };
}
