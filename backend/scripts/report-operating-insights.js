/** Read-only operating metric and guidance coverage report. No OCR, model calls or alert sends. */
import fs from 'node:fs/promises';
import path from 'node:path';
import { pool } from '../db/pool.js';
import { documentContentHash, extractPdfTextDetailed } from '../services/announcement.service.js';
import { loadGuidanceHistory } from '../services/guidance-history.service.js';
import { extractOperatingObservations, operatingInsightRows } from '../services/operating-insights.service.js';

const sourceLink = row => row.page ? row.sourceUrl.replace(/#.*$/, '') + '#page=' + row.page : row.sourceUrl;
const quote = text => String(text).replace(/\s+/g, ' ').trim();

function formatReport(rows) {
  const lines = ['# ThesisIQ operating-insights pilot', '', 'Recent filings with supported text layouts and stored guidance leads. Leads require review. Missing observations can reflect source coverage or layout.', '',
    '| Share | PDFs read / tried | Observations | Guidance leads | Conflicts held for review |',
    '| --- | ---: | ---: | ---: | ---: |'];
  for (const row of rows) {
    lines.push('| ' + row.ticker + ' | ' + row.sources.filter(source => source.status === 'READ').length + '/' + row.sources.length +
      ' | ' + row.observations.length + ' | ' + row.leads.length + ' | ' + row.conflicts + ' |');
  }
  for (const row of rows) {
    lines.push('', '## ' + row.ticker, '');
    if (!row.observations.length) lines.push('- No operating observations matched the supported layouts.');
    for (const item of row.observations) {
      const change = Number.isFinite(item.yoyPct) ? ' (' + item.yoyPct + '% YoY)' : '';
      const basis = item.taxBasis === 'GST_INCLUSIVE' ? ' (inclusive of GST)' : '';
      lines.push('- ' + item.metric + ' · ' + item.kind + ' · ' + item.period + ' · ' + item.value.toLocaleString('en-IN') +
        ' ' + item.unit + change + basis + '. [Filing](' + sourceLink(item) + ')');
    }
    for (const item of row.leads.slice(0, 5)) {
      lines.push('- Guidance lead for review · ' + item.metricKey + ' · ' + item.businessScope +
        ' · ' + item.targetPeriod + ' · “' + quote(item.sourceQuote) + '” [Filing](' + item.sourceUrl + ')');
    }
    if (row.conflicts) lines.push('- ' + row.conflicts + ' metric-period conflict(s) excluded pending source review.');
    for (const source of row.sources.filter(item => !['READ', 'DUPLICATE'].includes(item.status))) {
      lines.push('- Source pending review (' + source.status + '). [Filing](' + source.url + ')');
    }
  }
  return lines.join('\n') + '\n';
}

async function run() {
  const target = process.argv.find(arg => arg.startsWith('--output='))?.slice('--output='.length);
  if (!target) throw new Error('Provide --output=<Markdown path>');
  const { rows: stocks } = await pool.query("SELECT ticker FROM stocks WHERE category IN ('Core','Watchlist') ORDER BY ticker");
  const tickers = stocks.map(row => row.ticker);
  const { rows: sources } = await pool.query(`
    WITH available AS (
      SELECT DISTINCT ON (ticker, attachment_url) ticker, attachment_url, title, filing_date,
        CASE WHEN title ~* 'presentation' THEN 'DECK' ELSE 'RELEASE' END AS kind
      FROM corporate_announcements
      WHERE ticker = ANY($1) AND filing_date >= now() - interval '120 days'
        AND attachment_url LIKE 'https://%' AND COALESCE(event_analysis->>'foreign_filing','false') <> 'true'
        AND title ~* 'presentation|press release|media release'
      ORDER BY ticker, attachment_url, filing_date DESC
    ), ranked AS (
      SELECT *, row_number() OVER (PARTITION BY ticker, kind ORDER BY filing_date DESC, attachment_url) AS rank
      FROM available
    )
    SELECT * FROM ranked WHERE rank <= CASE WHEN kind = 'DECK' THEN 3 ELSE 5 END
    ORDER BY ticker, kind, rank`, [tickers]);
  const { documents } = await loadGuidanceHistory(pool, { tickers });
  const cutoff = Date.now() - 120 * 86400000;
  const history = documents.filter(doc => Date.parse(doc.filing_date) >= cutoff);
  const readings = [];
  const observations = [];
  const readHashes = new Map();
  for (const source of sources) {
    const { ticker, kind, attachment_url: url, filing_date: filingDate } = source;
    const key = ticker + '|' + kind;
    if (!readHashes.has(key)) readHashes.set(key, new Set());
    const hashes = readHashes.get(key);
    if (hashes.size >= (kind === 'DECK' ? 1 : 2)) continue;
    const read = await extractPdfTextDetailed(url, { allowOcr: false, maxTextChars: 240000 });
    if (!read.text || read.reason) {
      readings.push({ ticker, url, status: read.reason || 'NO_TEXT' });
      continue;
    }
    const hash = documentContentHash(read.text);
    if (hashes.has(hash)) {
      readings.push({ ticker, url, status: 'DUPLICATE' });
      continue;
    }
    hashes.add(hash);
    readings.push({ ticker, url, status: 'READ' });
    const extracted = extractOperatingObservations(read.text, { filingDate });
    observations.push(...extracted.map(row => ({ ...row, ticker, sourceUrl: url, filingDate })));
  }
  const rows = operatingInsightRows(tickers, observations, history)
    .map(row => ({ ...row, sources: readings.filter(source => source.ticker === row.ticker) }));
  await fs.mkdir(path.dirname(path.resolve(target)), { recursive: true });
  await fs.writeFile(target, formatReport(rows));
  console.log(JSON.stringify({ shares: rows.length, withObservations: rows.filter(row => row.observations.length).length,
    withGuidanceLeads: rows.filter(row => row.leads.length).length, sources: readings.length,
    read: readings.filter(source => source.status === 'READ').length, output: path.resolve(target) }));
}

try { await run(); }
catch (err) { console.error('[OPERATING INSIGHTS] ' + err.message); process.exitCode = 1; }
finally { await pool.end(); }
