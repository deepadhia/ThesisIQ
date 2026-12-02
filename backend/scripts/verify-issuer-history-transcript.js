/** Verify one issuer archive transcript. Pass --apply to record missing exchange coverage as separate issuer evidence. */
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { PDFParse } from 'pdf-parse';
import { pool } from '../db/pool.js';
import { documentContentHash, isSubstantiveConcallTranscript } from '../services/announcement.service.js';
import { readIssuerResource, transcriptPdfFromArchiveHtml, verifyArchiveTranscript } from '../services/issuer-transcript-archive.service.js';
import { saveIssuerTranscript } from '../services/issuer-history-evidence.service.js';

const arg = name => process.argv.find(value => value.startsWith('--' + name + '='))?.slice(name.length + 3);

try {
  const ticker = arg('ticker')?.toUpperCase();
  const pageUrl = arg('archive');
  const callDate = arg('call-date');
  const output = arg('out');
  const match = /^Q([1-4])-FY(20\d\d)$/i.exec(arg('period') || '');
  if (!ticker || !pageUrl || !callDate || !output || !match) {
    throw new Error('Pass --ticker, --archive, --period=Q4-FY2026, --call-date=YYYY-MM-DD and --out');
  }
  const period = { quarter: Number(match[1]), endYear: Number(match[2]) };
  const apply = process.argv.includes('--apply');
  const { rows } = await pool.query('SELECT id, company_name FROM stocks WHERE ticker=$1 AND category IN (\'Core\',\'Watchlist\')', [ticker]);
  if (rows.length !== 1 || !rows[0].company_name) throw new Error('Tracked issuer identity could not be established');
  const companyName = rows[0].company_name;
  const pageHtml = (await readIssuerResource(pageUrl, { maxBytes: 1_000_000, accept: 'text/html' })).toString('utf8');
  const sourceUrl = transcriptPdfFromArchiveHtml({ period, pageHtml, pageUrl });
  if (!sourceUrl) throw new Error('Archive did not identify a unique same-origin transcript for this quarter');
  const pdf = await readIssuerResource(sourceUrl, { maxBytes: 15_000_000, accept: 'application/pdf' });
  if (pdf.subarray(0, 5).toString() !== '%PDF-') throw new Error('Archive source did not return a PDF');
  const parser = new PDFParse(new Uint8Array(pdf));
  let parsed;
  try { parsed = await parser.getText(); } finally { await parser.destroy(); }
  const pageTexts = parsed.pages.map(page => page.text);
  verifyArchiveTranscript({ pageTexts, expectedPages: parsed.total, companyName, period, callDate });
  if (!isSubstantiveConcallTranscript(parsed.text)) throw new Error('Issuer PDF does not contain a substantive transcript');
  const text = parsed.text.replace(/[^\S\r\n]+/g, ' ').replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  const textHash = documentContentHash(text);
  const overlap = await pool.query(`SELECT announcement_id, status, (text_sha256=$3) AS same_text FROM guidance_history_documents
    WHERE ticker=$1 AND doc_kind='CALL' AND (source_url=$2 OR text_sha256=$3)`, [ticker, sourceUrl, textHash]);
  const report = { ticker, companyName, period, callDate, archiveUrl: pageUrl, sourceUrl, sourceKind: 'ISSUER_ARCHIVE',
    status: 'SOURCE_VERIFIED', exchangeHistoryMatches: overlap.rows, retrievedAt: new Date().toISOString(),
    firstPublishedAt: null, pages: parsed.total, textChars: text.length, pdfSha256: createHash('sha256').update(pdf).digest('hex'), textHash };
  const expectedHash = arg('expected-pdf-sha256');
  if (expectedHash && report.pdfSha256 !== expectedHash) throw new Error('Issuer PDF fingerprint changed since review');
  await fs.writeFile(output, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
  let storage = 'PREVIEW_ONLY';
  // An issuer can replace a PDF in place. URL overlap alone cannot rule out a revision.
  if (apply && overlap.rows.some(row => row.status === 'COMPLETE' && row.same_text)) {
    storage = 'ALREADY_IN_EXCHANGE_HISTORY';
  } else if (apply) {
    const migration = new URL('../../supabase/migrations/20261202010000_issuer_history_transcripts.sql', import.meta.url);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT pg_advisory_xact_lock(hashtext('issuer_history_transcripts'))");
      const exists = (await client.query("SELECT to_regclass('public.issuer_history_transcripts') AS t")).rows[0]?.t;
      if (!exists) await client.query(await fs.readFile(migration, 'utf8'));
      storage = await saveIssuerTranscript(client, rows[0].id, report) ? 'RECORDED' : 'ALREADY_RECORDED';
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }
  console.log(JSON.stringify({ ...report, storage, output }));
} catch (error) {
  console.error('[ISSUER TRANSCRIPT] ' + error.message);
  process.exitCode = 1;
} finally {
  await pool.end();
}
