/**
 * Multi-quarter business momentum, institutional ownership flow, and re-rating proof attribution.
 * Pure, deterministic research screen: never fabricates conviction or guarantees outcomes.
 */

const finite = (v) => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
const round2 = (v) => Math.round(v * 100) / 100;
const fmtPct = (v) => `${v >= 0 ? '+' : ''}${v.toFixed(1)}%`;
const fmtPp = (v) => `${v >= 0 ? '+' : ''}${v.toFixed(2)} pp`;

function classifyQuarters(chronological) {
  const revs = chronological.map((q) => finite(q.revenueYoYPct)).filter((v) => v !== null);
  const pats = chronological.map((q) => finite(q.patYoYPct)).filter((v) => v !== null);
  const latestRev = revs.at(-1) ?? null;
  const latestPat = pats.at(-1) ?? null;

  if (latestRev !== null && latestRev >= 15 && latestPat !== null && latestPat < 10 && latestRev - latestPat >= 20) {
    return { cadence: 'PROFIT_LAGGING', revs, pats, latestRev, latestPat };
  }
  if (revs.length >= 3) {
    const n = revs.length;
    const monotonicUp = revs[n - 1] > revs[n - 2] && revs[n - 2] > revs[n - 3];
    const stepUp = revs[n - 1] - revs[0] >= 10 && revs[n - 1] > revs[n - 2];
    if (latestRev >= 15 && (monotonicUp || stepUp)) {
      return { cadence: 'ACCELERATING', revs, pats, latestRev, latestPat };
    }
    const monotonicDown = revs[n - 1] < revs[n - 2] && revs[n - 2] < revs[n - 3];
    const steepDrop = Math.max(...revs.slice(0, -1)) - latestRev >= 15 && latestRev < 12;
    if (monotonicDown || steepDrop) {
      return { cadence: 'DECELERATING', revs, pats, latestRev, latestPat };
    }
  }
  if (revs.length >= 2 && latestRev >= 20 && latestRev - revs[revs.length - 2] >= 10) {
    return { cadence: 'INFLECTING_UP', revs, pats, latestRev, latestPat };
  }
  if (revs.length >= 2 && revs.slice(-2).every((v) => v >= 20)) {
    return { cadence: 'COMPOUNDING', revs, pats, latestRev, latestPat };
  }
  if (latestRev !== null && latestRev < 10) {
    return { cadence: 'SLOW_TOPLINE', revs, pats, latestRev, latestPat };
  }
  return { cadence: revs.length ? 'STEADY' : 'UNAVAILABLE', revs, pats, latestRev, latestPat };
}

function summarizeOwnershipFlow(ownership) {
  const valid = (ownership?.history || []).filter((h) => h && h.valid !== false).slice(0, 4);
  if (valid.length < 2) return null;
  const newest = valid[0];
  const oldest = valid[valid.length - 1];
  const prev = valid[1];
  const delta = (a, b) => (finite(a) !== null && finite(b) !== null ? round2(Number(a) - Number(b)) : null);

  const promoter1q = delta(newest.promoters, prev.promoters);
  const promoterSpan = delta(newest.promoters, oldest.promoters);
  const fiiSpan = delta(newest.fiis, oldest.fiis);
  const diiSpan = delta(newest.diis, oldest.diis);
  const instSpan = fiiSpan !== null && diiSpan !== null ? round2(fiiSpan + diiSpan) : (fiiSpan ?? diiSpan);

  // Detect FII turnaround (sold earlier quarters, added latest quarter)
  const fii1q = delta(newest.fiis, prev.fiis);
  const fiiTurningUp = valid.length >= 3 && fii1q !== null && fii1q >= 0.4 && delta(prev.fiis, valid[2].fiis) <= -0.5;
  return {
    quarters: valid.length,
    spanLabel: `${oldest.quarter || valid.at(-1).periodEnd}→${newest.quarter || valid[0].periodEnd}`,
    promoter1q,
    promoterSpan,
    fiiSpan,
    diiSpan,
    instSpan,
    fiiTurningUp,
    allThreeIncreased: Boolean(ownership?.allThreeIncreased)
  };
}

function collectProofAndCautions({ cadenceInfo, chronological, flow, guidanceFulfilment, delivery, market, valuation, thesisStatus }) {
  const proofPoints = [];
  const cautions = [];
  const { cadence, revs, pats, latestRev, latestPat } = cadenceInfo;
  const latestQ = chronological.at(-1) || null;

  if (revs.length >= 2) {
    proofPoints.push(`Rev YoY: ${revs.map(fmtPct).join(' → ')}`);
  } else if (latestRev !== null) {
    proofPoints.push(`Latest Q Rev YoY: ${fmtPct(latestRev)}`);
  }
  if (pats.length >= 2 && latestPat !== null && latestPat >= 15) {
    proofPoints.push(`PAT YoY: ${pats.map(fmtPct).join(' → ')}`);
  } else if (latestPat !== null && latestPat < 0) {
    cautions.push(`Latest Q PAT contracted (${fmtPct(latestPat)} YoY)`);
  }

  const marginBps = finite(latestQ?.ebitdaMarginBpsDelta);
  if (marginBps !== null && marginBps <= -100) {
    cautions.push(`EBITDA margin ${marginBps > 0 ? '+' : ''}${Math.round(marginBps)} bps YoY`);
  }

  if (guidanceFulfilment?.verdict === 'FULFILLING' || guidanceFulfilment?.verdict === 'FULFILLING_AND_PROMISING') {
    const items = guidanceFulfilment.items || [];
    if (items.length) proofPoints.push(`In-year pacing: ${items[0].kind.replace(/_/g, ' ')} ${items[0].status}`);
  } else if (guidanceFulfilment?.verdict === 'AT_RISK') {
    cautions.push(`In-year guidance behind (${guidanceFulfilment.items?.[0]?.kind || 'target'})`);
  }

  const raisedCount = (guidanceFulfilment?.revisions || []).filter((r) => r.direction === 'RAISED').length + (delivery?.raises || 0);
  const cutCount = (guidanceFulfilment?.revisions || []).filter((r) => r.direction === 'CUT').length + (delivery?.cuts || 0);
  if (raisedCount > 0 && cutCount === 0) proofPoints.push(`Guidance raised (${raisedCount}x)`);
  if (cutCount > 0) cautions.push(`${cutCount} guidance cut(s) recorded`);

  if (delivery?.judged >= 2 && delivery.met === delivery.judged && !(delivery.missed > 0)) {
    proofPoints.push(`${delivery.met}/${delivery.judged} original guides met`);
  } else if (delivery?.missed > 0 && delivery.met === 0) {
    cautions.push(`${delivery.missed}/${delivery.judged} original guide missed`);
  }

  if (flow) {
    if (flow.promoter1q !== null && flow.promoter1q <= -1.0) cautions.push(`Promoters ${fmtPp(flow.promoter1q)} (${flow.spanLabel})`);
    if (flow.fiiSpan !== null && flow.fiiSpan <= -2.0) cautions.push(`FII sustained exit ${fmtPp(flow.fiiSpan)} (${flow.quarters}Q)`);
    else if (flow.instSpan !== null && flow.instSpan <= -1.5) cautions.push(`FII+DII ${fmtPp(flow.instSpan)} (${flow.quarters}Q)`);
    if (flow.instSpan !== null && flow.instSpan >= 0.5) proofPoints.push(`FII+DII ${fmtPp(flow.instSpan)} (${flow.quarters}Q)`);
    else if (flow.fiiTurningUp) proofPoints.push(`FII turned buyer last quarter (+${(flow.fiiSpan ?? 0) >= 0 ? flow.fiiSpan.toFixed(2) : 'reversal'})`);
  }

  const m6 = finite(market?.m6ReturnPct);
  const m1 = finite(market?.m1ReturnPct);
  if (m6 !== null) {
    const excess = finite(market?.m6ExcessReturnPp);
    const line = `6M ${fmtPct(m6)}${m1 !== null ? ` (1M ${fmtPct(m1)})` : ''}${excess !== null ? ` · vs Nifty ${fmtPp(excess)}` : ''}`;
    if (m6 >= 15) proofPoints.push(line);
    else if (m6 <= -10) cautions.push(line);
  }

  const pe = finite(valuation?.peRatio);
  const roce = finite(valuation?.rocePct);
  if (pe !== null) {
    if (pe >= 65) cautions.push(`Rich multiple (${pe.toFixed(1)}x P/E${roce !== null ? `, ${roce.toFixed(1)}% ROCE` : ''})`);
    else proofPoints.push(`Valuation ${pe.toFixed(1)}x P/E${roce !== null ? ` · ${roce.toFixed(1)}% ROCE` : ''}`);
  }

  if (thesisStatus === 'THESIS_DEVIATION') cautions.push('Saved thesis status: THESIS_DEVIATION');
  else if (cadence === 'DECELERATING') cautions.push('Top-line YoY decelerating');

  return { proofPoints, cautions };
}

function decideRegime({ cadenceInfo, flow, guidanceFulfilment, thesisStatus }) {
  const { cadence, latestRev, latestPat } = cadenceInfo;
  const netInstExit = flow && flow.instSpan !== null && flow.instSpan <= -2.0;
  const unabsorbedFiiExit = flow && flow.fiiSpan !== null && flow.fiiSpan <= -2.0 && !flow.fiiTurningUp &&
    (flow.instSpan === null || flow.instSpan <= -1.0);
  const severeInstExit = netInstExit || unabsorbedFiiExit;
  const promoterTrim = flow && flow.promoter1q !== null && flow.promoter1q <= -1.0;

  if (thesisStatus === 'THESIS_DEVIATION' || guidanceFulfilment?.verdict === 'AT_RISK' || cadence === 'PROFIT_LAGGING') {
    return 'LAGGING_OR_DEVIATING';
  }
  const strongGrowth = ['ACCELERATING', 'COMPOUNDING'].includes(cadence) ||
    (cadence === 'INFLECTING_UP' && latestRev >= 20 && (latestPat === null || latestPat >= 15));
  const healthyProfit = latestPat === null || latestPat >= 15;
  const fulfills = ['FULFILLING', 'FULFILLING_AND_PROMISING'].includes(guidanceFulfilment?.verdict);

  if (severeInstExit) {
    return strongGrowth && healthyProfit ? 'MIXED_OR_DIGESTING' : 'LAGGING_OR_DEVIATING';
  }
  if (cadence === 'DECELERATING' || promoterTrim) {
    return 'MIXED_OR_DIGESTING';
  }
  if (guidanceFulfilment?.verdict === 'PARTLY_FULFILLING') {
    if (strongGrowth && latestPat !== null && latestPat >= 25 && guidanceFulfilment?.outlook === 'RAISED') {
      return 'INFLECTING_WATCH';
    }
    return 'MIXED_OR_DIGESTING';
  }
  if (strongGrowth && healthyProfit && guidanceFulfilment?.verdict !== 'AT_RISK') {
    return 'COMPOUNDING_STRONG';
  }
  if (cadence === 'INFLECTING_UP' || cadence === 'ACCELERATING' || fulfills || (latestRev !== null && latestRev >= 20)) {
    return 'INFLECTING_WATCH';
  }
  return 'MIXED_OR_DIGESTING';
}

export function evaluateBusinessMomentum({
  resultHistory = [], ownership = null, guidanceFulfilment = null, delivery = null,
  market = null, valuation = null, thesisStatus = null
} = {}) {
  const chronological = [...(resultHistory || [])]
    .filter((q) => q && q.periodEnd)
    .sort((a, b) => String(a.periodEnd).localeCompare(String(b.periodEnd)))
    .slice(-4);
  const cadenceInfo = classifyQuarters(chronological);
  const flow = summarizeOwnershipFlow(ownership);
  const { proofPoints, cautions } = collectProofAndCautions({
    cadenceInfo, chronological, flow, guidanceFulfilment, delivery, market, valuation, thesisStatus
  });
  const regime = decideRegime({ cadenceInfo, flow, guidanceFulfilment, thesisStatus });
  return {
    regime,
    quartersCadence: cadenceInfo.cadence,
    quarterSeries: chronological.map((q) => ({
      periodEnd: q.periodEnd,
      revenueYoYPct: finite(q.revenueYoYPct),
      patYoYPct: finite(q.patYoYPct),
      ebitdaMarginPct: finite(q.ebitdaMarginPct),
      sourceStatus: q.sourceStatus || null
    })),
    ownershipFlow: flow,
    proofPoints,
    cautions
  };
}
