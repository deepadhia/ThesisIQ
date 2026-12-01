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
import { documentContentHash, extractPdfTextDetailed, extractTextFromPdfUrl, isSubstantiveConcallTranscript, presentationPdfLinkFromCover,
  syncAnnouncementsForTicker, transcriptPdfLinkFromCover } from './announcement.service.js';
import { detectDocumentUnit, extractDeterministicFinancials, quarterEndBefore } from './financial-validator.service.js';
import { isResultsOutcomeFiling } from './filing-classifier.service.js';
import { discoverManagementGuidanceCandidates } from './management-guidance-discovery.service.js';

// .2: full-year (March-quarter) results re-read with page OCR when the text layer fails; only those rows are re-read (see `due`)
export const EXTRACTOR_VERSION = 'guidance-history-2026-12-02.2';
export const HISTORY = { windowDays: 730, minDeckChars: 3000, maxAttempts: 5, retryMinutes: 45 };
const FINAL = new Set(['COMPLETE', 'SKIPPED', 'UNREADABLE', 'DUPLICATE', 'NO_STATEMENT']);

/** What a filing is, from its exchange title. XBRL attachments and recordings are not read here. */
export function classifyHistoryFiling({ title = '' } = {}) {
  const t = String(title);
  if (/\bxbrl\b/i.test(t) || /\baudio\b|\brecording\b/i.test(t)) return null;
  if (/presentation/i.test(t)) return 'DECK';
  if (/transcript|con[^a-z0-9]{0,3}call|earnings call|investor meet|analyst/i.test(t)) return 'CALL';
  if (/financial results|outcome of (?:the )?board meeting|board meeting outcome|\bresults\b/i.test(t)) return 'RESULTS';
  return null;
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
  callLlm, knownHashes = new Set() } = {}) {
  const base = { stockId: doc.stock_id, ticker: doc.ticker, announcementId: doc.id, docKind: doc.doc_kind, filingDate: doc.filing_date,
    title: doc.title, sourceUrl: doc.attachment_url, extractorVersion: EXTRACTOR_VERSION };
  let text = await extract(doc.attachment_url, { allowOcr: false });
  // an image-only full-year results PDF still goes to the OCR step below; anything else without text is unreadable here
  const fullYearResults = doc.doc_kind === 'RESULTS' && String(quarterEndBefore(doc.filing_date)).endsWith('-03-31');
  if ((!text || !text.trim()) && !(fullYearResults && ocrFullYear && classifyHistoryFiling(doc) === 'RESULTS')) return { ...base, status: 'UNREADABLE', skipReason: 'NO_TEXT_LAYER' };
  text = text || '';
  if (doc.doc_kind !== 'RESULTS') {
    const child = transcriptPdfLinkFromCover(text) || presentationPdfLinkFromCover(text);
    if (child) {
      const childText = await extract(child, { allowOcr: false });
      if (!childText || !childText.trim()) return { ...base, sourceUrl: child, status: 'UNREADABLE', skipReason: 'LINKED_PDF_UNREADABLE' };
      text = childText;
      base.sourceUrl = child;
    }
  }
  const hash = text.trim() ? documentContentHash(text) : null;
  const common = { ...base, textSha256: hash, textChars: text.length };
  if (knownHashes.has(`${doc.doc_kind}|${hash}`)) return { ...common, status: 'DUPLICATE', skipReason: 'SAME_TEXT_ALREADY_READ' };
  if (doc.doc_kind === 'RESULTS') {
    const periodEndHint = quarterEndBefore(doc.filing_date);
    const parse = t => { try { return extractDeterministicFinancials(t, { periodEndHint, declaredUnit: detectDocumentUnit(text) }); } catch { return null; } };
    let fin = parse(text);
    const hasConsolidated = /consolidated\s+(?:un-?audited\s+|audited\s+)?financial\s+results|statement\s+of\s+(?:un-?audited\s+|audited\s+)?consolidated/i.test(text);
    const usable = f => Number(f?.revenue) > 0 && (!hasConsolidated || f.statementScope === 'CONSOLIDATED');
    // The full-year (March-quarter) statement is what a guide is judged on. When its embedded text layer is scanned noise, it is
    // re-read with the same page OCR the live worker uses (shared OCR budget/quota/cache). Other quarters are not OCR'd here.
    if (!usable(fin) && fullYearResults && ocrFullYear && (!text.trim() || isResultsOutcomeFiling({ title: doc.title, text }))) {
      const ocr = await extractDetailed(doc.attachment_url, { forceOcr: true, acceptOcr: t => usable(parse(t)) });
      if (/^OCR_/.test(ocr.reason || '')) return { ...common, status: 'INCOMPLETE', lastError: `full-year statement OCR deferred: ${ocr.reason}`, ocrDeferred: true };
      const ocrFin = ocr.text ? parse(ocr.text) : null;
      if (usable(ocrFin) || (!fin && Number(ocrFin?.revenue) > 0)) fin = { ...ocrFin, figuresFromOcr: true };
    }
    if (!fin || !(Number(fin.revenue) > 0)) return { ...common, status: 'NO_STATEMENT', skipReason: 'NO_PARSEABLE_STATEMENT' };
    return { ...common, status: 'COMPLETE', statement: compactStatement(fin) };
  }
  if (doc.doc_kind === 'CALL' && !isSubstantiveConcallTranscript(text)) return { ...common, status: 'SKIPPED', skipReason: 'NOT_A_TRANSCRIPT' };
  if (doc.doc_kind === 'DECK' && text.length < HISTORY.minDeckChars) return { ...common, status: 'SKIPPED', skipReason: 'NOT_A_PRESENTATION' };
  const found = await discoverManagementGuidanceCandidates({
    source: { stockId: doc.stock_id, ticker: doc.ticker, sourceAnnouncementId: doc.id, sourceUrl: base.sourceUrl, documentKind: doc.doc_kind === 'DECK' ? 'DECK' : 'CONCALL' },
    sourceText: text, callLlm });
  const claims = (found.input?.sources?.[0]?.claims || []);
  return { ...common, status: found.status === 'COMPLETE' ? 'COMPLETE' : 'INCOMPLETE', claims, acceptedCount: claims.length,
    rejectedCount: found.rejected || 0, lastError: found.error || null, rateLimited: Boolean(found.rateLimited), usedLlm: true };
}

/** Classified 2-year filings of the given shares, oldest first (original guides before their revisions). */
export async function listHistoryFilings(database, { tickers, windowDays = HISTORY.windowDays }) {
  const { rows } = await database.query(`SELECT ca.id, ca.stock_id, ca.ticker, ca.title, ca.filing_date, ca.attachment_url
    FROM corporate_announcements ca JOIN stocks s ON s.ticker = ca.ticker
    WHERE ca.ticker = ANY($1::text[]) AND ca.filing_date >= now() - ($2::int * interval '1 day')
      AND ca.attachment_url IS NOT NULL AND COALESCE(ca.event_analysis->>'foreign_filing','false') <> 'true'
    ORDER BY ca.filing_date ASC`, [tickers, windowDays]);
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
export async function ensureBackfillJobs(database) {
  const { rowCount } = await database.query(`INSERT INTO guidance_backfill_jobs (stock_id, ticker)
    SELECT id, ticker FROM stocks WHERE category IN ('Core','Watchlist') ON CONFLICT (stock_id) DO NOTHING`);
  return rowCount;
}

/**
 * A share whose job has never ingested filings gets its 2-year exchange history synced first (saved as already-sent, so no
 * Telegram). Shares tracked before this job existed already hold their history and are marked ingested without a fetch when
 * they have at least a year of stored filings.
 */
export async function ingestPendingShares(database, { sync = syncAnnouncementsForTicker, log = console.log, apply = true, maxSyncs = 1, syncTimeoutMs = 10 * 60000 } = {}) {
  const { rows } = await database.query(`SELECT j.stock_id, j.ticker, j.window_days,
      (SELECT min(filing_date) FROM corporate_announcements ca WHERE ca.ticker = j.ticker) AS first_filing
    FROM guidance_backfill_jobs j WHERE j.filings_ingested_at IS NULL ORDER BY j.created_at`);
  const out = [];
  let syncs = 0;
  for (const job of rows) {
    const haveYear = job.first_filing && Date.parse(job.first_filing) <= Date.now() - 365 * 86400000;
    if (!apply) { out.push({ ticker: job.ticker, action: haveYear ? 'MARK_INGESTED' : 'SYNC_2Y' }); continue; }
    // a network sync is slow: at most maxSyncs per run, so one new share never delays reading the others
    if (!haveYear && syncs >= maxSyncs) { out.push({ ticker: job.ticker, action: 'SYNC_NEXT_RUN' }); continue; }
    if (!haveYear) syncs++;
    try {
      if (!haveYear) {
        await database.query("UPDATE guidance_backfill_jobs SET status='INGESTING', last_run_at=now() WHERE stock_id=$1", [job.stock_id]);
        // the exchange fetch has no timeout of its own; never let it hold the run (the job stays un-ingested and retries next run)
        let timer;
        const result = await Promise.race([sync(job.stock_id, job.ticker, job.window_days),
          new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`filing sync exceeded ${syncTimeoutMs / 60000} min`)), syncTimeoutMs); })])
          .finally(() => clearTimeout(timer));
        log(`[GUIDANCE HISTORY] ${job.ticker}: synced ${result?.saved ?? 0} filings (${job.window_days} days)`);
      }
      await database.query("UPDATE guidance_backfill_jobs SET status='READING', filings_ingested_at=now(), last_error=NULL WHERE stock_id=$1", [job.stock_id]);
      out.push({ ticker: job.ticker, action: haveYear ? 'MARK_INGESTED' : 'SYNC_2Y' });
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
export async function runGuidanceHistoryBackfill({ database = defaultPool, tickers = null, maxLlmDocs = 40, deadline = null, apply = false,
  extract = extractTextFromPdfUrl, extractDetailed = extractPdfTextDetailed, callLlm, log = console.log } = {}) {
  if (typeof callLlm !== 'function') throw new Error('callLlm is required');
  const list = tickers?.length ? tickers : (await database.query(`SELECT j.ticker FROM guidance_backfill_jobs j JOIN stocks s ON s.id = j.stock_id
      WHERE s.category IN ('Core','Watchlist') AND j.filings_ingested_at IS NOT NULL ORDER BY j.ticker`)).rows.map(r => r.ticker);
  const filings = await listHistoryFilings(database, { tickers: list });
  const { rows: done } = await database.query(`SELECT announcement_id, doc_kind, status, extractor_version, attempts, next_attempt_at, text_sha256, ticker
    FROM guidance_history_documents WHERE ticker = ANY($1::text[])`, [list]);
  const state = new Map(done.map(r => [`${r.announcement_id}|${r.doc_kind}`, r]));
  const hashes = new Map();
  for (const r of done) if (r.text_sha256 && FINAL.has(r.status) && r.status !== 'DUPLICATE') (hashes.get(r.ticker) || hashes.set(r.ticker, new Set()).get(r.ticker)).add(`${r.doc_kind}|${r.text_sha256}`);
  const due = filings.filter(f => {
    const s = state.get(`${f.id}|${f.doc_kind}`);
    if (!s) return true;
    if (FINAL.has(s.status) && s.extractor_version === EXTRACTOR_VERSION) return false;
    // an older version's final row is re-read only where the new version can do better: an unparsed full-year results filing
    if (FINAL.has(s.status) && !(f.doc_kind === 'RESULTS' && ['NO_STATEMENT', 'UNREADABLE'].includes(s.status) &&
      String(quarterEndBefore(f.filing_date)).endsWith('-03-31'))) return false;
    if (s.attempts >= HISTORY.maxAttempts) return false;
    return !s.next_attempt_at || Date.parse(s.next_attempt_at) <= Date.now();
  });
  const ordered = [...due.filter(f => f.doc_kind === 'RESULTS'), ...due.filter(f => f.doc_kind !== 'RESULTS')];
  const summary = { tickers: list.length, due: ordered.length, read: 0, llmDocs: 0, byStatus: {}, stoppedBy: null };
  let ocrAllowed = true;
  for (const doc of ordered) {
    if (deadline && Date.now() >= deadline) { summary.stoppedBy = 'DEADLINE'; break; }
    if (doc.doc_kind !== 'RESULTS' && summary.llmDocs >= maxLlmDocs) { summary.stoppedBy = 'LLM_BUDGET'; break; }
    if (!apply) { summary.byStatus.WOULD_READ = (summary.byStatus.WOULD_READ || 0) + 1; continue; }
    let result;
    try {
      result = await readHistoryDocument(doc, { extract, extractDetailed, ocrFullYear: ocrAllowed, callLlm, knownHashes: hashes.get(doc.ticker) || new Set() });
    } catch (err) {
      result = { stockId: doc.stock_id, ticker: doc.ticker, announcementId: doc.id, docKind: doc.doc_kind, filingDate: doc.filing_date, title: doc.title,
        sourceUrl: doc.attachment_url, extractorVersion: EXTRACTOR_VERSION, status: 'FAILED', lastError: err.message };
    }
    await upsertHistoryDocument(database, result);
    if (result.textSha256 && FINAL.has(result.status) && result.status !== 'DUPLICATE') (hashes.get(doc.ticker) || hashes.set(doc.ticker, new Set()).get(doc.ticker)).add(`${doc.doc_kind}|${result.textSha256}`);
    summary.read++;
    if (result.usedLlm) summary.llmDocs++;
    summary.byStatus[result.status] = (summary.byStatus[result.status] || 0) + 1;
    log(`[GUIDANCE HISTORY] ${doc.ticker} ${String(doc.filing_date?.toISOString?.() || doc.filing_date).slice(0, 10)} ${doc.doc_kind} ${result.status}${result.skipReason ? ` (${result.skipReason})` : ''}${result.acceptedCount ? ` ${result.acceptedCount} claims` : ''}`);
    if (result.ocrDeferred) ocrAllowed = false;   // OCR quota/budget reached: no more OCR this run, text-only reading continues
    if (result.rateLimited) { summary.stoppedBy = 'RATE_LIMITED'; break; }
  }
  if (apply) await database.query(`UPDATE guidance_backfill_jobs j SET last_run_at = now(),
      documents_total = c.total, documents_done = c.done,
      status = CASE WHEN j.filings_ingested_at IS NULL THEN j.status WHEN c.total > 0 AND c.done >= c.total THEN 'COMPLETE' ELSE 'READING' END,
      completed_at = CASE WHEN c.total > 0 AND c.done >= c.total THEN COALESCE(j.completed_at, now()) ELSE NULL END
    FROM (SELECT ticker, count(*) AS total, count(*) FILTER (WHERE status IN ('COMPLETE','SKIPPED','UNREADABLE','DUPLICATE','NO_STATEMENT')) AS done
      FROM guidance_history_documents GROUP BY ticker) c WHERE c.ticker = j.ticker AND j.ticker = ANY($1::text[])`, [list]);
  return summary;
}

/** Stored history for the trajectory report (read-only). */
export async function loadGuidanceHistory(database, { tickers = null } = {}) {
  const { rows } = await database.query(`SELECT ticker, announcement_id, doc_kind, filing_date, title, source_url, status, skip_reason, claims, statement,
      accepted_count, rejected_count FROM guidance_history_documents WHERE ($1::text[] IS NULL OR ticker = ANY($1::text[])) ORDER BY ticker, filing_date`, [tickers]);
  const jobs = (await database.query('SELECT ticker, status, documents_total, documents_done, filings_ingested_at, last_run_at, last_error FROM guidance_backfill_jobs')).rows;
  return { documents: rows, jobs };
}
