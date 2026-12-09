/**
 * Allocation relevance: what is worth a Telegram message.
 *
 * The product question is "should I hold more, the same or less of this stock?". A filing is pushed immediately only when it could
 * change that answer: the stance moved, conviction moved by 2+, the thesis hurdle flipped, a driver got worse, management changed
 * guidance (up or down, once), or the quarter surprised. Everything else is recorded and listed once, in an end-of-day allocation
 * board, so nothing is silently missed (AGENTS.md section 10: a silent miss is the worst bug) and nothing is a notification.
 * When relevance cannot be judged (no previous stance on a non-HOLD view, a failed AI read) the filing is pushed.
 *
 * Pure functions only; the worker owns the queries, the storage and the send. Thresholds below are defaults the user can tune.
 */

/** Kill switch: ALLOCATION_GATE=off restores "every alert is pushed" (set it in the server environment, no deploy needed). */
export const allocationGateEnabled = () => String(process.env.ALLOCATION_GATE || "on").toLowerCase() !== "off";

/**
 * Downside-surprise thresholds for a results statement (verified numbers only). There is deliberately NO upside trigger: in the
 * 2026-11-06 backtest of 26 results events, a strong profit print (+29%, +35%, +74%) was not followed by a gain, and +25% is
 * ordinary for this portfolio, so "profit up" would push most results. A real upgrade arrives as a stance / driver / guidance change.
 */
export const SURPRISE = { patDownPct: -15, revenueDownPct: -5, marginDownBps: -300 };
/** Conviction must move this many points (of 10) to count as a change of view. */
export const CONVICTION_MOVE = 2;
/** The flip-flop damper applies to a stock judged within this many hours before. */
export const FLIP_WINDOW_HOURS = 72;

const plain = (s) => String(s ?? "").replace(/[*_`\[\]]/g, "").replace(/\s+/g, " ").trim();
const norm = (s) => String(s ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const clip = (s, n) => { const t = plain(s); return t.length <= n ? t : `${t.slice(0, n).replace(/\s+\S*$/, "")}…`; };

/** BUY / ACCUMULATE | HOLD / MONITOR | REASSESS THESIS, whatever the wording the model or gate used. */
export function stanceOf(action) {
  const a = String(action || "").toUpperCase();
  if (/BUY|ADD|ACCUMULATE|BUILD/.test(a)) return "BUY / ACCUMULATE";
  if (/REASSESS|TRIM|SELL|EXIT|REDUCE/.test(a)) return "REASSESS THESIS";
  return "HOLD / MONITOR";
}

/** Stored convictions come on two scales (older rows out of 100); null when there is none. */
const outOfTen = (v) => {
  if (v === null || v === undefined || v === "" || Number.isNaN(Number(v))) return null;
  const n = Number(v);
  return n > 10 ? Math.min(10, Math.round(n / 10)) : n;
};

const SEVERITY = { BROKEN: 4, AT_RISK: 3, CONFIRMED: 2, ON_TRACK: 1, NO_EVIDENCE: 0 };
const numbersOf = (t) => new Set([...String(t || "").matchAll(/\d[\d,]*(?:\.\d+)?/g)].map((m) => m[0].replace(/,/g, "")).filter((n) => n.length >= 2 || n.includes(".")));
const metricOf = (t) => {
  const s = String(t || "").toLowerCase();
  if (/\bebitda\b.*\bmargin\b|\bmargin\b.*\bebitda\b/.test(s)) return "EBITDA_MARGIN";
  if (/\bebitda\b/.test(s)) return "EBITDA";
  if (/\b(?:pat|net profit|profit after tax|eps)\b/.test(s)) return "PROFIT";
  if (/\b(?:revenue|sales|turnover)\b/.test(s)) return "REVENUE";
  if (/\bvolume\b/.test(s)) return "VOLUME";
  return null;
};
const fiscalYearsOf = (t) => new Set([...String(t || "").matchAll(/\bFY\s*['’]?\s*(\d{2,4})\b/gi)].map(m => m[1]));
const sameSet = (a, b) => a.size === b.size && [...a].every(value => b.has(value));
const disclosureTokens = (t) => new Set(norm(t).split(" ").filter(word => word.length > 2));
const GUIDANCE_WORDS = new Set(["fy", "fiscal", "year", "annual", "quarter", "quarterly", "consolidated", "standalone", "guidance", "guide", "guided", "outlook", "target", "targeting", "expect", "expects", "expected", "growth", "raised", "raise", "increased", "increase", "cut", "lowered", "lower", "reduced", "reduce", "revenue", "sales", "turnover", "ebitda", "margin", "profit", "pat", "eps", "volume", "from", "with", "the", "for", "and", "to"]);
const guidanceSubjects = (t) => new Set([...disclosureTokens(t)]
  .filter(word => !GUIDANCE_WORDS.has(word) && !/^(?:\d|fy\d)/.test(word))
  .map(word => word.length > 4 && word.endsWith("s") && !word.endsWith("ss") ? word.slice(0, -1) : word));
const guidanceDirection = (t) => {
  const explicit = String(t || "").match(/\(\s*(cut|reduc\w*|lower\w*|rais\w*|increas\w*|upgrad\w*)\s*\)/i)?.[1] || "";
  if (/^(?:cut|reduc|lower)/i.test(explicit)) return "DOWN";
  if (/^(?:rais|increas|upgrad)/i.test(explicit)) return "UP";
  return null;
};
const DISCLOSURE_BOILERPLATE = new Set([
  "from", "with", "the", "for", "and", "to", "into", "under", "about", "that", "this",
  "crore", "crores", "lakh", "lakhs", "inr", "rs", "rupees",
  "signed", "signing", "bagged", "won", "received", "announced", "announces",
  "contract", "contracts", "order", "orders", "project", "projects", "capex",
  "investment", "invest", "facility", "facilities", "plant", "plants",
  "manufacturing", "sector", "growth", "initiative", "company", "limited", "ltd"
]);
const substantiveDisclosureTokens = (t) => new Set(
  [...disclosureTokens(t)]
    .filter((word) => !DISCLOSURE_BOILERPLATE.has(word) && !/^\d+(?:\.\d+)?$/.test(word))
    .map((word) => (word.length > 4 && word.endsWith("s") && !word.endsWith("ss") ? word.slice(0, -1) : word))
);
const alreadyDisclosed = (bullet, earlier = []) => earlier.some(previous => {
  if (norm(bullet) === norm(previous)) return true;
  if (!sameSet(numbersOf(bullet), numbersOf(previous))) return false;
  const nowMetric = metricOf(bullet), oldMetric = metricOf(previous);
  if (nowMetric && oldMetric && nowMetric !== oldMetric) return false;
  const now = disclosureTokens(bullet), old = disclosureTokens(previous);
  const shared = [...now].filter(word => old.has(word)).length;
  if (Math.min(now.size, old.size) < 4) return false;
  const subNow = substantiveDisclosureTokens(bullet);
  const subOld = substantiveDisclosureTokens(previous);
  if (subNow.size > 0 && subOld.size > 0) {
    const subShared = [...subNow].filter((w) => subOld.has(w)).length;
    const subUnion = new Set([...subNow, ...subOld]).size;
    // Completely disjoint substantive entities/locations (e.g. Reliance vs Tata Power, Chennai vs Pune) are never duplicates.
    if (subShared === 0) return false;
    // Cross-exchange paraphrasing of the same quantified release shares specific entity/topic words,
    // whereas distinct contracts with the same ₹ amount differ on customer/site after stripping boilerplate.
    if (numbersOf(bullet).size >= 1 && Math.min(subNow.size, subOld.size) >= 4 && subShared >= 4 && subShared / subUnion >= 0.55) {
      return true;
    }
  }
  return Math.min(now.size, old.size) >= 4 && shared / Math.max(now.size, old.size) >= 0.85;
});
const isReaffirm = (t) => /\(\s*reaffirm\w*/i.test(t) || (/\breaffirm\w*\b/i.test(t) && !/\((?:raised|cut|increas|reduc|lower)/i.test(t));
// A speculative possibility is useful context for the board, not by itself a reason to interrupt the investor.
// This applies only to free-form guidance/initiative bullets; explicit revisions, deteriorating drivers and hard
// operating milestones retain their independent push reasons above and below.
const isSpeculativeForwardText = (t) => /\b(?:assuming|maybe|might|could|potentially|possibly)\b|\bto be developed\b/i.test(String(t || ""));

/** True when a guidance-change bullet says something the earlier bullets did not (every figure already stated before = a repeat). */
function isNewGuidanceChange(bullet, earlier = []) {
  const nums = numbersOf(bullet);
  return !earlier.some((e) => {
    const nowFY = fiscalYearsOf(bullet), oldFY = fiscalYearsOf(e);
    if (nowFY.size && oldFY.size && !sameSet(nowFY, oldFY)) return false;
    const nowMetric = metricOf(bullet), oldMetric = metricOf(e);
    if (nowMetric && oldMetric && nowMetric !== oldMetric) return false;
    const nowDirection = guidanceDirection(bullet), oldDirection = guidanceDirection(e);
    if (nowDirection && oldDirection && nowDirection !== oldDirection) return false;
    const nowSubjects = guidanceSubjects(bullet), oldSubjects = guidanceSubjects(e);
    if (nowSubjects.size && oldSubjects.size && ![...nowSubjects].some(subject => oldSubjects.has(subject))) return false;
    if (nums.size) return sameSet(nums, numbersOf(e));
    return alreadyDisclosed(bullet, [e]);
  });
}

/**
 * @param {object} p
 * @param {{action,conviction,hurdleStatus,assessment,guidanceChanges,llmFailed}} p.current this filing (or batch) as judged
 * @param {{action,conviction,hurdleStatus,assessment,guidanceChanges}|null} p.previous the last view of the stock before it
 * @param {{patYoYGrowthPct,revenueYoYGrowthPct,ebitdaMarginBpsDelta}|null} [p.fin] verified results of a results statement
 * @returns {{push:boolean, reasons:string[], stanceNow:string, stancePrev:string|null}}
 */
export function classifyAllocationRelevance({ current = {}, previous = null, fin = null } = {}) {
  const reasons = [];
  const stanceNow = stanceOf(current.action);
  const stancePrev = previous ? stanceOf(previous.action) : null;

  if (current.llmFailed) reasons.push("the AI read of this filing failed, so relevance could not be judged; open the filing");
  if (current.unverifiedResults) reasons.push("the results numbers could not be verified, so relevance could not be judged; open the filing");

  // Only a results statement with verified numbers may move the stance by itself. A deck or call inherits the carried-forward
  // numbers, and letting it re-grade the stock produced same-day flip-flops (REASSESS, then HOLD, then REASSESS).
  let stanceAuthoritative = current.stanceAuthoritative !== false;
  if (previous && Number.isFinite(Number(previous.ageHours)) && Number(previous.ageHours) <= FLIP_WINDOW_HOURS) {
    // Within 72 h of the last judgement the same event is often judged again from another copy or a partial parse: incomplete
    // numbers cannot overturn it, and a move straight back to the stance it had before that judgement is the same event twice.
    if (current.numbersComplete === false) stanceAuthoritative = false;
    if (previous.stanceBefore && stanceNow === stanceOf(previous.stanceBefore) && stanceNow !== stancePrev) stanceAuthoritative = false;
  }

  if (previous) {
    if (stanceAuthoritative && stanceNow !== stancePrev) reasons.push(`stance ${stancePrev} → ${stanceNow}`);
    const c0 = outOfTen(previous.conviction), c1 = outOfTen(current.conviction);
    if (stanceAuthoritative && c0 !== null && c1 !== null && Math.abs(c1 - c0) >= CONVICTION_MOVE) reasons.push(`conviction ${c0} → ${c1}`);
    if (previous.hurdleStatus && current.hurdleStatus && previous.hurdleStatus !== current.hurdleStatus &&
        ["PASS", "FAIL"].includes(previous.hurdleStatus) && ["PASS", "FAIL"].includes(current.hurdleStatus)) {
      reasons.push(current.hurdleStatus === "FAIL" ? "thesis hurdle now missed" : "thesis hurdle now met");
    }
  } else if (stanceAuthoritative && stanceNow !== "HOLD / MONITOR") {
    reasons.push(`first view of this stock is ${stanceNow}`);
  }

  // A driver that got worse than the last view of it (an at-risk driver reported again is not news).
  const before = new Map((previous?.assessment || []).map((a) => [norm(a.driver), SEVERITY[a.status] ?? 0]));
  for (const a of current.assessment || []) {
    if (!a || a.grounded === false || !["AT_RISK", "BROKEN"].includes(a.status)) continue;
    const was = before.get(norm(a.driver)) ?? 0;
    if ((SEVERITY[a.status] ?? 0) > was) reasons.push(`driver ${a.status === "BROKEN" ? "broken" : "at risk"}: ${clip(a.driver, 60)}`);
  }

  // Guidance changed (raised or cut) and the earlier filings had not said it.
  const earlierGuidance = previous?.guidanceChanges || [];
  const newChanges = (current.guidanceChanges || []).filter((t) => typeof t === "string" && t.trim() && !isReaffirm(t) && isNewGuidanceChange(t, earlierGuidance));
  if (newChanges.length) reasons.push(`guidance ${/\(\s*(?:cut|reduc|lower|trimm|downgrad)/i.test(newChanges[0]) ? "cut" : /\(\s*(?:raised|increas|upgrad)/i.test(newChanges[0]) ? "raised" : "changed"}: ${clip(newChanges[0], 110)}`);

  // Guidance PACING: whether the year to date is on course for the full-year guide is what a guide is judged on. A worse status
  // (to stretch / behind), a recovery from behind, or a first reading that is already behind is a reason; the same status again is not.
  const PACE = { AHEAD: 0, ON_TRACK: 1, STRETCH: 2, BEHIND: 3 };
  const paceName = (s) => String(s || "").replace("_", " ");
  for (const c of current.pacing || []) {
    if (!c || PACE[c.status] === undefined) continue;
    const was = (previous?.pacing || []).find((x) => x && x.key === c.key);
    const tag = `${c.label || "Guidance"} ${c.fy || ""} guide ${c.guidedText || ""}`.replace(/\s+/g, " ").trim();
    if (was && PACE[was.status] !== undefined) {
      if (PACE[c.status] >= 2 && PACE[c.status] > PACE[was.status]) reasons.push(`guidance pacing: ${tag} now ${paceName(c.status)} (was ${paceName(was.status)})`);
      else if (PACE[was.status] === 3 && PACE[c.status] <= 1) reasons.push(`guidance pacing recovered: ${tag} now ${paceName(c.status)}`);
    } else if (c.status === "BEHIND") {
      reasons.push(`guidance pacing: ${tag} is BEHIND`);
    }
  }

  // Presentation / concall disclosures: forward guidance, expansion milestones, or delayed commitments
  const flags = (current.commitmentFlags || []).filter((f) => f && f.statement && /delayed|missed/i.test(String(f.status || "")));
  for (const f of flags) {
    reasons.push(`commitment ${f.status || "delayed"}: ${clip(f.statement, 60)}`);
  }

  const newGuidance = (current.guidance || []).find((g) => typeof g === "string" && g.trim() && !isSpeculativeForwardText(g) && !alreadyDisclosed(g, previous?.guidance));
  if (newGuidance && !reasons.some((r) => r.startsWith("guidance"))) {
    reasons.push(`forward guidance: ${clip(newGuidance, 80)}`);
  }

  const newGrowth = (current.growthInitiatives || []).find((g) => typeof g === "string" && g.trim() && !isSpeculativeForwardText(g) && !alreadyDisclosed(g, previous?.growthInitiatives));
  if (newGrowth && !reasons.some((r) => r.includes("growth") || r.includes("expansion"))) {
    reasons.push(`growth initiative: ${clip(newGrowth, 80)}`);
  }

  const newOps = (current.operations || []).find((o) => typeof o === "string" && o.trim() && !alreadyDisclosed(o, previous?.operations));
  if (newOps && !reasons.some((r) => r.includes("capacity") || r.includes("operational"))) {
    reasons.push(`capacity/operational milestone: ${clip(newOps, 80)}`);
  }

  const commercial = (current.commercialDevelopments || []).find(item =>
    ['IN_EXECUTION', 'PIPELINE_DISCLOSURE'].includes(item?.stage) && item.quote &&
    !alreadyDisclosed(item.quote, (previous?.commercialDevelopments || []).filter(old => old?.stage === item.stage).map(old => old.quote)));
  if (commercial) reasons.push(commercial.stage === 'IN_EXECUTION' ? 'commercial execution disclosed' : 'management clarified the order pipeline');

  if (fin) {
    const num = (v) => (v === null || v === undefined || Number.isNaN(Number(v)) ? null : Number(v));
    const pat = num(fin.patYoYGrowthPct), rev = num(fin.revenueYoYGrowthPct), bps = num(fin.ebitdaMarginBpsDelta);
    if (pat !== null && pat <= SURPRISE.patDownPct) reasons.push(`profit ${pat}% YoY`);
    if (rev !== null && rev <= SURPRISE.revenueDownPct) reasons.push(`revenue ${rev}% YoY`);
    if (bps !== null && bps <= SURPRISE.marginDownBps) reasons.push(`EBITDA margin ${bps} bps YoY`);
  }

  return { push: reasons.length > 0, reasons, stanceNow, stancePrev };
}

/** One line that leads a pushed message: where the stance is now, where it was, and why this is worth reading. */
export function buildAllocationLine({ reasons = [], current = {}, previous = null } = {}) {
  const now = stanceOf(current.action);
  const nowC = Number.isFinite(Number(current.conviction)) ? ` (${current.conviction}/10)` : "";
  const was = previous ? stanceOf(previous.action) : null;
  const wasC = previous && Number.isFinite(Number(previous.conviction)) ? ` (${previous.conviction}/10)` : "";
  const cNow = current.conviction !== null && current.conviction !== undefined && Number.isFinite(Number(current.conviction)) ? Number(current.conviction) : null;
  const cWas = previous && previous.conviction !== null && previous.conviction !== undefined && Number.isFinite(Number(previous.conviction)) ? Number(previous.conviction) : null;
  const sameAction = was === now;
  const sigConvChange = cWas === null || cNow === null ? wasC !== nowC : Math.abs(cNow - cWas) >= CONVICTION_MOVE;
  const move = previous
    ? (!sameAction || sigConvChange ? `${was}${wasC} → ${now}${nowC}` : `${now}${nowC}, stance unchanged`)
    : `${now}${nowC}`;
  const meaningfulReasons = reasons.filter((r) => !/^first view/i.test(r) && !/^stance\b/i.test(r));
  const pickedReasons = (meaningfulReasons.length ? meaningfulReasons : reasons).slice(0, 2);
  return `⚖️ *ALLOCATION:* ${move}${pickedReasons.length ? ` — ${pickedReasons.map((r) => plain(r)).join("; ")}` : ""}`.replace(/\n/g, " ");
}

/** An order / capex / acquisition at or above this share of market cap (percent) is material to the stock. */
export const MATERIAL_PCT_OF_MCAP = 3;

const ALWAYS_PUSH = new Set(["CREDIT_EVENT", "GOVERNANCE_RISK", "REGULATORY_ACTION", "CAPITAL_RAISE", "RESTRUCTURING"]);
const SIZE_GATED = new Set(["ORDER_WIN", "CAPEX_COMMISSIONING", "ACQUISITION"]);
const CATEGORY_LABEL = {
  CREDIT_EVENT: "credit event", GOVERNANCE_RISK: "governance event", REGULATORY_ACTION: "regulatory action", CAPITAL_RAISE: "capital raise",
  RESTRUCTURING: "restructuring", ORDER_WIN: "order win", CAPEX_COMMISSIONING: "capex", ACQUISITION: "acquisition",
  CAPITAL_RETURN: "dividend / buyback", ROUTINE_COMPLIANCE: "compliance filing", GENERAL: "general filing", AGM_DISCLOSURE: "AGM disclosure"
};

/**
 * Direct scanner alerts (a filing alerted on its own, not via the results / deck / call worker): push only what could change how
 * much of the stock is held. Structural and risk events always push; an order, capex or acquisition pushes when it is material to
 * the company (>= 3% of market cap) or negative; everything else (routine compliance, general filings, dividends, an unknown
 * category) goes to the board unless the AI rated it HIGH and not neutral. An unknown size is never guessed: it pushes only when
 * the AI rated it HIGH (an acquisition of unknown size always pushes).
 * @returns {{push:boolean, reason:string}}
 */
const EXPLORATORY_MOU_RE = /\b(?:memorandum of understanding|\bmou\b|non-binding|under evaluation|preliminary discussions|letter of intent|\bloi\b|exploratory)\b/i;
const FUTURE_PLANNED_RE = /\b(?:expected\s+(?:by|to|in|over|with|for|from|after|once)|proposed|to\s+be\s+commissioned|scheduled\s+for|will\s+commence|likely\s+(?:by|in))\b/i;
const ACTUAL_COMMISSIONED_RE = /\b(?:has\s+commenced|have\s+commenced|already\s+commissioned|completed\s+commissioning|operationalized|commercial\s+production\s+(?:has\s+)?started)\b/i;
const ROUTINE_EXCLUSION_RE = /\b(?:trading window|copy of newspaper|newspaper publication|loss of share|certificate under sebi|depositories and participants|postal ballot|shareholders meeting|\bagm\b|\begm\b|statement of deviation|takeover regulations|monitoring agency|cost auditor|code of conduct|rumour verification|spurt in volume|repayment of commercial paper|incorporation of (?:a )?wholly owned|analyst\s*\/\s*investor meet|con\.\s*call updates|litigation)\b/i;
const CONFIRMED_COMMISSIONING_RE = /\b(?:commercial production (?:has )?(?:commenced|started|begun)|commenced commercial production|commenced commercial operations|commencement of (?:commercial )?(?:production|operations)|plant commissioned|facility commissioned|commissioned (?:the )?(?:new|greenfield|brownfield|phase|capacity|unit|line))\b/i;
const STATUTORY_APPROVAL_RE = /\b(?:(?:receipt\s+of\s+)?(?:peso|usfda|fda|dcgi|dgca)\s+(?:statutory\s+|final\s+|regulatory\s+|manufacturing\s+)?(?:approval|clearance|permission|license)|(?:peso|usfda|fda|dcgi|dgca)\s+granted\s+(?:final\s+)?(?:[a-z]+\s+){0,2}(?:approval|clearance|permission|license)|sebi\s+(?:final\s+)?(?:approval|observation|clearance)|environmental clearance|consent to operate|\bcto\b\s+granted|statutory\s+approval(?:s)?\s+(?:granted|received|for)|type[- ]?iv[^.\n]{0,30}approval|regulatory\s+approval(?:s)?\s+(?:granted|received)|granted final approval|final nclt(?:\s+order|\s+approval)?)\b/i;
const FIRST_ORDER_RE = /\b(?:first commercial order|maiden (?:commercial )?order|initial commercial supply|breakthrough commercial order)\b/i;
const DELAY_CANCELLATION_RE = /\b(?:(?:order|contract|project|plant|facility|capex|execution|supply)\s+(?:has been\s+|was\s+)?(?:cancelled|terminated|deferred|delayed|put on hold)|(?:cancellation|termination|deferral|delay)\s+of\s+(?:the\s+)?(?:order|contract|project|plant|facility|capex|supply)|force majeure)\b/i;
const NON_APPROVAL_REGULATORY_RE = /\b(?:corrigendum|routine|penalty|show cause|search|inspection|seizure|fine|warning letter|adjudication)\b/i;

/**
 * Narrow direct-alert milestone trigger checked alongside the >=3% MCap threshold.
 * Rejects exploratory MoUs, future-expected plans, and boilerplate compliance/SAST/trading-window notices.
 */
export function evaluateNarrowMilestoneTrigger({
  category = "GENERAL",
  impact = "",
  title = "",
  summary = "",
  text = ""
} = {}) {
  const cat = String(category || "GENERAL").toUpperCase();
  const titleText = String(title || "");
  const combined = `${titleText} ${summary} ${String(text || "").slice(0, 2500)}`.trim();
  if (!combined) return { match: false, kind: null, reason: null };
  if (ROUTINE_EXCLUSION_RE.test(titleText) || ["ROUTINE_COMPLIANCE", "AGM_DISCLOSURE"].includes(cat)) {
    return { match: false, kind: null, reason: "Excluded routine/compliance/investor-meet notice" };
  }

  const isFuturePlanned = FUTURE_PLANNED_RE.test(combined) && !ACTUAL_COMMISSIONED_RE.test(combined);
  const hasConfirmedCommissioning = !isFuturePlanned && CONFIRMED_COMMISSIONING_RE.test(combined);
  const hasStatutoryApproval = !isFuturePlanned && STATUTORY_APPROVAL_RE.test(combined) && !NON_APPROVAL_REGULATORY_RE.test(combined);
  const hasFirstOrder = !isFuturePlanned && FIRST_ORDER_RE.test(combined);
  const hasDelayOrCancel = (String(impact).toUpperCase() === "NEGATIVE" && cat === "CAPEX_COMMISSIONING")
    || (DELAY_CANCELLATION_RE.test(combined) && ["ORDER_WIN", "CAPEX_COMMISSIONING", "ACQUISITION", "REGULATORY_ACTION", "GENERAL"].includes(cat));

  if (EXPLORATORY_MOU_RE.test(combined) && !hasConfirmedCommissioning && !hasStatutoryApproval && !hasFirstOrder) {
    return { match: false, kind: null, reason: "Exploratory/proposed MoU without confirmed commissioning or approval" };
  }
  if (hasConfirmedCommissioning) {
    return { match: true, kind: "COMMISSIONING_MILESTONE", reason: "Confirmed commissioning / commercial production milestone" };
  }
  if (hasStatutoryApproval) {
    return { match: true, kind: "STATUTORY_APPROVAL", reason: "Statutory or regulatory approval milestone" };
  }
  if (hasFirstOrder) {
    return { match: true, kind: "FIRST_COMMERCIAL_ORDER", reason: "First verified commercial order milestone" };
  }
  if (hasDelayOrCancel) {
    return { match: true, kind: "MATERIAL_DELAY_OR_CANCELLATION", reason: "Material execution delay or cancellation" };
  }
  return { match: false, kind: null, reason: null };
}

export function classifyDirectEvent({ category = "GENERAL", priority = "MEDIUM", impact = "", amountCr = null, marketCapCr = null, title = "", summary = "", text = "" } = {}) {
  const cat = String(category || "GENERAL").toUpperCase();
  const label = CATEGORY_LABEL[cat] || "filing";
  const negative = /NEGATIVE/i.test(String(impact || ""));
  const neutral = /NEUTRAL/i.test(String(impact || ""));
  const high = String(priority || "").toUpperCase() === "HIGH";
  const narrow = evaluateNarrowMilestoneTrigger({ category: cat, impact, title, summary, text });

  if (ALWAYS_PUSH.has(cat)) {
    if (neutral && !high) {
      if (narrow.match) return { push: true, reason: narrow.reason, milestoneKind: narrow.kind };
      return { push: false, reason: `${label}: neutral impact, listed on the allocation board` };
    }
    return { push: true, reason: `${label}: a structural or risk event` };
  }
  if (negative) return { push: true, reason: `${label} with a negative impact` };

  if (SIZE_GATED.has(cat)) {
    const amt = Number(amountCr), mcap = Number(marketCapCr);
    if (Number.isFinite(amt) && amt > 0 && Number.isFinite(mcap) && mcap > 0) {
      const pct = (amt / mcap) * 100;
      const shown = `${pct.toFixed(1)}% of market cap`;
      if (pct >= MATERIAL_PCT_OF_MCAP) {
        return { push: true, reason: `${label} of about ₹${Math.round(amt)} Cr, ${shown}` };
      }
      if (narrow.match) return { push: true, reason: narrow.reason, milestoneKind: narrow.kind };
      return { push: false, reason: `${label} of about ₹${Math.round(amt)} Cr, only ${shown}` };
    }
    if (narrow.match) return { push: true, reason: narrow.reason, milestoneKind: narrow.kind };
    if (cat === "ACQUISITION") {
      if (neutral && !high) {
        return { push: false, reason: "acquisition of unknown size with neutral impact" };
      }
      return { push: true, reason: "acquisition of unknown size" };
    }
    return high ? { push: true, reason: `${label} rated high priority (size unknown)` } : { push: false, reason: `${label}, size unknown` };
  }

  if (narrow.match) return { push: true, reason: narrow.reason, milestoneKind: narrow.kind };
  if (high && !neutral) return { push: true, reason: `${label} rated high priority` };
  return { push: false, reason: label };
}

const KIND_NAME = {
  RESULTS: "results", PRESS: "press release", DECK: "investor deck", CONCALL: "concall", AUDIO: "recording", OTHER: "filing", CONCALL_SCHEDULE: "call scheduled",
  ...CATEGORY_LABEL
};

/** Compact record of a filing that was NOT pushed, kept on its row until the end-of-day board lists it. A filing with no stance (a direct event) carries none. */
export function boardEntryFrom({ ticker, kinds = [], action = null, conviction = null, gist = "" } = {}) {
  const hasStance = action !== null && action !== undefined && String(action).trim() !== "";
  return {
    ticker: String(ticker || "").toUpperCase(), kinds: [...new Set(kinds)], stance: hasStance ? stanceOf(action) : null,
    conviction: Number.isFinite(Number(conviction)) && conviction !== null ? Number(conviction) : null, gist: clip(gist, 140)
  };
}

/**
 * The end-of-day allocation board: every stock that filed something that did NOT change the view, once, with its stance.
 * Anything that did change the view was already sent when it happened. Null when nothing is waiting.
 */
export function buildAllocationBoardMessage(entries = [], { todayYmd = "" } = {}) {
  const byTicker = new Map();
  for (const e of entries) {
    if (!e || !e.ticker) continue;
    const cur = byTicker.get(e.ticker) || { ticker: e.ticker, kinds: [], stance: e.stance, conviction: e.conviction, gist: "" };
    cur.kinds = [...new Set([...cur.kinds, ...(e.kinds || [])])];
    cur.stance = e.stance || cur.stance;          // a stance-less entry (a direct event) never erases the stance of a stock that has one
    if (e.conviction !== null && e.conviction !== undefined) cur.conviction = e.conviction;
    if (!cur.gist && e.gist) cur.gist = e.gist;
    byTicker.set(e.ticker, cur);
  }
  if (!byTicker.size) return null;
  const t = Date.parse(`${todayYmd}T00:00:00Z`);
  const day = Number.isNaN(t) ? "" : ` — ${new Date(t).toLocaleDateString("en-GB", { day: "2-digit", month: "short", timeZone: "UTC" })}`;
  const lines = [`📋 *ALLOCATION BOARD*${day}`, "_Filed since the last board, nothing that changes the view (anything that did was sent when it happened):_"];
  for (const e of [...byTicker.values()].sort((a, b) => a.ticker.localeCompare(b.ticker))) {
    const what = e.kinds.map((k) => KIND_NAME[k] || "filing").join(", ");
    const stanceText = e.stance ? `${e.stance}${e.conviction !== null ? ` (${e.conviction}/10)` : ""}: ` : "";
    lines.push(`• *${e.ticker}* — ${stanceText}${what}.${e.gist ? ` ${e.gist}` : ""}`);
  }
  return lines.join("\n");
}

/** Once a day, from 18:00 IST, only when something is waiting. */
export function shouldSendAllocationBoard({ now = Date.now(), lastSentYmd = null, pending = 0 } = {}) {
  if (pending <= 0) return false;
  const ist = new Date(now + 5.5 * 3600e3);
  const ymd = ist.toISOString().slice(0, 10);
  return ist.getUTCHours() >= 18 && lastSentYmd !== ymd;
}
