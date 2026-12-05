/**
 * Closing dead letters whose content already reached the user. A filing the worker could not read (corrupt or scanned PDF, a call
 * recording that would not download) is dead-lettered as `needs_review` and stays there for good. When another filing of the same
 * stock carried the same content and was delivered (alert, digest or evening board), the dead letter is closed: it is marked
 * completed and the covering filing is recorded on the row, so the review list keeps only what nobody has seen.
 *
 * Coverage, by the dead letter's own kind (guidance-history's RESULTS / CALL / DECK):
 *   RESULTS, DECK: a delivered filing of the same kind within 3 days (the other exchange's copy, or the same letter filed twice).
 *   CALL: a delivered TRANSCRIPT of the call, filed up to 3 days before or 14 days after (a recording or call notice has no
 *         content the transcript lacks).
 * Anything else (an event, a kind that cannot be told, nothing delivered) stays open for the daily self-audit.
 */
import { pool } from '../db/pool.js';
import { classifyHistoryFiling } from './guidance-history.service.js';

const DAY_MS = 86400000;
const WINDOW_DAYS = { RESULTS: [3, 3], DECK: [3, 3], CALL: [3, 14] };   // [days before, days after] the dead letter
const isTranscript = row => /transcript/i.test(`${row.title || ''} ${row.attachment_url || ''}`);

/** The letter's own subject line ("Sub.: Outcome of Board Meeting held on ..."), for filings the exchange titled wrongly. */
function letterSubject(rawText = '') {
  const body = String(rawText || '').replace(/^TITLE:[^\n]*\n\n(?:CONTENT|SUMMARY):\n?/, '').replace(/\s+/g, ' ');
  return body.match(/\bsub(?:ject)?\s*[.:]+\s*:?\s*(.{10,160}?)(?:\s+ref\b|\s+dear\b|$)/i)?.[1] || '';
}

/** RESULTS | CALL | DECK, or null when the dead letter's content cannot be told. */
export function deadLetterKind(row) {
  const own = classifyHistoryFiling({ title: row.title, attachment_url: row.attachment_url, filing_category: row.filing_category, summary: row.summary });
  if (own) return own;
  const subject = letterSubject(row.raw_text);
  return subject ? classifyHistoryFiling({ title: subject, attachment_url: '', filing_category: row.filing_category, summary: '' }) : null;
}

const delivery = row => (row.alert_sent_at ? 'alert' : row.digest_sent_at ? 'digest' : row.board_sent_at ? 'board' : null);

/** The delivered filing that carried this dead letter's content, nearest in time first, or null. */
export function findCoveringFiling(deadRow, candidates = []) {
  const kind = deadLetterKind(deadRow);
  if (!kind) return null;
  const [before, after] = WINDOW_DAYS[kind];
  const filed = new Date(deadRow.filing_date).getTime();
  const covering = candidates.filter(c => {
    if (!delivery(c) || c.id === deadRow.id) return false;
    const gap = new Date(c.filing_date).getTime() - filed;
    if (gap < -before * DAY_MS || gap > after * DAY_MS) return false;
    if (kind === 'CALL') return isTranscript(c) && deadLetterKind(c) === 'CALL';
    return deadLetterKind(c) === kind;
  });
  return covering.sort((a, b) => Math.abs(new Date(a.filing_date) - filed) - Math.abs(new Date(b.filing_date) - filed))[0] || null;
}

/**
 * Close every dead letter a delivered filing covers. Dry run unless `apply`; idempotent (the update only touches rows still in review).
 * @returns {{ examined: number, closed: object[], open: object[] }}
 */
export async function resolveCoveredDeadLetters({ database = pool, apply = false, log = console.log } = {}) {
  const { rows: deadRows } = await database.query(
    `SELECT id, ticker, title, attachment_url, filing_category, summary, raw_text, filing_date, event_analysis->>'pipeline_error' AS pipeline_error
     FROM corporate_announcements
     WHERE deep_dive_status = 'needs_review' AND COALESCE(event_analysis->>'foreign_filing', 'false') <> 'true'
     ORDER BY filing_date`);
  const closed = [];
  const open = [];
  for (const row of deadRows) {
    const { rows: candidates } = await database.query(
      `SELECT id, title, attachment_url, filing_category, summary, filing_date,
              event_analysis->>'alert_sent_at' AS alert_sent_at, event_analysis->>'digest_sent_at' AS digest_sent_at,
              event_analysis->>'board_sent_at' AS board_sent_at
       FROM corporate_announcements
       WHERE ticker = $1 AND id <> $2 AND deep_dive_status = 'completed'
         AND filing_date BETWEEN $3::timestamptz - interval '3 days' AND $3::timestamptz + interval '14 days'
         AND COALESCE(event_analysis->>'foreign_filing', 'false') <> 'true'
         AND event_analysis->'covered_by' IS NULL`,
      [row.ticker, row.id, row.filing_date]);
    const cover = findCoveringFiling(row, candidates);
    if (!cover) {
      open.push({ id: row.id, ticker: row.ticker, title: row.title, kind: deadLetterKind(row), error: row.pipeline_error });
      continue;
    }
    const coveredBy = {
      id: cover.id, title: cover.title, filing_date: new Date(cover.filing_date).toISOString(), delivery: delivery(cover),
      reason: `Not readable (${String(row.pipeline_error || 'unknown').slice(0, 200)}); its content was delivered by "${cover.title}".`,
    };
    if (apply) {
      await database.query(
        `UPDATE corporate_announcements
         SET deep_dive_status = 'completed',
             event_analysis = COALESCE(event_analysis, '{}'::jsonb) || jsonb_build_object('covered_by', $2::jsonb, 'dead_letter_closed_at', NOW())
         WHERE id = $1 AND deep_dive_status = 'needs_review'`,
        [row.id, JSON.stringify(coveredBy)]);
    }
    closed.push({ id: row.id, ticker: row.ticker, title: row.title, kind: deadLetterKind(row), coveredBy });
    log(`${apply ? 'Closed' : 'Would close'} ${row.ticker} "${row.title}": covered by ${coveredBy.delivery} of "${cover.title}" (${coveredBy.filing_date.slice(0, 10)}).`);
  }
  return { examined: deadRows.length, closed, open };
}
