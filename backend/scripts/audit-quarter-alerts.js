/**
 * Prior-quarter alert replay (read-only): what each tracked share filed on NSE in a window, against what the pipeline stored, decided
 * and sent. Writes and sends nothing; downloads only NSE's dated filing list.
 *
 *   node --env-file=.env.local backend/scripts/audit-quarter-alerts.js --since=2026-10-01 --until=2026-12-05 [--tickers=CCL,SJS]
 *        [--out=docs/quarter-alert-audit-2026-q2fy27.md]
 */
import fs from 'node:fs';
import path from 'node:path';
import { pool } from '../db/pool.js';
import { fetchNseHistoricalAnnouncements } from '../services/announcement.service.js';
import { auditQuarterAlerts } from '../services/quarter-alert-audit.service.js';

const arg = name => process.argv.find(a => a.startsWith(`--${name}=`))?.split('=').slice(1).join('=');
const clean = v => String(v ?? '').replaceAll('|', '\\|').replace(/\s+/g, ' ').trim();
const ist = iso => (iso ? new Date(Date.parse(iso) + 330 * 60000).toISOString().slice(0, 16).replace('T', ' ') : '');
const hours = m => (m === null || m === undefined ? '' : m < 120 ? `${m} min` : m < 2880 ? `${(m / 60).toFixed(1)} h` : `${(m / 1440).toFixed(1)} d`);

async function run() {
  const since = arg('since') || '2026-10-01';
  const until = arg('until') || new Date().toISOString().slice(0, 10);
  const tickers = arg('tickers')?.split(',').map(t => t.trim().toUpperCase()).filter(Boolean) || null;
  const out = path.resolve(arg('out') || `docs/quarter-alert-audit-${since}-to-${until}.md`);
  const { rows: stocks } = await pool.query(`SELECT ticker, COALESCE(nse_symbol, ticker) AS nse FROM stocks
    WHERE category IN ('Core','Watchlist') AND ($1::text[] IS NULL OR ticker = ANY($1::text[])) ORDER BY ticker`, [tickers]);

  const expected = [];
  const feedErrors = [];
  for (const stock of stocks) {
    try {
      const filings = await fetchNseHistoricalAnnouncements(stock.nse, { since, until });
      for (const f of filings) expected.push({ ticker: stock.ticker, filedAt: new Date(f.DT_TM).toISOString(), title: f.NEWSSUB, url: f.attachment,
        ids: f.ALT_IDS || [String(f.NEWS_ID)], text: f.attachment_text || '' });
    } catch (err) {
      feedErrors.push(`${stock.ticker}: ${err.message}`);
    }
  }
  const { rows: stored } = await pool.query(`SELECT id, ticker, source_id, title, attachment_url, filing_date, created_at, status, priority, summary,
      deep_dive_status, sent_to_telegram, filing_category,
      event_analysis->>'alert_sent_at' AS alert_sent_at, event_analysis->>'digest_sent_at' AS digest_sent_at,
      event_analysis->>'alert_pending' AS alert_pending, event_analysis->>'board_pending' AS board_pending,
      event_analysis->>'digest_pending' AS digest_pending, event_analysis->>'digest_folded' AS digest_folded
    FROM corporate_announcements
    WHERE ticker = ANY($1::text[]) AND filing_date >= $2::date AND filing_date < ($3::date + 1)
      AND COALESCE(event_analysis->>'foreign_filing', 'false') <> 'true'`, [stocks.map(s => s.ticker), since, until]);

  const audit = auditQuarterAlerts({ expected, stored, now: new Date() });
  const generatedAt = new Date().toISOString();
  const kinds = ['RESULTS', 'CALL', 'DECK', 'EVENT'];
  const states = [...new Set(audit.items.map(i => i.state))].sort();
  const md = [`# Prior-quarter alert replay: ${since} to ${until}`, '',
    `Generated ${generatedAt}. Read-only: NSE's dated filing list per share against stored decisions and sends. Nothing was re-sent.`,
    `${stocks.length} shares, ${expected.length} NSE filings, ${audit.items.length} material filings audited.` +
    (feedErrors.length ? ` NSE list unavailable for: ${feedErrors.join('; ')}.` : ''), '',
    '## Outcome by kind', '', `| Kind | ${states.join(' | ')} |`, `|---|${states.map(() => '---:').join('|')}|`];
  for (const kind of kinds) md.push(`| ${kind} | ${states.map(s => audit.items.filter(i => i.kind === kind && i.state === s).length).join(' | ')} |`);
  const { intakeMinutes: im, alertMinutes: am } = audit.latency;
  md.push('', '## Delays (live intake only; rows stored a day or more late are backfills)', '',
    `- Filing to intake: median ${hours(im.median)}, 90th percentile ${hours(im.p90)}, worst ${hours(im.max)} (n=${im.n})`,
    `- Filing to alert: median ${hours(am.median)}, 90th percentile ${hours(am.p90)}, worst ${hours(am.max)} (n=${am.n})`, '',
    '| Filing to alert, median (n) | ' + kinds.join(' | ') + ' |', `|---|${kinds.map(() => '---:').join('|')}|`);
  const alerted = audit.items.filter(i => i.alertMinutes !== null && i.intakeMinutes !== null && i.intakeMinutes < 1440);
  for (const month of [...new Set(alerted.map(i => i.filedAt.slice(0, 7)))].sort()) {
    md.push(`| ${month} | ${kinds.map(kind => {
      const v = alerted.filter(i => i.kind === kind && i.filedAt.startsWith(month)).map(i => i.alertMinutes).sort((x, y) => x - y);
      return v.length ? `${hours(v[Math.floor((v.length - 1) / 2)])} (${v.length})` : '—';
    }).join(' | ')} |`);
  }
  md.push('');
  const sections = [
    ['MISSED_INTAKE', 'Filed on NSE, never stored (no NSE or BSE copy)'],
    ['ARCHIVED_UNREAD', 'Stored too late and archived without being read'],
    ['RESULTS_NOT_ALERTED', 'Results outcome processed without an alert'],
    ['STUCK', 'Still processing, failing or awaiting review after a day'],
    ['DUPLICATE_ALERT', 'Alerted more than once'],
    ['LATE_INTAKE', 'Stored more than an hour after filing'],
  ];
  for (const [key, label] of sections) {
    const list = audit.exceptions[key];
    md.push(`## ${label} (${list.length})`, '');
    if (!list.length) { md.push('None.', ''); continue; }
    md.push('| Share | Kind | Filed (IST) | Title | State | Intake | Reason |', '|---|---|---|---|---|---|---|');
    for (const i of list) md.push(`| ${i.ticker} | ${i.kind} | ${ist(i.filedAt)} | ${i.url ? `[${clean(i.title).slice(0, 60)}](${i.url})` : clean(i.title).slice(0, 60)} | ${i.state} | ${hours(i.intakeMinutes)} | ${clean(i.reason).slice(0, 110)} |`);
    md.push('');
  }
  md.push('## Per share', '', '| Share | Results | Calls | Decks | Events sent / audited |', '|---|---|---|---|---|');
  for (const { ticker } of stocks) {
    const mine = audit.items.filter(i => i.ticker === ticker);
    const states = kind => [...new Set(mine.filter(i => i.kind === kind).map(i => i.state))].join(', ') || '—';
    const events = mine.filter(i => i.kind === 'EVENT');
    md.push(`| ${ticker} | ${states('RESULTS')} | ${states('CALL')} | ${states('DECK')} | ${events.filter(i => i.sentCount).length} / ${events.length} |`);
  }
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, md.join('\n') + '\n');
  fs.writeFileSync(out.replace(/\.md$/, '') + '.json', JSON.stringify({ generatedAt, since, until, feedErrors, latency: audit.latency,
    exceptions: Object.fromEntries(Object.entries(audit.exceptions).map(([k, v]) => [k, v.length])), items: audit.items }, null, 1));
  console.log(JSON.stringify({ shares: stocks.length, nseFilings: expected.length, audited: audit.items.length, feedErrors: feedErrors.length,
    exceptions: Object.fromEntries(Object.entries(audit.exceptions).map(([k, v]) => [k, v.length])), latency: audit.latency }), '->', out);
}

try { await run(); } finally { await pool.end(); }
