/** Build a filing-only guidance review queue from completed history. */
import fs from 'node:fs/promises';
import path from 'node:path';
import { pool } from '../db/pool.js';
import { loadGuidanceHistory } from '../services/guidance-history.service.js';
import { buildPortfolioTrajectory } from '../services/guidance-trajectory.service.js';
import { operatingInsightRows } from '../services/operating-insights.service.js';
import { loadPortfolioEvidenceInputs } from '../services/portfolio-evidence-book.service.js';

function reviewStep(track) {
  if (['IN_PROGRESS', 'FUTURE'].includes(track.state)) return 'Verify current target and revisions';
  if (track.state === 'STATEMENT_CONFLICT') return 'Resolve conflicting filed results';
  if (!track.fullYearStatementUrl) return 'Locate the comparable full-year filing';
  if (track.measure === 'UNCLEAR') return 'Check whether management guided revenue or total income';
  if (!track.outcomeOnOriginal) return 'Check metric, scope and period against the filed result';
  if (track.originalTiming === 'FIRST_SEEN_MID_YEAR') return 'Locate the opening guidance and verify the later revision';
  return 'Review opening guidance and filed delivery';
}

const link = (label, url) => url ? `[${label}](${url})` : label;
const clean = value => String(value || '').replaceAll('|', '\\|').replace(/\s+/g, ' ').trim();

async function run(output) {
  const generatedAt = new Date().toISOString();
  const inputs = await loadPortfolioEvidenceInputs(pool);
  const tickers = inputs.stocks.map(stock => stock.ticker);
  const { documents, jobs } = await loadGuidanceHistory(pool, { tickers });
  const trajectories = buildPortfolioTrajectory({ documents, jobs, stocks: inputs.stocks, claims: inputs.claims,
    integratedResults: inputs.integratedResults, asOf: generatedAt });
  const byTicker = new Map(trajectories.map(row => [row.ticker, row]));
  const to = Date.parse(generatedAt);
  const from = to - 120 * 86_400_000;
  const recentDocuments = documents.filter(doc => {
    const filedAt = Date.parse(doc.filing_date);
    return filedAt >= from && filedAt <= to;
  });
  const operating = new Map(operatingInsightRows(tickers, [], recentDocuments)
    .map(row => [row.ticker, row.leads]));
  const lines = ['# Filing-based guidance review queue', '', `Generated ${generatedAt}.`, '',
    'This queue uses stored exchange filings and their linked documents. Each comparison is provisional until the filing passages, measure, scope and period are checked. Up to four recent operating and segment targets per share are listed for source review. Running this report leaves the ledger and Telegram delivery history intact.', ''];
  let targets = 0;
  let withComparableResults = 0;
  for (const { ticker } of inputs.stocks) {
    const share = byTicker.get(ticker);
    lines.push(`## ${ticker}`, '');
    const ledger = inputs.claims.filter(claim => claim.ticker === ticker);
    const reviewed = ledger.filter(claim => claim.review_status === 'REVIEWED').length;
    for (const claim of ledger.filter(claim => ['REVIEWED', 'CANDIDATE'].includes(claim.review_status))) {
      lines.push(`- ${claim.review_status === 'REVIEWED' ? 'Reviewed ledger claim' : 'Ledger candidate'} · ${clean(claim.target_period)} · ${clean(claim.metric_key)} · ${clean(claim.business_scope)}. ${link('Filing', claim.source_url)}`);
    }
    if (ledger.length) lines.push('');
    const leads = operating.get(ticker) || [];
    for (const lead of leads.slice(0, 4)) {
      lines.push(`- Operating lead for review · ${clean(lead.metricKey)} · ${clean(lead.businessScope)} · ${clean(lead.targetPeriod)}. “${clean(lead.sourceQuote)}” ${link('Filing', lead.sourceUrl)}`);
    }
    if (leads.length) lines.push('');
    if (!share?.tracks.length) {
      const complete = (share?.coverage.CALL.COMPLETE || 0) + (share?.coverage.DECK.COMPLETE || 0);
      lines.push(reviewed ? 'Reviewed guidance is already in the ledger. Check the completed calls and decks for additional targets and milestones.'
        : complete ? 'Review completed calls and decks for guidance outside the supported financial measures.'
        : 'Recover the filed transcript or presentation before evaluating guidance.', '');
      continue;
    }
    lines.push('| Fiscal year and measure | First extracted target | Last extracted target | Filed actual | Review step |', '|---|---|---|---|---|');
    for (const track of share.tracks) {
      const first = track.versions[0];
      const last = track.versions.at(-1);
      const compared = track.fullYearStatementUrl && track.outcomeOnOriginal;
      targets++;
      if (compared) withComparableResults++;
      // the verdict and figure, not just a link: what the review checks
      const verdict = line => clean(String(line || '').replace(/^\S+\s+/, '').replace(/^(\w+) — .*?: delivered /, '$1: '));
      const outcome = track.outcomeOnOriginal
        ? `${verdict(track.outcomeOnOriginal.line)}${track.outcomeOnFinal && track.outcomeOnFinal.line !== track.outcomeOnOriginal.line ? `; revised target ${verdict(track.outcomeOnFinal.line)}` : ''}${track.originalTiming === 'FIRST_SEEN_MID_YEAR' ? ' (first seen mid-year, not counted)' : ''}`
        : track.measure === 'UNCLEAR' ? `measure unclear: the year-to-date figure management cited (₹${track.versions[0].ytdAnchorCr} Cr) is not revenue, and total income was not read`
        : track.state === 'IN_PROGRESS' && track.pacing.length ? `in progress, ${track.pacing.at(-1).ytd} ${clean(track.pacing.at(-1).status)}` : track.state.replaceAll('_', ' ').toLowerCase();
      const actual = track.fullYearStatementUrl ? `${link('Full-year result', track.fullYearStatementUrl)}: ${outcome}` : outcome;
      const finalLabel = last?.derived ? `~${track.final.text} (derived${last.modality === 'CONDITIONAL' ? ' conditional' : ''} ${last.change.toLowerCase()})` : track.final.text;
      lines.push(`| ${track.fy} ${track.label} | ${link(track.original.text, first.url)} · ${first.date} | ${link(finalLabel, last.url)} · ${last.date} | ${actual} | ${clean(reviewStep(track))} |`);
    }
    lines.push('');
  }
  await fs.mkdir(path.dirname(output), { recursive: true });
  await fs.writeFile(output, lines.join('\n') + '\n');
  console.log(JSON.stringify({ shares: inputs.stocks.length, sharesWithTracks: inputs.stocks.filter(stock => byTicker.get(stock.ticker)?.tracks.length).length,
    provisionalTracks: targets, provisionalComparisons: withComparableResults,
    sharesWithOperatingLeads: [...operating.values()].filter(leads => leads.length).length, output }));
}

try {
  const requested = process.argv.find(arg => arg.startsWith('--output='))?.slice('--output='.length);
  await run(path.resolve(requested || 'scratch/filing-guidance-review-queue.md'));
} catch (err) {
  console.error(`[GUIDANCE REVIEW QUEUE] ${err.message}`);
  process.exitCode = 1;
} finally {
  await pool.end();
}
