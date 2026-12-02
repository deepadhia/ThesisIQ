#!/usr/bin/env node
/**
 * READ-ONLY replay of the "Guidance & delivery" section of the results alert (RESULTS_GUIDANCE_RECORD).
 *
 * For each tracked share, takes its latest results filings that carry verified numbers (event_analysis.institutional_verdict
 * .verified_financials), rebuilds the new section exactly as the worker would (2-year guidance history + this filing's statement)
 * and prints it beside the legacy pacing / track-record lines the alert actually carried. SELECT only; sends nothing.
 *
 *   node --env-file=.env.local backend/scripts/replay-results-guidance-record.js [--ticker=SJS,CCL] [--per-share=2] [--out=reports/guidance-record-replay.md]
 */
import fs from 'node:fs';
import path from 'node:path';
import { pool } from '../db/pool.js';
import { loadGuidanceHistory } from '../services/guidance-history.service.js';
import { auditLegacyItems, buildResultsGuidanceRecord } from '../services/results-guidance-record.service.js';

const arg = name => process.argv.find(a => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const tickers = arg('ticker') ? arg('ticker').toUpperCase().split(',') : null;
const perShare = Number(arg('per-share') || 2);
const out = arg('out') || 'reports/guidance-record-replay.md';

try {
  const { rows } = await pool.query(`SELECT * FROM (
      SELECT ca.id, ca.ticker, ca.title, ca.filing_date, ca.attachment_url,
        ca.event_analysis->'institutional_verdict'->'verified_financials' AS fin,
        ca.event_analysis->'institutional_verdict'->'guidance_pacing' AS pacing,
        ca.event_analysis->'institutional_verdict'->>'guidance_track_record' AS track_record,
        row_number() OVER (PARTITION BY ca.ticker ORDER BY ca.filing_date DESC) AS rn
      FROM corporate_announcements ca JOIN stocks s ON s.ticker = ca.ticker
      WHERE s.category IN ('Core','Watchlist') AND ca.event_analysis->'institutional_verdict'->'verified_financials'->>'revenue' IS NOT NULL
        AND COALESCE(ca.event_analysis->>'foreign_filing','false') <> 'true' AND ($1::text[] IS NULL OR ca.ticker = ANY($1::text[]))
    ) x WHERE rn <= $2 ORDER BY ticker, filing_date`, [tickers, perShare]);
  const history = await loadGuidanceHistory(pool, { tickers: [...new Set(rows.map(r => r.ticker))] });
  // the legacy pacing items with their source sentence (the verdict stores them without it), keyed by statement period end
  const legacyRows = (await pool.query(`SELECT ticker, fiscal_year AS fy, kind, as_of::date::text AS as_of, status, guided_text, line, statement
    FROM guidance_pacing_history WHERE ($1::text[] IS NULL OR ticker = ANY($1::text[]))`, [tickers])).rows;
  const docsBy = new Map();
  for (const d of history.documents) (docsBy.get(d.ticker) || docsBy.set(d.ticker, []).get(d.ticker)).push(d);

  const md = ['# Results alert: guidance & delivery section, read-only replay', '',
    `Generated ${new Date().toISOString()}. Each block: the filing, the NEW section (RESULTS_GUIDANCE_RECORD=on), then the LEGACY lines the alert carried. Nothing was sent or written.`, ''];
  const tally = { filings: 0, newSection: 0, newPacingLines: 0, legacyPacing: 0, bothEmpty: 0 };
  for (const r of rows) {
    // the history as it stood when the alert was sent: documents filed up to that filing (no look-ahead)
    const asOf = new Date(r.filing_date).toISOString();
    const docs = (docsBy.get(r.ticker) || []).filter(d => Date.parse(d.filing_date) <= Date.parse(asOf));
    const periodEnd = String(r.fin.quarterEnded || r.fin.fyEnded || '').slice(0, 10);
    const legacyItems = auditLegacyItems(legacyRows.filter(l => l.ticker === r.ticker && l.as_of === periodEnd)
      .map(l => ({ kind: l.kind, fy: l.fy, status: l.status, line: l.line, statement: l.statement, guidedText: l.guided_text })), r.fin);
    const res = buildResultsGuidanceRecord({ ticker: r.ticker, documents: docs, fin: r.fin, filing: { id: r.id, date: asOf, url: r.attachment_url }, legacyItems, asOf });
    if (res.droppedLegacy.length) tally.legacyDropped = (tally.legacyDropped || 0) + res.droppedLegacy.length;
    const legacy = (Array.isArray(r.pacing) ? r.pacing : []).map(p => `• ${p.line}`);
    tally.filings++;
    if (res.section) tally.newSection++;
    tally.newPacingLines += res.lines.filter(l => !l.startsWith('• Track record')).length;
    if (legacy.length || r.track_record) tally.legacyPacing++;
    if (!res.section && !legacy.length && !r.track_record) tally.bothEmpty++;
    md.push(`## ${r.ticker} — ${asOf.slice(0, 10)} — ${r.title}`, '', `Statement: ${r.fin.statementScope || '?'} ${r.fin.quarterEnded || ''}${r.fin.ytdMonths ? `, ${r.fin.ytdMonths}-month columns` : ''}${r.fin.fyEnded ? ', full year' : ''}. [filing](${r.attachment_url})`, '',
      '**New:**', '', res.section ? res.section.trim() : '_(no section: nothing to say; with the switch on no guidance lines are sent)_', '',
      res.droppedLegacy.length ? `Legacy items dropped by the audit: ${res.droppedLegacy.map(x => `${x.kind} ${x.fy} (${x.flags.join(', ')})`).join('; ')}` : '', '',
      '**Legacy (sent):**', '', legacy.length ? legacy.join('\n') : '_(no pacing lines)_', r.track_record ? `\n${r.track_record.trim()}` : '', '');
  }
  md.splice(3, 0, `Filings: ${tally.filings}; new section present: ${tally.newSection}; new in-year/outcome lines: ${tally.newPacingLines}; legacy lines present: ${tally.legacyPacing}; neither: ${tally.bothEmpty}.`, '');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, md.join('\n'));
  console.log(`[GUIDANCE RECORD REPLAY] ${JSON.stringify(tally)} -> ${out}`);
} catch (err) {
  console.error(`[GUIDANCE RECORD REPLAY] ${err.message}`);
  process.exitCode = 1;
} finally { await pool.end(); }
