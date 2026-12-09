/**
 * Filing Classifier Service
 * Categorizes BSE/NSE filings into 8 specialized categories and extracts
 * institutional-grade event mechanics (swap ratios, dilution %, order values, rating changes, fine amounts).
 */

import { runLlm, hasLlmProvider } from "./llm.service.js";
import { extractAudioUrlFromFiling } from "./audio-transcript-analyzer.service.js";

/**
 * Newspaper publications (SEBI LODR Reg 47) are statutory extracts of results that were already filed in full.
 * They must never raise a thin stand-alone alert of their own.
 */
/**
 * True when a filing is the OUTCOME of a results board meeting (or the results statement itself), judged from its own title and
 * letter, whatever category the AI classifier chose. MOREPENLAB's Q2 results were filed four times and classified
 * GOVERNANCE_RISK / GENERAL, LUMAXTECH's as RESTRUCTURING and QPOWER's as CAPITAL_RAISE: each was marked `not_required`, so the
 * results were never read. Intimations (a meeting date), newspaper copies, presentations, press releases, call notices, AGM and
 * voting filings have their own routes and are not matched; a board outcome about something else (a fund raise, a director) is
 * not matched because its letter does not say results were approved or enclosed.
 */
export function isResultsOutcomeFiling({ title = "", text = "" } = {}) {
  const t = String(title || "").toLowerCase();
  if (/intimation|schedule\s+of|notice\s+of|trading\s+window|closure\s+of|invit|newspaper|publication|press\s+release|media\s+release|presentation|transcript|audio|recording|con\.?\s*call|analyst|investor\s+meet|voting|postal\s+ballot|\bagm\b|\begm\b/.test(t)) return false;
  const titleSignal = /financial\s+results?|un-?audited|\baudited\b|quarterly\s+results?|results?\s+for\s+the\s+(?:quarter|half|year)|outcome\s+of\s+(?:the\s+)?(?:meeting\s+of\s+the\s+)?board|board\s+meeting\s+outcome/.test(t);
  if (!titleSignal) return false;
  const head = String(text || "").slice(0, 12000).replace(/\s+/g, " ").toLowerCase();
  if (!head) return false;
  // a letter that only gives the date of a coming meeting is an intimation whatever it is titled
  if (/notice\s+is\s+hereby\s+given[^.]{0,200}(?:meeting|scheduled)/.test(head) && !/(?:considered\s+and\s+approved|have\s+approved|approved\s+the)/.test(head)) return false;
  const approved = /(?:approved|considered|took\s+on\s+record|adopted)[^.]{0,220}(?:un-?audited|audited)[^.]{0,140}results?/.test(head);
  const reportingPeriod = /(?:quarter|half[\s-]year|(?:three|six|nine)\s+months)\s+ended/.test(head);
  const titleIsResults = /financial\s+results?|un-?audited|quarterly\s+results?/.test(t);
  const statement = /statement\s+of\s+(?:un-?audited|audited)[^.]{0,100}(?:financial\s+results|profit)/.test(head) ||
    ((titleIsResults || reportingPeriod) && /revenue\s+from\s+operations/.test(head) && /profit/.test(head));
  // "The Standalone and Consolidated audited financial statements for the quarter and year ended ... was duly approved" (HBL, May 2025:
  // statement pages scanned, so only the letter has text). A quarter is required: annual-report approvals name only the year.
  const approvedQuarterStatements = /\b(?:un-?audited|audited)\s+financial\s+statements?\s+(?:of\s+the\s+company\s+)?for\s+the\s+quarter\b/.test(head) &&
    /(?:duly\s+)?approved\s+and\s+taken\s+on\s+record|were\s+approved|was\s+(?:duly\s+)?approved|board[^.]{0,80}approved/.test(head) &&
    !/\bacquisition\b|\btarget\s+(?:company|entity)?\b/.test(head);
  return approved || statement || approvedQuarterStatements ||
    (titleIsResults && /(?:quarter|half[\s-]year)\s+ended/.test(head) && /results?/.test(head) && /approved|enclosed|considered/.test(head));
}

/**
 * Is this filing a results STATEMENT (numbers to verify, immediate flash), or something else that merely mentions results?
 * Statement rows in the text, or an earnings-flagged filing whose statement pages are images: then the document is long (a cover
 * letter plus the auditor's report) or its letter says the results were approved / enclosed. A short intimation (a meeting date, a
 * call invitation) has neither: it used to be sent down the statement path (OCR for pages that do not exist, a failure alert).
 */
export function looksLikeStatementFiling({ title = "", attachmentUrl = "", docText = "", isEarningsRelease = false, isTranscript = false, isAudio = false } = {}) {
  if (isTranscript || isAudio) return false;
  if (/presentation|investor\s+deck|press\s+release|media\s+release/i.test(`${title} ${attachmentUrl || ""}`)) return false;
  const text = String(docText || "");
  const hasStatementWords = /revenue\s+from\s+operations|total\s+income|profit\s+before\s+tax/i.test(text);
  const mentionsResults = /financial\s+results?|un-?audited|audited\s+financial/i.test(`${title} ${text.slice(0, 6000)}`);
  if (mentionsResults && hasStatementWords) return true;
  if (!(isEarningsRelease && mentionsResults)) return false;
  if (text.length >= 8000) return true;
  const head = text.slice(0, 12000).replace(/\s+/g, " ").toLowerCase();
  return /(?:approved|considered|took\s+on\s+record|adopted)[^.]{0,220}(?:un-?audited|audited)[^.]{0,140}results?/.test(head) ||
    /(?:un-?audited|audited)[^.]{0,140}results?[^.]{0,120}(?:enclosed|attached|annexed)/.test(head);
}

/** A technical resubmission whose covering letter explicitly says the earlier results and disclosures are unchanged. */
export function unchangedResultsResubmissionPeriod(docText = "") {
  const cover = String(docText || "").slice(0, 3000).replace(/\s+/g, " ");
  if (!/\bre[ -]?submi(?:ssion|tt?ed|tting)\b/i.test(cover) || !/financial results/i.test(cover)) return null;
  if (!/machine[ -]?readable|electronic (?:read|recognition)|technical format/i.test(cover)) return null;
  if (!/financial results.{0,130}(?:remain|are|were).{0,45}(?:exactly the same|identical|unchanged)/i.test(cover)) return null;
  if (!/no changes?, revisions? or modifications?.{0,90}(?:financial results|disclosures)/i.test(cover)) return null;
  const match = cover.match(/(?:quarter|half[ -]?year|year).{0,50}\bended\s+(?:on\s+)?(\d{1,2}(?:st|nd|rd|th)?[ .\/-]+[A-Za-z]+[ ,.-]+\d{4}|[A-Za-z]+\s+\d{1,2},?\s+\d{4}|\d{1,2}[.\/-]\d{1,2}[.\/-]\d{4})/i);
  if (!match) return null;
  let raw = match[1].replace(/(\d)(?:st|nd|rd|th)\b/i, '$1').trim();
  if (/^\d{1,2}[.\/-]\d{1,2}[.\/-]\d{4}$/.test(raw)) {
    const [day, month, year] = raw.split(/[.\/-]/).map(Number);
    raw = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  }
  const date = new Date(/^\d{4}-\d{2}-\d{2}$/.test(raw) ? `${raw}T00:00:00Z` : `${raw} UTC`);
  if (Number.isNaN(date.getTime())) return null;
  const iso = date.toISOString().slice(0, 10);
  return /-(?:03-31|06-30|09-30|12-31)$/.test(iso) ? iso : null;
}

export function isNewspaperPublicationFiling(title = "", attachmentUrl = "") {
  const titleLower = (title || "").toLowerCase();
  const attachLower = (attachmentUrl || "").toLowerCase();
  return (
    titleLower.includes("newspaper publication") ||
    titleLower.includes("newspaper advertisement") ||
    titleLower.includes("newspaper advt") ||
    titleLower.includes("newspaper clipping") ||
    attachLower.includes("newspaperadvt") ||
    attachLower.includes("newspaper_advt") ||
    attachLower.includes("newspaper")
  );
}

/**
 * Deterministic keyword classification into one of 8 filing categories.
 */
export function classifyFilingCategory(title = "", text = "", attachmentUrl = "") {
  const titleLower = (title || "").toLowerCase();
  const attachLower = (attachmentUrl || "").toLowerCase();
  const textSnippet = (typeof text === "string" ? text.slice(0, 8000) : "").toLowerCase();
  const combined = `${titleLower} ${attachLower} ${textSnippet}`;

  // 0a. Earnings Concall Transcripts, Audio Recordings & Investor Decks (Must ALWAYS route to QUARTERLY_EARNINGS; never suppress under procedural rules)
  const isConcallTranscriptOrAudio = 
    titleLower.includes("transcript") || 
    titleLower.includes("call transc") ||
    attachLower.includes("transcript") || 
    attachLower.includes("calltranscript") || 
    titleLower.includes("audio recording") ||
    /video\s+recor(?:d)?ing/i.test(titleLower) ||
    titleLower.includes("earnings recording") ||
    attachLower.includes("audio") ||
    attachLower.includes("recording") ||
    attachLower.endsWith(".mp3") ||
    attachLower.endsWith(".m4a") ||
    combined.includes("transcript of the conference call") || 
    combined.includes("transcript of the earnings call") ||
    combined.includes("transcript of the concall") ||
    combined.includes("transcript of conference call") ||
    combined.includes("transcript of earnings call") ||
    combined.includes("earnings call transcript") ||
    combined.includes("concall transcript") ||
    combined.includes("audio recording of the") ||
    /video\s+recor(?:d)?ing\s+of\s+the/i.test(combined) ||
    combined.includes("link of audio recording") ||
    combined.includes("link for audio recording") ||
    combined.includes("video link") ||
    combined.includes("recording of the concall") ||
    combined.includes("recording of the earnings call") ||
    combined.includes("recording of earnings call");

  if (isConcallTranscriptOrAudio) {
    return "QUARTERLY_EARNINGS";
  }

  // 0. PROCEDURAL_ROUTINE_COMPLIANCE (Trading Window, Loss of Share, Board Meeting Notices, Investor Meet Intimations, Corrigendums, Voting Tallies)
  const STRICT_PROCEDURAL_TITLES = [
    "trading window",
    "closure of trading window",
    "closure of trading",
    "trading window closure",
    "loss of share certificate",
    "duplicate share certificate",
    "compliance certificate",
    "certificate under reg",
    "certificate under regulation",
    "board meeting intimation",
    "prior intimation",
    "notice of board meeting",
    "schedule of analyst",
    "schedule of institutional",
    "analysts/institutional",
    "con. call updates",
    "conference call updates",
    "intimation of conference call",
    "earnings call intimation",
    "voting results",
    "scrutinizer report",
    "corrigendum to notice",
    "corrigendum to the notice",
    "errata"
  ];
  if (STRICT_PROCEDURAL_TITLES.some(p => titleLower.includes(p))) {
    return "ROUTINE_COMPLIANCE";
  }

  // Newspaper publications under SEBI LODR Reg 47 are legal statutory extracts; the official results are already published in the BM outcome.
  if (isNewspaperPublicationFiling(title, attachmentUrl)) {
    return "ROUTINE_COMPLIANCE";
  }

  // 0b. Routine Corrigendums & Erratas (Clerical amendments to meeting notices, agendas, or disclosures)
  const isCorrigendumOrErrata = 
    titleLower.includes("corrigendum") || 
    titleLower.includes("errata") || 
    attachLower.includes("corrigendum") || 
    attachLower.includes("errata");
  if (isCorrigendumOrErrata) {
    return "ROUTINE_COMPLIANCE";
  }

  // 0c. Statutory Voting Results, Scrutinizer Reports & Reg 44 (Routine secretarial proceedings)
  const isVotingOrScrutinizer = 
    titleLower.includes("voting result") || 
    titleLower.includes("scrutinizer") ||
    titleLower.includes("regulation 44") ||
    titleLower.includes("reg 44") ||
    attachLower.includes("votingresult") ||
    attachLower.includes("voting_result") ||
    attachLower.includes("scrutinizer") ||
    attachLower.includes("reg44") ||
    attachLower.includes("regulation44") ||
    combined.includes("scrutinizer's report") ||
    combined.includes("scrutinizer report");
  const hasStrategicAddress = 
    combined.includes("chairman's speech") || 
    combined.includes("chairmans speech") || 
    combined.includes("chairman's address") || 
    combined.includes("investor presentation") ||
    titleLower.includes("speech") || 
    titleLower.includes("address");
  if (isVotingOrScrutinizer && !hasStrategicAddress) {
    return "ROUTINE_COMPLIANCE";
  }

  // 0d. Investor Presentations & Earnings Decks (Route to QUARTERLY_EARNINGS; never misclassify as Restructuring)
  const isInvestorDeck = 
    titleLower.includes("investor presentation") || 
    titleLower.includes("earnings presentation") || 
    titleLower.includes("analyst presentation") || 
    titleLower.includes("investor presentati") ||
    titleLower.includes("earnings presentati") ||
    titleLower.includes("analyst presentati") ||
    titleLower.includes("presentation to analyst") ||
    titleLower.includes("presentation on financial") ||
    attachLower.includes("investorpresentation") ||
    attachLower.includes("investor_presentation");
  if (isInvestorDeck) {
    return "QUARTERLY_EARNINGS";
  }

  // 0e. A board outcome that approves quarterly/annual financial results is an earnings filing even when the filing
  // title is generic ("Updates") and the cover letter incidentally mentions a scheme of arrangement or a credit rating.
  // Only a title that itself names a restructuring keeps it out of the earnings pipeline.
  const titleNamesRestructuring = /scheme of arrangement|demerger|amalgamation|spin-?off|slump sale|merger/.test(titleLower);
  const approvesResults =
    /(?:un-?audited|audited)\s+financial\s+results/.test(textSnippet) &&
    /(?:quarter|half[\s-]?year|year)\s+ended/.test(textSnippet) &&
    /considered\s+and\s+approved|approved\s+the|took\s+on\s+record|taken\s+on\s+record/.test(textSnippet);
  if (approvesResults && !titleNamesRestructuring) {
    return "QUARTERLY_EARNINGS";
  }

  // 1. CREDIT_EVENT (Rating revision/upgrade/downgrade on debt instruments)
  // Must precede CAPEX, ORDER_WIN, and CAPITAL_RAISE to prevent rating reports quoting orderbook/capex from being misclassified
  const isMonitoringAgency = /\bmonitoring agency\b/i.test(combined) || /\butili[sz]ation of (?:issue |preferential )?proceeds\b/i.test(combined) || /mareport/i.test(attachLower);
  const isDebtRatingAgency = /\b(crisil|care ratings?|icra|ind-ra|india ratings|brickwork|acuite)\b/i.test(combined);
  const isCreditAction = /\b(credit rating|debt rating|rating revision|rating upgrade|rating downgrade|bank facilities rating|commercial paper rating|update on credit rating)\b/i.test(combined);
  const isEsgOnly = /\besg (rating|score|impact)\b/i.test(combined) && !isCreditAction;
  
  if ((isDebtRatingAgency || isCreditAction) && !isEsgOnly && !isMonitoringAgency) {
    return "CREDIT_EVENT";
  }

  // 2. RESTRUCTURING (Demerger, Merger, Spin-off, Slump sale)
  // Strictly require explicit title or composite scheme indicator to avoid false triggers from investor presentation narrative
  const isRestructuringTitle = 
    titleLower.includes("scheme of arrangement") ||
    titleLower.includes("demerger") ||
    titleLower.includes("amalgamation") ||
    titleLower.includes("spin-off") ||
    titleLower.includes("spinoff") ||
    titleLower.includes("slump sale") ||
    titleLower.includes("merger") ||
    attachLower.includes("scheme") ||
    attachLower.includes("demerger") ||
    attachLower.includes("amalgamation");

  const isRestructuringExplicitText = 
    combined.includes("scheme of arrangement") ||
    combined.includes("composite scheme") ||
    combined.includes("approval of scheme of amalgamation") ||
    combined.includes("approval of demerger") ||
    combined.includes("demerger of the business") ||
    combined.includes("slump sale agreement");

  if (isRestructuringTitle || isRestructuringExplicitText) {
    return "RESTRUCTURING";
  }

  // 3. CAPITAL_RAISE (QIP, Preferential Issue, Rights Issue, Warrants, FPO, Monitoring Agency Report)
  if (
    isMonitoringAgency ||
    combined.includes("qip") ||
    combined.includes("qualified institutions placement") ||
    combined.includes("preferential allotment") ||
    combined.includes("preferential issue") ||
    combined.includes("rights issue") ||
    combined.includes("issuance of warrants") ||
    combined.includes("warrant allotment") ||
    combined.includes("fund raising") ||
    combined.includes("raising of funds")
  ) {
    return "CAPITAL_RAISE";
  }

  // 4. CAPITAL_RETURN (Bonus Issue, Stock Split, Buyback, Special Dividend)
  if (
    combined.includes("bonus issue") ||
    combined.includes("issue of bonus") ||
    combined.includes("bonus shares") ||
    combined.includes("stock split") ||
    combined.includes("sub-division") ||
    combined.includes("buyback") ||
    combined.includes("buy-back") ||
    combined.includes("special dividend")
  ) {
    return "CAPITAL_RETURN";
  }

  // 5. CAPEX_COMMISSIONING (Plant commissioning, Capacity Expansion, Brownfield/Greenfield additions)
  const isClarificationNotice = titleLower.includes("clarification on") || titleLower.includes("clarification regarding") || titleLower.includes("fire incident");
  if (
    !isClarificationNotice && (
      combined.includes("brownfield expansion") ||
      combined.includes("greenfield expansion") ||
      combined.includes("capacity expansion") ||
      combined.includes("expansion of capacity") ||
      combined.includes("capacity addition") ||
      combined.includes("commercial production") ||
      combined.includes("commissioning of plant") ||
      combined.includes("commissioning of facility") ||
      combined.includes("commissioning of unit") ||
      combined.includes("commissioning of project") ||
      combined.includes("commissioning of solar") ||
      combined.includes("commissioning of wind") ||
      combined.includes("new manufacturing facility") ||
      combined.includes("setting up of manufacturing") ||
      combined.includes("expansion of manufacturing") ||
      combined.includes("commenced commercial operation") ||
      combined.includes("commencement of commercial") ||
      combined.includes("commercial operation date") ||
      combined.includes("plant expansion") ||
      combined.includes("new production facility")
    )
  ) {
    return "CAPEX_COMMISSIONING";
  }

  // 5b. ORDER_WIN (Bagging of orders, LOA, Contract Win, Tender award)
  if (
    /bagging\s*(?:\/|\s+or\s+)?\s*receiving\s+of\s+orders?(?:\(s\))?(?:\s*(?:or|\/)\s*contracts?(?:\(s\))?)?/i.test(title) ||
    /\b(?:bags?|bagged|secures?|secured)\b.{0,30}\b(?:orders?|contracts?)\b/i.test(titleLower) ||
    combined.includes("bagging of order") ||
    combined.includes("order win") ||
    combined.includes("letter of award") ||
    combined.includes("loa received") ||
    combined.includes("contract win") ||
    combined.includes("secures order") ||
    combined.includes("secured order") ||
    combined.includes("award of contract") ||
    combined.includes("awarded contract") ||
    combined.includes("receipt of order") ||
    combined.includes("received order") ||
    combined.includes("receivedorder") ||
    combined.includes("work order") ||
    combined.includes("purchase order") ||
    combined.includes("new order") ||
    combined.includes("lowest bidder") ||
    combined.includes("l1 bidder")
  ) {
    return "ORDER_WIN";
  }

  // 6. REGULATORY_ACTION (Penalties, Litigation, SEBI/MCA orders, Approvals, PESO, FDA)
  if (
    combined.includes("penalty") ||
    combined.includes("fine imposed") ||
    combined.includes("order passed by") ||
    combined.includes("sebi order") ||
    combined.includes("enforcement directorate") ||
    combined.includes("search and seizure") ||
    combined.includes("income tax raid") ||
    combined.includes("litigation update") ||
    combined.includes("show cause notice") ||
    combined.includes("adjudication order") ||
    combined.includes("restraint order") ||
    combined.includes("debarred") ||
    combined.includes("peso approval") ||
    combined.includes("regulatory approval") ||
    combined.includes("environmental clearance") ||
    combined.includes("patent granted")
  ) {
    return "REGULATORY_ACTION";
  }

  // 7. GOVERNANCE_RISK (Auditor/CXO resignation, Default, NCLT/IBC, Forensic Audit, Raids, Factory Closures, Rumor Clarifications)
  if (
    combined.includes("resignation of statutory auditor") ||
    combined.includes("resignation of auditor") ||
    combined.includes("auditor resignation") ||
    combined.includes("resignation of chief financial officer") ||
    combined.includes("resignation of cfo") ||
    combined.includes("resignation of managing director") ||
    combined.includes("resignation of director") ||
    combined.includes("resignation of key managerial personnel") ||
    combined.includes("resignation of kmp") ||
    combined.includes("resignation of senior management") ||
    combined.includes("resignation of smp") ||
    combined.includes("cessation of key managerial personnel") ||
    combined.includes("cessation of kmp") ||
    combined.includes("cessation of") ||
    combined.includes("default in payment") ||
    combined.includes("default on payment") ||
    combined.includes("insolvency") ||
    combined.includes("nclt") ||
    combined.includes("cirp") ||
    combined.includes("corporate insolvency") ||
    combined.includes("forensic audit") ||
    combined.includes("fraud") ||
    combined.includes("plant closure") ||
    combined.includes("factory closure") ||
    combined.includes("strike") ||
    combined.includes("lockout") ||
    combined.includes("clarification on news") ||
    combined.includes("clarification regarding news") ||
    combined.includes("response to news") ||
    combined.includes("news verification")
  ) {
    return "GOVERNANCE_RISK";
  }

  // 8. ACQUISITION (Acquisition, Investment in Subsidiary, Stake Purchase, JV)
  if (
    /\bacquisitions?\b/i.test(titleLower) ||
    combined.includes("acquisition of") ||
    combined.includes("investment in subsidiary") ||
    combined.includes("stake acquisition") ||
    combined.includes("joint venture agreement") ||
    combined.includes("incorporation of subsidiary") ||
    combined.includes("strategic partnership") ||
    combined.includes("mou signed")
  ) {
    return "ACQUISITION";
  }

  // 8b. Exchange clarification notices ("Clarification - Financial Results") are queries or routine replies,
  // not financial result statements (already handled above if approvesResults or GOVERNANCE_RISK news verification).
  const isClarificationSubject = /^clarification\b|\bclarification\s*(?:-|on\b|regarding\b)/i.test(titleLower);
  if (isClarificationSubject && !approvesResults) {
    return "ROUTINE_COMPLIANCE";
  }

  // 9. QUARTERLY_EARNINGS (Financial results, investor presentation)
  if (
    combined.includes("financial results") ||
    combined.includes("un-audited financial results") ||
    combined.includes("audited financial results") ||
    combined.includes("investor presentation") ||
    combined.includes("earnings presentation") ||
    combined.includes("regulation 33") ||
    combined.includes("reg 33") ||
    combined.includes("limited review report") ||
    (combined.includes("outcome of board meeting") && (combined.includes("results") || combined.includes("quarter")))
  ) {
    return "QUARTERLY_EARNINGS";
  }

  return "GENERAL";
}

/**
 * Evaluates whether a CREDIT_EVENT announcement represents a routine statutory
 * surveillance reaffirmation (e.g. annual bank line review reaffirming existing ratings
 * with a Stable outlook) vs an actionable price-sensitive credit catalyst
 * (rating upgrade, rating downgrade, negative rating watch, or debt default).
 *
 * In Indian markets, annual surveillance reviews that reaffirm existing ratings
 * without changes to outlook or limits are routine compliance disclosures with zero price impact.
 * Suppressing these prevents portfolio manager alert fatigue while preserving high alerts for
 * upgrades, downgrades, and defaults.
 */
export function isRoutineCreditRatingReaffirmation({ title = "", text = "", summary = "", extractedData = null }) {
  const tLower = (title || "").toLowerCase();
  const sumLower = (summary || "").toLowerCase();
  const txtSnippet = (typeof text === "string" ? text.slice(0, 6000) : "").toLowerCase();
  const combined = `${tLower} ${sumLower} ${txtSnippet}`;

  // 1. MATERIAL CREDIT EVENTS (Price-Sensitive Catalysts / Severe Risks — MUST ALWAYS ALERT)
  // 1a. Rating Downgrade
  const hasDowngrade = /\b(downgrad(ed|e|ing)|revised downwards?|downward revision|rating downgraded|downgrade of)\b/i.test(combined);
  // 1b. Negative Rating Watch / Outlook Revision
  const hasNegativeWatch = /\b(negative outlook|rating watch with negative|watch with negative|placed on negative watch|under watch with negative|revised to negative|outlook.*revised.*negative)\b/i.test(combined);
  // 1c. Debt Default or Non-Payment
  const hasDefault = /\b(defaulted?|delay(ed)? in (debt|interest|principal) servicing|non-payment of|debt default|credit impaired)\b/i.test(combined);
  // 1d. Rating Upgrade
  const hasUpgrade = /\b(upgrad(ed|e|ing)|revised upwards?|upward revision|rating upgraded|outlook revised (from \w+ )?to positive|upgrade of)\b/i.test(combined);

  // If any material credit catalyst is present, this is NOT a routine reaffirmation.
  if (hasDowngrade || hasNegativeWatch || hasDefault || hasUpgrade) {
    return false;
  }

  // Check structured extracted data if provided
  if (extractedData) {
    const extStr = JSON.stringify(extractedData).toLowerCase();
    if (extStr.includes("downgrade") || extStr.includes("upgrade") || extStr.includes("negative")) {
      return false;
    }
    if (extStr.includes("reaffirm") || extStr.includes("stable")) {
      return true;
    }
  }

  // 2. ROUTINE REAFFIRMATION MARKERS
  const hasReaffirmation = /\b(reaffirm(ed|s|ing|ation)?|re-affirm(ed|s|ing|ation)?|retained|maintains?|maintained|reiterat(ed|es)|unchanged)\b/i.test(combined);
  const isSurveillanceOrReview = /\b(annual surveillance|periodic review|surveillance review|bank facilities|credit rating|bank lines)\b/i.test(combined);
  const isStable = /\b(stable\b|reaffirmed\b)/i.test(combined);

  // If explicit reaffirmation is found without upgrade/downgrade/negative watch:
  if (hasReaffirmation) {
    return true;
  }

  // If routine surveillance review of bank facilities with stable outlook:
  if (isSurveillanceOrReview && isStable) {
    return true;
  }

  return false;
}

/**
 * Detects the multi-stage lifecycle of a filing (Stage 1 Results, Stage 1 PPT, Stage 2 Transcript, Stage 2 Audio, Corporate Action, Routine).
 */
export function detectFilingLifecycleStage(title = "", text = "", url = "") {
  const tLower = (title || "").toLowerCase();
  const txtLower = (text || "").toLowerCase();
  const urlLower = (url || "").toLowerCase();
  const combined = `${tLower} ${urlLower} ${txtLower.slice(0, 3000)}`;

  // 0. Explicit Routine Secretarial & Procedural Compliance Filter
  const isRoutineSecretarial =
    tLower.includes("voting result") ||
    tLower.includes("scrutinizer") ||
    tLower.includes("newspaper publication") ||
    tLower.includes("newspaper advertisement") ||
    tLower.includes("trading window") ||
    tLower.includes("loss of share") ||
    tLower.includes("duplicate share") ||
    tLower.includes("compliance certificate") ||
    tLower.includes("certificate under reg") ||
    tLower.includes("record date") ||
    tLower.includes("appointment of") ||
    tLower.includes("cessation of") ||
    tLower.includes("corrigendum") ||
    tLower.includes("errata") ||
    urlLower.includes("votingresult") ||
    urlLower.includes("scrutinizer") ||
    urlLower.includes("corrigendum") ||
    urlLower.includes("errata") ||
    urlLower.includes("newspaper");

  if (isRoutineSecretarial && !tLower.includes("financial result") && !combined.includes("un-audited financial")) {
    return "ROUTINE_COMPLIANCE";
  }

  // 1. Concall Transcript (Stage 2)
  if (
    urlLower.includes("transcript") ||
    tLower.includes("transcript") ||
    combined.includes("transcript of the earnings") ||
    combined.includes("transcript of conference call") ||
    combined.includes("transcript of earnings call") ||
    combined.includes("earnings call transcript") ||
    combined.includes("concall transcript")
  ) {
    return "STAGE_2_TRANSCRIPT";
  }

  // 2. Concall Audio Recording (Stage 2)
  if (
    urlLower.includes("audio") ||
    urlLower.includes("recording") ||
    tLower.includes("audio recording") ||
    tLower.includes("recording of earnings") ||
    combined.includes("audio recording of the") ||
    combined.includes("link for audio recording") ||
    combined.includes("recording of the earnings call") ||
    combined.includes("recording of the concall")
  ) {
    return "STAGE_2_AUDIO";
  }

  // 3. Investor Presentation (Stage 1 PPT)
  if (
    urlLower.includes("presentation") ||
    urlLower.includes("investorppt") ||
    urlLower.includes("earningpresentation") ||
    tLower.includes("investor presentation") ||
    tLower.includes("earnings presentation") ||
    tLower.includes("investor deck") ||
    tLower.includes("presentation on the unaudited") ||
    tLower.includes("presentation on the financial")
  ) {
    return "STAGE_1_PPT";
  }

  // 4. Financial Results Release (Stage 1 Results)
  const isIntimationOrNotice =
    tLower.includes("schedule of") ||
    tLower.includes("intimation of") ||
    tLower.includes("prior intimation") ||
    tLower.includes("board meeting intimation") ||
    tLower.includes("notice of board meeting") ||
    tLower.includes("analysts/institutional") ||
    tLower.includes("investor meet") ||
    tLower.includes("con. call updates") ||
    tLower.includes("conference call updates") ||
    tLower.includes("earnings call intimation");

  const isFinancialResultDoc =
    !isIntimationOrNotice && (
      tLower.includes("financial result") ||
      tLower.includes("un-audited financial") ||
      tLower.includes("unaudited financial") ||
      tLower.includes("audited financial") ||
      tLower.includes("financial results for the quarter") ||
      (tLower.includes("outcome of board meeting") && (combined.includes("financial result") || combined.includes("un-audited") || combined.includes("unaudited") || combined.includes("standalone and consolidated results"))) ||
      (urlLower.includes("financial_result") || urlLower.includes("resultrelease") || urlLower.includes("financialresults"))
    );

  if (isFinancialResultDoc && !isRoutineSecretarial) {
    return "STAGE_1_RESULTS";
  }

  // 5. Major Corporate Actions
  const cat = classifyFilingCategory(title, text, url);
  if (["ORDER_WIN", "CAPEX_COMMISSIONING", "CAPITAL_RAISE", "CAPITAL_RETURN", "RESTRUCTURING", "ACQUISITION", "REGULATORY_ACTION", "CREDIT_EVENT"].includes(cat)) {
    return "MAJOR_CORPORATE_ACTION";
  }

  // 6. Routine Compliance Notice
  return "ROUTINE_COMPLIANCE";
}

/**
 * Category-specific NIM prompt generator for institutional detail extraction.
 */
function getCategoryPrompt(category, ticker, announcementText, investmentThesis = "") {
  const thesisCtx = investmentThesis ? `Investment Thesis: ${investmentThesis}\n` : "";

  const categoryInstructions = {
    RESTRUCTURING: `
Extract restructurings details (Demergers, Mergers, Spin-Offs):
- scheme_type: Nature of transaction (e.g. Amalgamation / Merger by Absorption, Demerger, Slump Sale)
- transferor_entity: Entity/subsidiary being merged (with existing ownership % if stated in text)
- transferee_entity: Resulting parent / operating entity
- swap_ratio: Exact share exchange ratio explicitly stated in this document (e.g. X shares of transferee for Y shares of transferor)
- dilution_percentage: Equity dilution percentage or new shares to be issued to public shareholders, if stated
- financials_absorbed: Turnover and EBITDA or PAT of the merged entity absorbed by the parent (stated with unit; note if figures are in Lakhs or Crores)
- nclt_sebi_stage: Current approval stage and appointed date
- approval_horizon_months: Indicative or statutory approval timeline (e.g. NCLT, SEBI/Exchanges & shareholder approvals)
- strategic_rationale: Stated operational synergies, cost efficiencies, or structural simplification
- key_omissions_or_risks: Critical missing terms or regulatory approval risks
`,
    CAPEX_COMMISSIONING: `
Extract Plant Commissioning & Capacity Expansion details:
- capacity_added_or_expanded: Capacity addition metric with explicit unit from this document
- facility_location: Manufacturing plant or facility location stated in this document
- phase_details: Phase number and current operational status stated in this document
- backward_integration_impact: Operational impact on margins or supply chain independence
- revenue_and_order_visibility: Stated support for order backlog execution
- key_omissions_or_risks: Any disclosed capex overruns, gestation period, or trial run conditions
`,
    CAPITAL_RAISE: `
Extract Capital Raise details (QIP, Preferential Issue, Rights Issue, Subsidiary Infusion):
- raise_type: Method of issuance (e.g. Rights Issue, QIP, Preferential Allotment, Subsidiary Infusion)
- target_entity: Entity receiving capital and relationship (e.g. wholly-owned or material subsidiary, or parent company)
- total_amount_cr: Total capital amount in ₹ Crores explicitly stated in this document
- cumulative_infused_cr: Cumulative capital infused to date vs approved limit, if stated
- parent_cash_outflow_cr: Explicit cash outgo from parent balance sheet, if stated
- shareholding_pct: Post-issue shareholding percentage stated in this document
- issue_price: Issue price per share and face value stated in this document
- use_of_proceeds: Stated operational purpose or deployment of funds
- key_omissions_or_risks: Crucial terms withheld by management (e.g. undisclosed valuation, unstated subscription share, or missing pricing)
`,
    ORDER_WIN: `
Extract Order Bagging & Contract Win details:
- order_value_cr: Total order or contract value in ₹ Crores explicitly stated in this document
- order_breakdown: List ONLY positive substantive project components (scope, geography, product lines). NEVER include negative statements like "not disclosed" or "none disclosed".
- scope_and_voltage: Technical engineering scope explicitly stated in this document
- client_name: Client, counterparty, or developer name if disclosed, or "Anonymous Developer" if withheld
- execution_period_months: Execution timeline in months if explicitly stated, else null
- revenue_visibility_impact: Order scale relative to annual run-rate or order backlog if stated or calculable
- margin_and_thesis_impact: Product mix characteristics (e.g. higher-margin manufactured items vs generic EPC)
- key_omissions_or_risks: Red flags or withheld details (e.g. counterparty anonymity, unstated delivery timeline)
`,
    CAPITAL_RETURN: `
Extract Capital Return details (Bonus, Split, Buyback, Dividend):
- bonus_ratio: e.g., "1:1" or "Not Applicable"
- split_ratio: e.g., "1 to 5" or "Not Applicable"
- buyback_price: Buyback price in ₹ and size in ₹Cr
- record_date: Record date if announced
- promoter_holding_impact: Impact on promoter ownership %
`,
    CREDIT_EVENT: `
Extract Credit Rating changes:
- rating_agency: e.g., CRISIL, CARE, ICRA
- new_rating: Rating designation (e.g., AA+, A1+)
- rating_action: Upgrade, Downgrade, Reaffirmation, Outlook Change
- borrowing_cost_impact: Impact on interest cost and balance sheet strength
`,
    REGULATORY_ACTION: `
Extract Regulatory Actions, Clearances & Penalties:
- regulatory_body: e.g., SEBI, Income Tax, GST Department, NCLT, PESO, USFDA, RDSO
- approval_or_action: Nature of clearance, certification, penalty, or restriction
- fine_amount_cr: Fine/penalty amount in ₹ Cr or ₹ Lakhs (if applicable)
- material_risk_or_catalyst: Impact on operational execution and market access
`,
    GOVERNANCE_RISK: `
Extract Governance, Auditor, Executive, Default & Legal Risk details:
- event_type: Auditor Resignation, CXO/KMP Resignation, Loan Default, Insolvency/NCLT, Search/Seizure/Raid, Forensic Audit, Plant Closure, Rumor Clarification
- key_parties_involved: Names of resigning auditor/executives/lenders/authorities
- stated_reasons: Exact explanation given in the filing
- financial_exposure_cr: Default amount, claim amount, or financial loss in ₹ Cr
- governance_risk_verdict: High Risk Red Flag vs Transitory Administrative Event
`,
    ACQUISITION: `
Extract Acquisition & Investment details:
- target_name: Target company or entity acquired
- deal_value_cr: Deal size/investment in ₹ Crores
- stake_acquired_pct: Stake % acquired
- strategic_rationale: Key reason for acquisition
`,
    QUARTERLY_EARNINGS: `
Extract Quarterly Earnings key highlights:
- revenue_cr: Revenue in ₹ Crores and YoY/QoQ % (CRITICAL: Indian filings report in Lakhs, Millions, or Crores. You MUST convert to ₹ Crores: 1 Crore = 100 Lakhs = 10 Millions. If text says 2,725.28 Millions, that is ₹272.53 Crores, NOT ₹2,725 Crores!)
- pat_cr: Net Profit in ₹ Crores and YoY/QoQ % (convert Lakhs/Millions to ₹ Crores)
- ebitda_margin_pct: Operating margin %
- segmental_highlights: Key division performance
`,
    GENERAL: `
Extract General Corporate Action details:
- key_event: Primary event described
- operational_impact: Impact on company operations
- financial_impact: Impact on finances/cash flow
`
  };

  const instruction = categoryInstructions[category] || categoryInstructions.GENERAL;

  return `
You are a top-tier Indian Equity Analyst. Extract structured data for this corporate filing of ticker ${ticker}.
Category: ${category}
${thesisCtx}

Instruction:
${instruction}

Filing Content:
${announcementText}

Rule: Output ONLY a valid JSON object matching this structure:
{
  "category": "${category}",
  "verdict": "POSITIVE" | "NEGATIVE" | "NEUTRAL",
  "summary": "1-2 sentence executive summary focused on financial/operational mechanics.",
  "extracted_data": {
    /* Put the exact fields requested above in category instruction here */
  }
}
CRITICAL UNIT NORMALIZATION: Indian filings frequently use Lakhs (1 Cr = 100 Lakhs) or Millions (1 Cr = 10 Millions). Check the unit header of the table. ALWAYS convert figures to ₹ Crores. NEVER quote raw unscaled table numbers as Crores.
If any metric is not disclosed in the text, use null. NEVER output filler strings like "Not Disclosed" or "None". Never hallucinate missing numbers.
`;
}

/**
 * Executes specialized NIM extraction for corporate actions.
 */
export async function extractCorporateActionDetails(category, ticker, announcementText, investmentThesis = "") {
  if (category === "GENERAL" || !hasLlmProvider()) {
    return null;
  }

  // Cap text to 32,000 chars for comprehensive full-document processing
  let cappedText = announcementText || "";
  if (cappedText.length > 32000) {
    const half = 15000;
    cappedText = `${cappedText.substring(0, half)}\n\n[... TRUNCATED MIDDLE CONTENT FOR FAST LLM LATENCY ...]\n\n${cappedText.substring(cappedText.length - half)}`;
  }

  const prompt = getCategoryPrompt(category, ticker, cappedText, investmentThesis);
  const systemPrompt = "You are a quantitative corporate action parser for Indian financial filings. Extract precise numeric mechanics and facts with zero fluff.";

  try {
    // Shared failover chain (Groq / Gemini / NIM). This enrichment is optional, so it gets a shorter budget than the verdict.
    const content = await runLlm(systemPrompt, prompt, { temperature: 0.05, maxTotalMs: 60000 });
    let cleanJson = content.replace(/```json\n?/, "").replace(/\n?```/, "").trim();
    const jsonMatch = cleanJson.match(/\{[\s\S]*\}/);
    if (jsonMatch) {
      cleanJson = jsonMatch[0];
    }
    return JSON.parse(cleanJson);
  } catch (err) {
    console.warn(`[LLM ACTION] Corporate-action extraction failed for ${ticker}: ${err.message}`);
    return null;
  }
}

/**
 * Unified, deterministic filing classifier for the Quarterly Deep-Dive Worker.
 * Enforces strict hierarchy:
 * 1. Concall Transcript (Stage 2) - ALWAYS prioritized over audio.
 * 2. Concall Audio (Stage 2) - Only if verified media URL is present.
 * 3. Core Financial Results (Stage 1) - Outcome of board meeting with results.
 * 4. High-Value Operational / Corporate Action.
 * 5. Routine Procedural Compliance.
 */
/** A generic exchange press subject still refers to a document that must be read. */
export function isPressReleaseDocument(title = '') {
  const name = String(title).toLowerCase();
  return /press\s+release|media\s+release/.test(name) &&
    !/newspaper|corrigendum|errata|prior\s+intimation|advertisement|clarification/.test(name);
}

/** Preserve a documented order on the alert/board path when the model underrates it. */
export function isDocumentedOrderFiling({ title = '', text = '', filingCategory = '' } = {}) {
  if (filingCategory !== 'ORDER_WIN' || String(text).trim().length < 200 || /\[NO (?:TEXT EXTRACTED|FILING TEXT AVAILABLE)/i.test(text)) return false;
  const subjectNamesAward = /\b(?:bagging|receiving|award(?:ed)?|won|secured)\b.{0,35}\b(?:orders?|contracts?)\b/i.test(title);
  const documentNamesAward = /\b(?:awarded|received|secured|bagged)\b.{0,80}\b(?:orders?|contracts?)\b/i.test(String(text).slice(0, 3000));
  return subjectNamesAward || documentNamesAward;
}

/** A material PDF whose source cannot be read must be retried and visibly reviewed. */
export function shouldQueueUnreadableMaterialFiling({ title = '', text = '', filingCategory = '', attachmentUrl = null } = {}) {
  if (!attachmentUrl || !/\[NO TEXT EXTRACTED/i.test(text)) return false;
  if (isPressReleaseDocument(title)) return true;
  return new Set([
    'ORDER_WIN', 'CAPEX_COMMISSIONING', 'ACQUISITION', 'CAPITAL_RAISE',
    'RESTRUCTURING', 'REGULATORY_ACTION', 'GOVERNANCE_RISK', 'CREDIT_EVENT'
  ]).has(filingCategory);
}

/** A substantive release needs the same source-grounded guidance and thesis pass as a deck. */
export function shouldQueueMaterialPressRelease({ title = '', text = '', priority = '', impact = '', hasSubstantiveBusinessInsights = false } = {}) {
  if (!isPressReleaseDocument(title)) return false;
  if (String(text).trim().length < 300 || /\[NO (?:TEXT EXTRACTED|FILING TEXT AVAILABLE)/i.test(text)) return false;
  // A documented first operational launch is an event even if the AI assigns LOW priority.
  // Require a present announcement and a concrete product/market/facility object; an
  // aspiration to explore or a historical "first" alone is not enough.
  const firstLaunch = /\bannounc(?:ed|es)\b.{0,45}\blaunch\b.{0,70}\bfirst\b.{0,65}\b(?:product|medicine|drug|formulation|market|facility|plant|commercial\s+shipment|manufacturing\s+line)\b/i.test(text);
  if (firstLaunch) return true;
  const materialPriority = priority === 'HIGH' || (priority === 'MEDIUM' && hasSubstantiveBusinessInsights);
  return materialPriority && !/^(?:NEUTRAL|NO_IMPACT)$/i.test(String(impact).trim());
}

export function classifyFilingForWorker({
  title = "",
  attachmentUrl = "",
  docText = "",
  filingCategory = "",
  deepDiveStatus = ""
}) {
  const tLower = (title || "").toLowerCase();
  const urlLower = (attachmentUrl || "").toLowerCase();
  const textLower = (docText || "").toLowerCase();
  const combined = `${tLower} ${urlLower} ${textLower.slice(0, 4000)}`;

  // 1. Strict procedural title check
  const isStrictProceduralTitle =
    tLower.includes("trading window") ||
    tLower.includes("closure of trading") ||
    tLower.includes("trading window closure") ||
    tLower.includes("loss of share") ||
    tLower.includes("duplicate share") ||
    tLower.includes("compliance certificate") ||
    tLower.includes("certificate under reg") ||
    tLower.includes("newspaper publication") ||
    tLower.includes("newspaper advertisement");

  // 2. Transcript check: Always prioritized over audio!
  // A call invitation / audio-link cover letter often says "the transcript will be uploaded on our website".
  // Text-only transcript signals therefore need a full-length call document or a non-future-tense statement.
  const transcriptTextSignal = (() => {
    if (!/transcript/.test(textLower.slice(0, 6000))) return false;
    if (docText.length >= 3500 && /moderator|question[\s-]+and[\s-]+answer|q\s*&\s*a session|management\s*:|operator\s*:/.test(textLower.slice(0, 20000))) return true;
    const m = textLower.match(/transcript\s+(?:of|for)\s+(?:the\s+)?(?:(?:\d+(?:st|nd|rd|th)\s+)?(?:annual\s+general\s+meeting|agm)|earnings|conference|con\.?\s?call|concall|q[1-4]|investor|analyst)|earnings\s+call\s+transcript|concall\s+transcript/);
    if (!m) return false;
    const ctx = textLower.slice(Math.max(0, m.index - 140), m.index + m[0].length + 140);
    return !/(?:will|shall|would|to)\s+be\s+(?:made\s+)?(?:available|uploaded|hosted|published|posted|shared)|available\s+on\s+(?:the\s+)?(?:company|our|website)|in\s+due\s+course|within\s+\d+\s+(?:working\s+)?days/.test(ctx);
  })();

  const isTranscript =
    deepDiveStatus === "pending_stage2" ||
    tLower.includes("transcript") ||
    urlLower.includes("transcript") ||
    urlLower.includes("calltranscript") ||
    transcriptTextSignal;

  // 3. Audio / Video recording check:
  // Must NOT be a transcript. Must have indication of recording or media link.
  const audioCandidate =
    !isTranscript && (
      deepDiveStatus === "pending_audio" ||
      tLower.includes("audio recording") ||
      /video\s+recor(?:d)?ing/i.test(tLower) ||
      tLower.includes("earnings recording") ||
      urlLower.includes("audio") ||
      urlLower.includes("recording") ||
      textLower.includes("audio recording of the") ||
      /video\s+recor(?:d)?ing\s+of\s+the/i.test(textLower) ||
      textLower.includes("link of audio recording") ||
      textLower.includes("link for audio recording") ||
      textLower.includes("video link") ||
      (tLower.includes("con. call") && textLower.includes("audio recording"))
    );

  const audioUrl = audioCandidate ? extractAudioUrlFromFiling(docText, attachmentUrl) : null;
  const isAudio = Boolean(audioCandidate && audioUrl);

  // 4. Core earnings / Results check
  const isResults =
    deepDiveStatus === "pending_stage1" ||
    filingCategory === "QUARTERLY_EARNINGS" ||
    tLower.includes("financial result") ||
    tLower.includes("outcome of board meeting") ||
    tLower.includes("outcome of the board meeting") ||
    textLower.includes("un-audited financial") ||
    textLower.includes("audited financial") ||
    textLower.includes("statement of unaudited") ||
    textLower.includes("financial results for the quarter");

  // 5. High-value operational / corporate action
  const isHighValueOperational =
    textLower.includes("commercial production") ||
    textLower.includes("commercial operation") ||
    textLower.includes("commissioning of plant") ||
    textLower.includes("plant commissioning") ||
    textLower.includes("order win") ||
    textLower.includes("bagging of order") ||
    textLower.includes("letter of award") ||
    textLower.includes("contract award") ||
    textLower.includes("capacity expansion") ||
    textLower.includes("scheme of arrangement") ||
    textLower.includes("demerger") ||
    textLower.includes("acquisition of");

  // 6. Routine Notice filter
  const isRoutine =
    !isTranscript &&
    !isAudio &&
    !isResults &&
    !isHighValueOperational &&
    (
      isStrictProceduralTitle ||
      docText.length < 450 ||
      textLower.includes("trading window") ||
      textLower.includes("loss of share certificate") ||
      textLower.includes("dematerialisation") ||
      textLower.includes("newspaper publication") ||
      textLower.includes("intimation of schedule of analyst") ||
      textLower.includes("schedule of analyst") ||
      textLower.includes("agm notice") ||
      textLower.includes("e-voting instructions") ||
      textLower.includes("record date")
    );

  let stage = "ROUTINE_COMPLIANCE";
  let stageName = "Routine Compliance";
  let promptStage = "Standard Document";

  if (isTranscript) {
    stage = "STAGE_2_TRANSCRIPT";
    stageName = "Stage 2: Concall Transcript";
    promptStage = "Stage 2 (Concall Transcript Re-assessment)";
  } else if (isAudio) {
    stage = "STAGE_2_AUDIO";
    stageName = "Stage 2: Concall Audio";
    promptStage = "Stage 2 (Concall Audio Deep-Dive)";
  } else if (isResults) {
    stage = "STAGE_1_RESULTS";
    stageName = "Stage 1: Financial Results";
    promptStage = "Stage 1 (Initial Post-Earnings Snapshot)";
  } else if (isHighValueOperational) {
    stage = "MAJOR_CORPORATE_ACTION";
    stageName = "Major Operational Action";
    promptStage = "Operational & Strategic Action";
  }

  return {
    stage,
    stageName,
    promptStage,
    isTranscript,
    isAudio,
    audioCandidate,
    audioUrl,
    isResults,
    isHighValueOperational,
    isRoutine
  };
}
