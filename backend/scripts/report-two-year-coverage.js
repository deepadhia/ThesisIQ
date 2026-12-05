/**
 * Two-year coverage report (read-only): every tracked share's results statements and earnings calls for the last eight quarters,
 * with state and source scope from services/coverage-status.service.js. Reviewed source evidence lives in
 * config/coverage-dispositions.json.
 *
 * Usage: node backend/scripts/report-two-year-coverage.js [--out=docs/two-year-coverage.md] [--tickers=AAA,BBB]
 * Writes the markdown report and a .json twin next to it. No database writes.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pool } from '../db/pool.js';
import { latestConsolidatedRevisions } from '../services/xbrl/integratedStatementReplay.js';
import { listHistoryFilings } from '../services/guidance-history.service.js';
import { buildShareCoverage, coveragePeriods, summarizeCoverage } from '../services/coverage-status.service.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const arg = name => process.argv.find(a => a.startsWith(`--${name}=`))?.split('=').slice(1).join('=');
const label = p => `${{ '03': 'Mar', '06': 'Jun', '09': 'Sep', '12': 'Dec' }[p.slice(5, 7)]} ${p.slice(2, 4)}`;
const clean = v => String(v || '').replaceAll('|', '\\|').replace(/\s+/g, ' ').trim();
const CELL = { AVAILABLE: { EXCHANGE: 'E', PDF: 'P', TRANSCRIPT: 'T', RECORDING: 'R' }, STANDALONE_COMPARATIVE: 'S', PENDING: '…', NOT_AVAILABLE: 'n/a', NEEDS_REVIEW: '?' };
const cellText = c => c.status === 'AVAILABLE' ? CELL.AVAILABLE[c.source] : c.status === 'NOT_AVAILABLE' && c.confirmed ? 'n/a✓' : CELL[c.status];

async function loadInputs(tickers) {
  const { rows: stocks } = await pool.query(`SELECT id, ticker FROM stocks WHERE category IN ('Core','Watchlist')
    AND ($1::text[] IS NULL OR ticker = ANY($1::text[])) ORDER BY ticker`, [tickers]);
  const list = stocks.map(s => s.ticker);
  const periods = coveragePeriods(new Date());
  const { rows: xbrl } = await pool.query(`SELECT stock_id, period_end, published_at, first_verified_at, content_sha256, statement
    FROM integrated_result_evidence WHERE stock_id = ANY($1::uuid[]) AND period_end = ANY($2::date[])`, [stocks.map(s => s.id), periods]);
  const { rows: docs } = await pool.query(`SELECT announcement_id, ticker, doc_kind, filing_date, title, source_url, status, skip_reason, last_error,
      attempts, extractor_version, statement FROM guidance_history_documents WHERE ticker = ANY($1::text[])`, [list]);
  const filings = await listHistoryFilings(pool, { tickers: list, since: new Date(Date.parse(periods[0]) - 7 * 86400000) });
  const read = new Set(docs.map(d => `${d.announcement_id}|${d.doc_kind}`));
  const unread = filings.filter(f => f.doc_kind !== 'DECK' && !read.has(`${f.id}|${f.doc_kind}`));
  return { stocks, periods, xbrl, docs, unread };
}

function render({ generatedAt, periods, shares, summary }) {
  const md = ['# Two-year coverage: results and earnings calls', '', `Generated ${generatedAt}. Read-only.`, '',
    'E = exchange XBRL. P = results PDF read with a proven period. S = filed standalone comparative. T = earnings-call transcript. R = transcribed earnings-call recording.',
    '… = pending. n/a = no source located or source unavailable (n/a✓ = confirmed by the owner). ? = needs review.', '',
    `Results: ${Object.entries(summary.results).map(([k, v]) => `${k} ${v}`).join(', ')}.`,
    `Calls: ${Object.entries(summary.calls).map(([k, v]) => `${k} ${v}`).join(', ')}.`, ''];
  for (const [title, key] of [['Results statements', 'results'], ['Earnings calls', 'calls']]) {
    md.push(`## ${title}`, '', `| Share | ${periods.map(label).join(' | ')} |`, `|---|${periods.map(() => '---').join('|')}|`);
    for (const s of shares) md.push(`| ${s.ticker} | ${periods.map(p => cellText(s[key][p])).join(' | ')} |`);
    md.push('');
  }
  const notAvailable = shares.flatMap(s => [['RESULTS', s.results], ['CALL', s.calls]].flatMap(([kind, cells]) =>
    Object.entries(cells).filter(([, c]) => c.status === 'NOT_AVAILABLE' && (c.disposition || c.evidence?.length))
      .map(([period, c]) => ({ ticker: s.ticker, kind, period, ...c }))));
  const standalone = shares.flatMap(s => Object.entries(s.results)
    .filter(([, c]) => c.status === 'STANDALONE_COMPARATIVE').map(([period, c]) => ({ ticker: s.ticker, period, ...c })));
  if (standalone.length) {
    md.push('## Filed standalone comparatives', '');
    for (const s of standalone) md.push(`- **${s.ticker} ${label(s.period)}** — ${clean(s.reason)} ${s.evidence.map((u, i) => `[Source ${i + 1}](${u})`).join(' · ')}`);
    md.push('');
  }
  md.push('## Source gaps with evidence', '');
  if (!notAvailable.length) md.push('None.');
  for (const n of notAvailable) md.push(`- **${n.ticker} ${n.kind} ${label(n.period)}**: ${clean(n.reason)}${n.confirmed ? ' (confirmed)' : ' (awaiting owner confirmation)'}` +
    `${n.evidence?.length ? ` — ${n.evidence.map((u, i) => `[evidence ${i + 1}](${u})`).join(', ')}` : ''}`);
  const callsWithoutSource = shares.flatMap(s => Object.entries(s.calls)
    .filter(([, c]) => c.status === 'NOT_AVAILABLE' && !c.disposition && !c.evidence?.length).map(([p]) => `${s.ticker} ${label(p)}`));
  md.push('', `Quarters with no earnings-call transcript or recording located in the stored feed (${callsWithoutSource.length}): ${callsWithoutSource.join(', ') || 'none'}.`, '',
    '## Open: pending or needs review', '', '| Share | Kind | Quarter | Status | Why |', '|---|---|---|---|---|');
  for (const o of summary.open) md.push(`| ${o.ticker} | ${o.kind} | ${label(o.period)} | ${o.status} | ${clean(o.reason)} |`);
  return md.join('\n') + '\n';
}

async function run() {
  const tickers = arg('tickers')?.split(',').map(t => t.trim().toUpperCase()).filter(Boolean) || null;
  const out = path.resolve(arg('out') || path.join(here, '../../docs/two-year-coverage.md'));
  const { dispositions } = JSON.parse(fs.readFileSync(path.join(here, '../config/coverage-dispositions.json'), 'utf8'));
  const { stocks, periods, xbrl, docs, unread } = await loadInputs(tickers);
  const now = Date.now();
  const shares = stocks.map(stock => buildShareCoverage({ ticker: stock.ticker, periods, dispositions,
    xbrlLatest: latestConsolidatedRevisions(xbrl.filter(r => r.stock_id === stock.id), now),
    docs: docs.filter(d => d.ticker === stock.ticker), unread: unread.filter(f => f.ticker === stock.ticker) }));
  const summary = summarizeCoverage(shares);
  const generatedAt = new Date(now).toISOString();
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, render({ generatedAt, periods, shares, summary }));
  fs.writeFileSync(out.replace(/\.md$/, '') + '.json', JSON.stringify({ generatedAt, periods, summary, shares }, null, 1));
  console.log(`Results ${JSON.stringify(summary.results)} | Calls ${JSON.stringify(summary.calls)} | open ${summary.open.length} -> ${out}`);
}

try { await run(); } finally { await pool.end(); }
