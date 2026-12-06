/** A descriptive per-share screen that keeps source evidence apart from unverified thesis scores. */
import { trajectoryMarkdown } from './guidance-trajectory.service.js';
const asList = value => Array.isArray(value) ? value : [];
const finiteScore = value => value === null || value === undefined || value === '' || !Number.isFinite(Number(value)) ? null : Number(value);
const attentionFor = (status, movement, targets) => {
  if (status === 'THESIS_DEVIATION') return 'RETHINK_RECORDED_THESIS';
  if (movement === 'CUT') return 'REVIEW_GUIDANCE_CUT';
  if (movement === 'MIXED') return 'REVIEW_MIXED_GUIDANCE';
  if (movement === 'RAISED') return 'FOLLOW_RAISED_GUIDANCE';
  if (targets.length) return 'TRACK_RECORDED_TARGETS';
  return 'EVIDENCE_GAP';
};

export function buildManagementOutlookBoard({ evidence = {}, health = {}, fulfilment = [], generatedAt = new Date().toISOString() } = {}) {
  const healthByTicker = new Map(asList(health.stocks).map(row => [row.ticker, row]));
  const fulfilmentByTicker = new Map(asList(fulfilment).map(row => [row.ticker, row]));
  const stocks = asList(evidence.stocks).map(row => {
    const healthRow = healthByTicker.get(row.ticker) || {};
    const fundamental = healthRow.fundamental || {};
    const market = healthRow.market || {};
    const guidance = row.guidance || {};
    const targets = asList(guidance.targets);
    const movement = guidance.latestMovement?.direction || 'NO_RECORDED_REVISION';
    const verifiedConviction = finiteScore(fundamental.conviction);
    const resultLinkedConviction = finiteScore(fundamental.resultLinkedConviction);
    const fundamentalScore = verifiedConviction ?? resultLinkedConviction;
    const recordedSnapshotConviction = finiteScore(fundamental.recordedSnapshotConviction);
    const sourceReviewRequired = fundamental.reviewRequired === true || targets.some(target => target.sourceStatus && target.sourceStatus !== 'SOURCE_LINKED');
    const deliveryRank = guidance.deliveryRank || null;
    const scoreFilingId = verifiedConviction !== null ? fundamental.convictionFilingId : fundamental.resultLinkedFilingId;
    return { ticker: row.ticker, companyName: row.companyName || row.ticker,
      attention: attentionFor(fundamental.status, movement, targets), thesisStatus: fundamental.status || 'UNAVAILABLE',
      verifiedConviction, resultLinkedConviction, fundamentalEvidenceTier: fundamental.convictionEvidenceTier || 'UNAVAILABLE',
      recordedSnapshotConviction, sourceReviewRequired,
      highFundamentalScreen: fundamentalScore !== null && fundamentalScore >= 7 &&
        fundamental.currentness !== 'NEWER_RESULT_UNASSESSED' && fundamental.status === 'THESIS_CONFIRMED_BEAT' &&
        !!scoreFilingId && scoreFilingId === row.result?.filingId,
      highConvictionReady: verifiedConviction !== null && verifiedConviction >= 7 &&
        deliveryRank?.judged >= 2 && !sourceReviewRequired,
      managementDelivery: deliveryRank ? `${deliveryRank.met}/${deliveryRank.judged} reviewed original guides met` : 'UNKNOWN',
      reviewedDeliverySummary: guidance.reviewedDeliverySummary || null,
      market: { status: market.reactionStatus || 'UNAVAILABLE', latestReturnPct: Number.isFinite(market.latestReturnPct) ? market.latestReturnPct : null,
        latestObservationDate: market.latestObservationDate || null,
        baselineDate: market.baselineDate || null,
        historyGapDate: market.historyGapDate || null,
        d5ExcessReturnPp: Number.isFinite(market.windows?.D5?.excessReturnPp) ? market.windows.D5.excessReturnPp : null,
        m1ReturnPct: Number.isFinite(market.horizonReturns?.M1?.returnPct) ? market.horizonReturns.M1.returnPct : null,
        m3ReturnPct: Number.isFinite(market.horizonReturns?.M3?.returnPct) ? market.horizonReturns.M3.returnPct : null,
        m6ReturnPct: Number.isFinite(market.horizonReturns?.M6?.returnPct) ? market.horizonReturns.M6.returnPct : null,
        m6ExcessReturnPp: Number.isFinite(market.horizonReturns?.M6?.excessReturnPp) ? market.horizonReturns.M6.excessReturnPp : null,
        intradayRelease: Boolean(market.intradayRelease) },
      latestGuidanceMovement: movement, result: row.result || null, targets,
      guidanceChanges: asList(guidance.changes), ledgerClaims: asList(guidance.ledgerClaims),
      challenges: asList(row.commentary?.challenges), initiatives: asList(row.recentInitiatives),
      guidanceFulfilment: fulfilmentByTicker.get(row.ticker) || null };
  });
  return { generatedAt, ledgerStatus: evidence.ledgerStatus || 'NOT_LOADED', fulfilmentLoaded: asList(fulfilment).length > 0,
    note: 'Fundamental result strength and management promise delivery are separate. A source-matched legacy result score is a provisional system assessment; the recorded snapshot is older context. Neither a price rally nor an unknown delivery record upgrades conviction.', stocks };
}

const pct = value => (value === null || value === undefined ? '—' : `${value >= 0 ? '+' : ''}${Number(value).toFixed(1)}%`);
const FULFILMENT_ORDER = ['FULFILLING_AND_PROMISING', 'FULFILLING', 'PARTLY_FULFILLING', 'PROMISING_NOT_YET_PROVEN', 'AT_RISK', 'NO_TRACKABLE_GUIDANCE'];

/** The answer to "where is guidance being fulfilled, and where is the forward guidance promising?" */
export function guidanceFulfilmentMarkdown(board) {
  const rows = board.stocks.filter(row => row.guidanceFulfilment)
    .sort((a, b) => FULFILMENT_ORDER.indexOf(a.guidanceFulfilment.verdict) - FULFILMENT_ORDER.indexOf(b.guidanceFulfilment.verdict) || a.ticker.localeCompare(b.ticker));
  if (!rows.length) return [];
  const lines = ['## Guidance fulfilment and outlook', '',
    'In-year pacing of each company\'s current full-year guide on its latest year-to-date statement, with the guide taken from a source-linked call, deck or press-release bullet (or a ledger claim). Provisional: not a reviewed year-end MET/MISSED verdict. Legacy pacing from `management_commitments` is listed per share with audit flags and never sets the verdict.', '',
    '| Share | Verdict | Fulfilment (in-year) | Guides paced | Outlook | Best forward growth guide | Statement | Unverified legacy lead (needs source) |', '|---|---|---|---|---|---|---|---|'];
  for (const row of rows) {
    const f = row.guidanceFulfilment;
    const paced = f.items.length ? f.items.map(item => `${item.kind.replace(/_/g, ' ').toLowerCase()} ${item.guidedText}: **${item.status}** (${item.ytdLabel || 'YTD'} ${item.kind === 'EBITDA_MARGIN' ? `gap ${item.gapPts ?? '?'} pts` : pct(item.ytdGrowthPct)})`).join('; ') : '—';
    const best = [...f.growthGuides].sort((a, b) => b.lo - a.lo)[0];
    const statement = f.statement ? `${f.statement.quarterEnded || '?'} ${f.statement.ytdMonths ? `${f.statement.ytdMonths}M` : ''} ${f.statement.scope || ''}`.trim() : 'no YTD statement';
    const leads = f.legacy.filter(l => l.usableAsLead).map(l => `${l.kind.replace(/_/g, ' ').toLowerCase()} ${l.guidedText}: ${l.status}`).join('; ') || '—';
    lines.push(`| ${row.ticker} | ${f.verdictText} | ${f.fulfilment} | ${paced} | ${f.outlook} | ${best ? `${best.fy} ${best.subject.toLowerCase()} ${best.lo}${best.hi !== best.lo ? `–${best.hi}` : ''}%` : '—'} | ${statement} | ${leads} |`);
  }
  lines.push('');
  return lines;
}

function fulfilmentDetail(row) {
  const f = row.guidanceFulfilment;
  if (!f) return [];
  const lines = [`- **Guidance fulfilment:** ${f.verdictText} (fulfilment ${f.fulfilment}, outlook ${f.outlook}). ${f.caveat}`];
  if (f.statement) lines.push(`  - Statement used: ${f.statement.quarterEnded} (${f.statement.ytdMonths || '?'} months, ${f.statement.scope || 'scope unknown'}, ${f.statement.evidenceTier})${f.statement.url ? ` ([filing](${f.statement.url}))` : ''}.`);
  for (const item of f.items) lines.push(`  - Paced: ${item.line} — guide “${item.quote}” (${item.source.tier}${item.flags?.length ? `; ${item.flags.join(', ')}` : ''}${item.source.url ? `, [source](${item.source.url})` : ''}).`);
  for (const rev of f.revisions) lines.push(`  - Revision ${rev.direction}: “${rev.text}”${rev.source?.url ? ` ([source](${rev.source.url}))` : ''}.`);
  for (const g of f.growthGuides) lines.push(`  - Forward growth guide ${g.fy} (${g.subject.toLowerCase()}): “${g.text}”${g.source?.url ? ` ([source](${g.source.url}))` : ''}.`);
  for (const c of f.discoveryCoverage || []) lines.push(`  - Discovery read: ${c.kind || 'document'} ${c.status}${c.status === 'COMPLETE' ? '' : ' (partial or unread: an absent guide here is not "no guidance")'}; ${c.accepted} grounded claim(s), ${c.rejected} rejected${c.url ? ` ([source](${c.url}))` : ''}${c.error ? `; ${String(c.error).slice(0, 120)}` : ''}.`);
  for (const l of f.legacy) lines.push(`  - Legacy reading (not used): ${l.kind} ${l.guidedText} ${l.status} from “${String(l.statement || '').slice(0, 140)}”${l.flags.length ? `; flags ${l.flags.join(', ')}` : '; no audit flag'}.`);
  return lines;
}

export function managementOutlookMarkdown(board) {
  const lines = ['# Management outlook and thesis attention board', '', `Generated: ${board.generatedAt}`,
    `Ledger: ${board.ledgerStatus}`, '', board.note, '', ...guidanceFulfilmentMarkdown(board), ...trajectoryMarkdown(board.trajectory || []), '## Thesis attention', '',
    '| Share | Attention | Latest result | Guidance movement | Fundamental: strict / source-matched / snapshot | Strong result screen | Market since result | Promise delivery | Source status |',
    '|---|---|---|---|---|---|---|---|---|'];
  for (const row of board.stocks) {
    lines.push(`| ${row.ticker} | ${row.attention} | ${row.result?.periodEnd || 'unavailable'} | ${row.latestGuidanceMovement} | ${row.verifiedConviction ?? '—'} / ${row.resultLinkedConviction ?? '—'} / ${row.recordedSnapshotConviction ?? '—'} | ${row.highFundamentalScreen ? 'provisional strong' : 'not established'} | ${row.market.latestReturnPct === null ? 'unavailable' : `${row.market.latestReturnPct.toFixed(1)}% to ${row.market.latestObservationDate || '?'}`} | ${row.managementDelivery} | ${row.sourceReviewRequired ? 'recorded; source review needed' : 'source linked'} |`);
  }
  for (const row of board.stocks) {
    lines.push('', `## ${row.ticker} — ${row.companyName}`, '',
      `- **Attention:** ${row.attention}; saved thesis status ${row.thesisStatus}. This is a recorded screen, not a new buy/sell judgement.`,
      `- **Fundamental result assessment:** strict ${row.verifiedConviction ?? 'unavailable'}; source-matched legacy ${row.resultLinkedConviction ?? 'unavailable'}; older snapshot ${row.recordedSnapshotConviction ?? 'unavailable'}. Evidence tier ${row.fundamentalEvidenceTier}; strong result screen ${row.highFundamentalScreen ? 'provisional yes' : 'not established'}. Management-delivery review ${row.highConvictionReady ? 'sufficient for combined screen' : 'not yet sufficient'}.`,
      `- **Guidance:** ${row.latestGuidanceMovement}; ${row.targets.length} stored target(s). **Management delivery:** ${row.managementDelivery}.`,
      ...fulfilmentDetail(row));
    lines.push(`- **Observed market reaction:** ${row.market.latestReturnPct === null ? 'unavailable' : `${row.market.latestReturnPct.toFixed(1)}% from the result reference to ${row.market.latestObservationDate || 'latest observation'}`}; D5 excess versus benchmark ${row.market.d5ExcessReturnPp === null ? 'unavailable' : `${row.market.d5ExcessReturnPp.toFixed(1)} percentage points`}. This does not prove why the price moved or change the fundamental score.`);
    if (row.result) {
      const label = row.result.patBasis === 'OWNERS' ? 'owners’ PAT' : row.result.patBasis === 'GROUP' ? 'group PAT' : 'reported PAT';
      lines.push(`- **Latest source-matched consolidated result:** ${row.result.periodEnd}; revenue from operations ₹${row.result.revenueCr ?? '?'} Cr (${row.result.revenueYoYPct ?? '?'}% YoY), ${label} ₹${row.result.patCr ?? '?'} Cr (${row.result.patYoYPct ?? '?'}% YoY)${row.result.url ? ` ([filing](${row.result.url}))` : ''}${row.result.patSourceUrl ? ` ([PAT source](${row.result.patSourceUrl}))` : ''}.`);
    }
    for (const [title, items] of [['Targets', row.targets], ['Guidance changes', row.guidanceChanges],
      ['Source-linked claim candidates', row.ledgerClaims], ['Commentary risks', row.challenges], ['Recent initiatives', row.initiatives]]) {
      lines.push(`- **${title}:** ${items.length ? '' : 'none recorded.'}`);
      for (const item of items) lines.push(`  - ${item.text || item.quote || 'text unavailable'}${item.url ? ` ([source](${item.url}))` : ''}${item.reviewStatus ? `; ${item.reviewStatus}` : ''}.`);
    }
  }
  return lines.join('\n') + '\n';
}
