import crypto from "crypto";
import https from "https";
import { execFileSync } from "child_process";
import { createRequire } from "node:module";
import { dirname, join, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { pool } from "../db/pool.js";
import { PDFParse } from "pdf-parse";
import { sendTelegramMessage } from "./telegram.service.js";
import { GEMINI_API_KEY } from "../config/env.js";
import { backoffDelayMs } from "./retry-policy.service.js";
import { getGeminiModelNames } from "./llm.service.js";
import { findStatementPages, looksGarbled, capDocumentText } from "./statement-pages.service.js";
import { rankScannedTablePages, rotateOcrImages } from "./scanned-statement-pages.service.js";
import { geminiOcrFallbacks, geminiOcrQuotaGate, ocrDeferred, ocrRetryAfterMs, runGeminiOcrWithFallback } from "./ocr-quota.service.js";
import { extractDeterministicFinancials, detectDocumentUnit } from "./financial-validator.service.js";
import { ocrCacheKey, ocrTextCache } from "./ocr-cache.service.js";

const HIGH_KEYWORDS = [
  "order", "contract", "work order", "order win", "loa", "letter of award",
  "tender", "project", "agreement", "strategic",
  "acquisition", "merger", "demerger",
  "expansion", "capacity expansion", "capex", "investment",
  "fund raising", "qip",
  "results", "financial results", "earnings", "guidance", "outlook",
  "margin", "ebitda", "profit warning",
  "delay", "default", "downgrade",
  "resignation", "auditor resignation",
  "fraud", "investigation", "raid", "search", "seizure", "income tax", "it department", "enforcement directorate",
  "news verification", "clarification regarding news", "response to news",
  "insolvency", "nclt",
  "approval", "permission", "peso", "cylinder", "hydrogen", "allotment", "award", "license", "regulatory", "mou", "partnership", "jv", "joint venture", "secures", "secured", "received", "receipt", "patent", "commercial production", "commissioning", "environmental clearance", "ec"
];

const LOW_KEYWORDS = [
  "loss of share certificate", "duplicate certificate",
  "closure of trading window",
  "compliance certificate",
  "regulation 30", "regulation 39",
  "voting results", "scrutinizer report",
  "agm notice", "postal ballot",
  "newspaper publication", "newspaper advertisement", "intimation of closure", "extracts of", "statement of deviation"
];

const MEDIUM_KEYWORDS = [
  "dividend", "interim dividend", "final dividend",
  "board meeting", "committee meeting",
  "credit rating", "reaffirmation",
  "investor meeting", "analyst call", "presentation",
  "allotment of shares", "esop",
  "update", "general update", "intimation"
];

/**
 * Normalizes an announcement title by removing routine prefixes and extra whitespace.
 * Helps in deduplicating news that is slightly differently worded on NSE vs BSE.
 */
export function normalizeTitle(title) {
  if (!title) return "";
  let t = title.toLowerCase();
  
  // Remove common noisy phrases and prefixes
  const noise = [
    "analysts/institutional investor meet/con. call updates",
    "analysts/institutional investor meet",
    "intimation of schedule of analyst / institutional investor meeting",
    "intimation of schedule of analyst / investor meeting",
    "intimation of audio recording", "submission of audio recording",
    "intimation of transcript", "submission of transcript",
    "intimation of ", "updates on ", "copy of ", "general updates - ", 
    "outcome of ", "disclosure under ", "corporate announcement - ",
    "regulation 30 - ", "press release - ", "announcement regarding ",
    "intimation under regulation 30", "outcome of board meeting",
    "submission of ", "regarding ", "intimation for ", "information regarding "
  ];
  
  for (const n of noise) {
    if (t.includes(n)) t = t.replace(n, "");
  }

  // Remove common exchange suffixes
  t = t.replace(/ - (nse|bse)$/, "");
  t = t.replace(/\((nse|bse)\)$/, "");

  // Remove excessive whitespace
  t = t.replace(/\s+/g, " ").trim();
  
  return t || title.toLowerCase().trim();
}

/**
 * First-pass keyword filter to ignore routine filings.
 */
export function shouldProcessAnnouncement(title) {
  const t = String(title || "").toLowerCase();

  // We process everything for the live feed, but we can use keywords to set defaults
  return true; 
}

/**
 * Classifies an announcement title and optional raw text into concall categories: "transcript", "audio", "scheduled", or "done".
 * Returns null if the announcement is not a genuine public earnings concall.
 */
export function getConcallType(title, rawText = "", attachmentUrl = "") {
  const t = String(title || "").toLowerCase();
  const body = String(rawText || "").toLowerCase();
  const attach = String(attachmentUrl || "").toLowerCase();
  const combined = `${t} ${body} ${attach}`;

  // 0. AGM / EGM / Postal Ballot guard — must come first.
  // Procedural notices/ballots are not concalls, BUT AGM audio recordings,
  // webcasts, and transcripts MUST be captured for the deep-dive audio/transcript engine.
  const AGM_PATTERNS = [
    "agm", "egm", "annual general meeting", "extraordinary general meeting",
    "shareholders meeting", "general meeting", "postal ballot",
    "board meeting notice"
  ];
  const hasAudioOrTranscript =
    combined.includes("concall") ||
    combined.includes("transcript") ||
    combined.includes("conference call") ||
    combined.includes("earnings call") ||
    combined.includes("audio recording") ||
    /video\s+recor(?:d)?ing/i.test(combined) ||
    combined.includes("audio link") ||
    combined.includes("video link") ||
    combined.includes("link of audio") ||
    combined.includes("link of video") ||
    combined.includes("recording of") ||
    combined.includes("webcast");

  const isAgmOrPostalBallot = AGM_PATTERNS.some(k => combined.includes(k));
  if (isAgmOrPostalBallot && !hasAudioOrTranscript) {
    return null;
  }

  // A call invitation routinely says "the audio recording and transcript will be available on our website".
  // That is NOT a transcript. Body-only detection requires a full-length document that reads like a call,
  // or a cover letter that already contains a concrete transcript PDF link.
  const coverTranscriptLink = transcriptPdfLinkFromCover(rawText);
  const bodyLooksLikeTranscript = (() => {
    if (!body.includes("transcript")) return false;
    if (coverTranscriptLink) return true;
    // (a) a full-length document that reads like a call
    if (body.length >= 3500 && /moderator|question[\s-]+and[\s-]+answer|q\s*&\s*a session|management\s*:|operator\s*:/.test(body.slice(0, 20000))) {
      return true;
    }
    // (b) an explicit "Transcript of the <earnings/conference call/AGM>" statement that is not future-tense boilerplate
    const m = body.match(/transcript\s+(?:of|for)\s+(?:the\s+)?(?:(?:\d+(?:st|nd|rd|th)\s+)?(?:annual\s+general\s+meeting|agm)|earnings|conference|con\.?\s?call|concall|q[1-4]|investor|analyst)/);
    if (!m) return false;
    const ctx = body.slice(Math.max(0, m.index - 140), m.index + m[0].length + 140);
    const futureTense = /(?:will|shall|would|to)\s+be\s+(?:made\s+)?(?:available|uploaded|hosted|published|posted|shared)|available\s+on\s+(?:the\s+)?(?:company|our|website)|in\s+due\s+course|within\s+\d+\s+(?:working\s+)?days/.test(ctx);
    return !futureTense;
  })();

  // 1. Check for Transcript (most specific)
  if (t.includes("transcript") || bodyLooksLikeTranscript || attach.includes("transcript")) {
    const isConcallFiling = t.includes("con. call") || t.includes("conference call") || t.includes("earnings call") || attach.includes("transcript");
    const isGenericMeet = !isConcallFiling && (
      combined.includes("investor meet") ||
      combined.includes("analyst meet") ||
      combined.includes("investor meeting") ||
      combined.includes("analyst meeting") ||
      combined.includes("investor/analyst meet") ||
      combined.includes("analyst / institutional investor meeting") ||
      combined.includes("meeting with") ||
      combined.includes("interaction with") ||
      combined.includes("one on one") ||
      combined.includes("one-on-one") ||
      combined.includes("group meeting") ||
      combined.includes("group meet") ||
      combined.includes("fund meeting") ||
      combined.includes("roadshow")
    );

    const hasEarningsOrAgmKeywords =
      combined.includes("earnings") ||
      combined.includes("results") ||
      combined.includes("financial results") ||
      combined.includes("agm") ||
      combined.includes("annual general meeting") ||
      /q[1-4]/.test(combined) ||
      /fy\d{2}/.test(combined);

    if (isGenericMeet && !hasEarningsOrAgmKeywords) {
      return null; // Ignore transcripts of private / generic investor meets without earnings/AGM context
    }
    return "transcript";
  }

  // 2. Check for Audio / Video Recording / Webcast Link (indicates concall or AGM is completed)
  const isAudioTitleOrAttach =
    t.includes("audio recording") ||
    /video\s+recor(?:d)?ing/i.test(t) ||
    t.includes("audio link") ||
    t.includes("video link") ||
    t.includes("link of audio") ||
    t.includes("link of video") ||
    t.includes("recording of") ||
    t.includes("webcast") ||
    attach.includes("audio") ||
    attach.includes("recording");

  const bodyLooksLikeFutureAudio = (() => {
    if (!body.includes("audio") && !body.includes("video") && !body.includes("recording") && !body.includes("recoring") && !body.includes("webcast")) return false;
    const m = body.match(/(?:(?:audio|video)\s+recor(?:d)?ing|recording|(?:audio|video)\s+link|transcript\s+and\s+audio|audio\s+and\s+transcript)/i);
    if (!m) return false;
    const ctx = body.slice(Math.max(0, m.index - 140), m.index + m[0].length + 140);
    return /(?:will|shall|would|to)\s+be\s+(?:made\s+)?(?:available|uploaded|hosted|published|posted|shared)|available\s+on\s+(?:the\s+)?(?:company|our|website)|in\s+due\s+course|within\s+\d+\s+(?:working\s+)?days/i.test(ctx);
  })();

  const isIntimationTitle = /intimation|schedule|invite|invitation|notice\s+of/i.test(t) && !/submission\s+of|outcome\s+of/i.test(t);

  const hasAudioRelease = (isAudioTitleOrAttach || (
    (combined.includes("audio recording") ||
     /video\s+recor(?:d)?ing/i.test(combined) ||
     combined.includes("audio link") ||
     combined.includes("video link") ||
     combined.includes("link of audio") ||
     combined.includes("link of video") ||
     combined.includes("recording of") ||
     combined.includes("webcast")) && !bodyLooksLikeFutureAudio && !isIntimationTitle
  ));

  if (hasAudioRelease) {
    const isGenericMeet =
      combined.includes("investor meet") ||
      combined.includes("analyst meet") ||
      combined.includes("investor meeting") ||
      combined.includes("analyst meeting") ||
      combined.includes("investor/analyst meet") ||
      combined.includes("analyst / institutional investor meeting") ||
      combined.includes("meeting with") ||
      combined.includes("interaction with") ||
      combined.includes("one on one") ||
      combined.includes("one-on-one") ||
      combined.includes("group meeting") ||
      combined.includes("group meet") ||
      combined.includes("fund meeting") ||
      combined.includes("roadshow");

    const hasEarningsOrAgmKeywords =
      combined.includes("earnings") ||
      combined.includes("results") ||
      combined.includes("financial results") ||
      combined.includes("agm") ||
      combined.includes("annual general meeting") ||
      /q[1-4]/.test(combined) ||
      /fy\d{2}/.test(combined);

    if (isGenericMeet && !hasEarningsOrAgmKeywords) {
      return null; // Ignore audio of private / generic investor meets without earnings/AGM context
    }
    return "audio";
  }

  // 3. General concall / conference call check
  const hasConcallKeywords =
    combined.includes("concall") ||
    combined.includes("con call") ||
    combined.includes("con. call") ||
    combined.includes("con-call") ||
    combined.includes("conference call") ||
    combined.includes("earnings call");

  // 3b. Also catch "investor/analyst call on <date>" style intimations.
  // BSE often files these as "Intimation of Investor/Analyst Call on 29th May"
  // which has no "concall" keyword but is clearly a scheduled earnings call.
  const hasDateSignal =
    /\d+(?:st|nd|rd|th)?\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)/i.test(combined) ||
    /\d{1,2}[\/\-]\d{1,2}[\/\-]\d{2,4}/.test(combined) ||
    combined.includes("scheduled on") ||
    combined.includes("to be held");

  const hasEarningsSignal =
    combined.includes("earnings") ||
    combined.includes("results") ||
    combined.includes("financial results") ||
    /q[1-4]/.test(combined) ||
    /fy\d{2}/.test(combined);

  const hasCallOnDate =
    // Use word-boundary regex to avoid matching "called", "recall", "locally" etc.
    /\bcall\b/i.test(combined) &&
    (
      // Path A: investor/analyst call + specific date + earnings context
      // Requires BOTH a date AND an earnings signal to avoid triggering on private fund meets.
      // e.g. "Investor/Analyst Call on 29th May for Q4 FY25 Results" → YES
      // e.g. "Investor/Analyst Call on 29th May" (no results mention) → NO
      ((combined.includes("investor") || combined.includes("analyst")) &&
       hasDateSignal && hasEarningsSignal) ||
      // Path B: bare "intimation of call" with an earnings keyword
      // e.g. "Intimation of call for Q4 FY25" → YES
      (/\bintimation of call\b/i.test(combined) && hasEarningsSignal)
    );

  if (!hasConcallKeywords && !hasCallOnDate) {
    return null; // Not concall related at all
  }

  // 4. Exclude private fund meets, roadshows, and one-on-one meetings.
  // Applied to BOTH paths — an earnings concall will never have these meeting phrases.
  // The exchanges' STANDARD subject lines for ANY analyst/earnings call filing contain the words "investor meet"
  // ("Analysts/Institutional Investor Meet/Con. Call Updates", "Analyst / Investor Meet - Intimation").
  // Those words must not, by themselves, mark an earnings-call invitation as a private fund meet.
  const combinedForPrivateCheck = combined
    .replace(/analysts?\s*\/\s*institutional\s+investors?\s+meet(?:\s*\/\s*con\.?\s*call\s+updates)?/g, " con. call updates ")
    .replace(/analysts?\s*\/\s*investors?\s+meet(?:\s*-\s*intimation)?/g, " analyst call intimation ");
  const isPrivateMeet =
    combinedForPrivateCheck.includes("investor meet") ||
    combinedForPrivateCheck.includes("analyst meet") ||
    combinedForPrivateCheck.includes("investor meeting") ||
    combinedForPrivateCheck.includes("analyst meeting") ||
    combinedForPrivateCheck.includes("investor/analyst meet") ||
    combinedForPrivateCheck.includes("analyst / institutional investor meeting") ||
    combinedForPrivateCheck.includes("meeting with") ||
    combinedForPrivateCheck.includes("interaction with") ||
    combinedForPrivateCheck.includes("one on one") ||
    combinedForPrivateCheck.includes("one-on-one") ||
    combinedForPrivateCheck.includes("group meeting") ||
    combinedForPrivateCheck.includes("group meet") ||
    combinedForPrivateCheck.includes("fund meeting") ||
    combinedForPrivateCheck.includes("roadshow") ||
    combinedForPrivateCheck.includes("participating in") ||
    combinedForPrivateCheck.includes("organized by");

  // Private meet without earnings context → always skip.
  // Private meet WITH earnings context (e.g. earnings roadshow Q4) → borderline, still skip
  // because the actual concall will be filed separately.
  if (isPrivateMeet) {
    return null;
  }

  // 5. Determine scheduled vs completed
  const isCompleted =
    t.includes("outcome") || 
    t.includes("completed") || 
    t.includes("concluded") ||
    body.includes("outcome") ||
    body.includes("completed") ||
    body.includes("concluded");

  if (isCompleted) {
    return "done";
  }

  // Otherwise, default to scheduled (since simple "Earnings Call" is upcoming, not completed)
  return "scheduled";
}

/**
 * True when a filing is the invitation / intimation for an EARNINGS call (not a private fund meet or a roadshow).
 */
export function isEarningsConcallInvite(title = "", text = "") {
  if (getConcallType(title, text) !== "scheduled") return false;
  const combined = `${title} ${text}`.toLowerCase();
  return /earnings|results|quarter|q[1-4]\b|fy\s?\d{2}|half[\s-]year/.test(combined);
}

/**
 * The largest rupee amount named in a filing, in ₹ crore (null when none). Reads "Rs. 3.00 Lakhs", "₹25 Cr", "Rs. 1,250 million"
 * and full rupees ("Rs. 50,00,00,000"). Used to size an event, never as a reported figure.
 */
export function largestRupeeAmountCr(text = "") {
  const src = String(text || "");
  let best = null;
  for (const m of src.matchAll(/(?:₹|Rs\.?|INR)\s*([\d,]+(?:\.\d+)?)\s*(crores?|cr\b|lakhs?|lacs?|million|mn\b)?/gi)) {
    const n = parseFloat(m[1].replace(/,/g, ""));
    if (!Number.isFinite(n)) continue;
    const unit = (m[2] || "").toLowerCase();
    let cr;
    if (unit.startsWith("crore") || unit === "cr") cr = n;
    else if (unit.startsWith("lakh") || unit.startsWith("lac")) cr = n / 100;
    else if (unit === "million" || unit === "mn") cr = n / 10;
    else cr = n / 10000000; // a bare figure is full rupees
    if (best === null || cr > best) best = cr;
  }
  return best;
}

/** Incorporating or setting up a subsidiary below this size (₹ crore, largest amount named) is not a thesis event. */
export const IMMATERIAL_SUBSIDIARY_CR = 50;

/**
 * True for the formation of a (wholly-owned) subsidiary / company whose filing names no amount, or only small ones (authorised
 * capital, a subscription of a few lakh). Such filings carry no investment information; the AI used to dress them up as a
 * "Strategic Catalyst" with an invented rationale. A large investment through the new entity is still material. Generic: no ticker.
 */
export function isImmaterialSubsidiaryFormation(title = "", text = "") {
  const t = `${title} ${String(text || "").slice(0, 6000)}`;
  const formation = /\b(?:incorporat\w*|formation|setting\s+up|set\s+up)\b[^.]{0,80}\b(?:subsidiar\w*|wos\b|wholly[\s-]owned|new\s+company)/i.test(t)
    || /\b(?:subsidiar\w*|wholly[\s-]owned)\b[^.]{0,60}\b(?:incorporat\w*|formed|set\s+up)/i.test(t);
  if (!formation) return false;
  // An acquisition, a stake purchase or a capital raise in the same filing makes it a different event.
  if (/\b(?:acqui\w+|stake\s+(?:purchase|sale)|slump\s+sale|merger|amalgamation|demerger|qip|preferential|rights\s+issue)\b/i.test(t)) return false;
  const amount = largestRupeeAmountCr(t);
  return amount === null || amount < IMMATERIAL_SUBSIDIARY_CR;
}

/**
 * Pulls the call date / time / joining link out of an intimation. Dates already in the past are ignored.
 * Returns { date: 'YYYY-MM-DD'|null, time: 'HH:MM'|null, link: string|null } (all IST wall-clock).
 */
export function extractConcallSchedule(text = "", hint = {}, now = new Date()) {
  const src = String(text || "");
  const months = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12 };
  const todayIst = new Date(now.getTime() + 5.5 * 3600000).toISOString().slice(0, 10);

  const candidates = [];
  const push = (y, m, d, idx) => {
    if (!(m >= 1 && m <= 12 && d >= 1 && d <= 31 && y >= 2024 && y <= 2035)) return;
    candidates.push({ iso: `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`, idx });
  };
  for (const m of src.matchAll(/\b(\d{1,2})(?:st|nd|rd|th)?[\s,-]+(jan|feb|mar|apr|may|jun|jul|aug|sept?|oct|nov|dec)[a-z]*\.?,?\s+(\d{4})\b/gi)) push(+m[3], months[m[2].toLowerCase().slice(0, 4) === "sept" ? "sept" : m[2].toLowerCase().slice(0, 3)], +m[1], m.index);
  for (const m of src.matchAll(/\b(jan|feb|mar|apr|may|jun|jul|aug|sept?|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})\b/gi)) push(+m[3], months[m[1].toLowerCase().slice(0, 4) === "sept" ? "sept" : m[1].toLowerCase().slice(0, 3)], +m[2], m.index);
  for (const m of src.matchAll(/\b(\d{1,2})[\/.\-](\d{1,2})[\/.\-](\d{4})\b/g)) push(+m[3], +m[2], +m[1], m.index);

  // The call date is the date written next to the call itself. A letter also prints its OWN date ("Date: 5th November, 2026" in
  // the header, "Date: 05.11.2026" at the foot), an earlier intimation's date and the board-meeting date; JSLL's alert announced
  // the letter date as the call date although the call was on the 16th. The model's date hint is only a fallback for a document
  // that prints no usable date, never a competitor of the printed one.
  const callWord = /\b(?:conference\s+call|earnings\s+call|results?\s+call|concall|con\.\s?call|investor\s+call|analyst\s+call|call)\b/i;
  const firstNewline = src.indexOf("\n");
  const headerEnd = (firstNewline === -1 ? 0 : firstNewline) + 220; // the letter's own header: "Date: ..." right under the title
  const before = (c, n) => src.slice(Math.max(0, c.idx - n), c.idx);
  const future = candidates.filter(c => c.iso >= todayIst).map(c => {
    const labelled = /\b(?:date|dated)\b[\s:.-]*$/i.test(before(c, 25));
    const inHeader = labelled && c.idx <= headerEnd;
    const sentence = before(c, 140).split(/\.\s|\n\s*\n/).pop();
    const nearCall = callWord.test(sentence);
    const aboutBoardOrResults = /\b(?:board|results?|intimation\s+dated|dated)\b/i.test(before(c, 110)) && !nearCall;
    return { ...c, inHeader, nearCall, aboutBoardOrResults, labelled };
  }).filter(c => !c.inHeader && !(c.labelled && !c.nearCall));
  const callIdx = [...src.matchAll(/\b(?:call|conference|concall|con\.\s?call)\b/gi)].map(m => m.index);
  const distToCall = (c) => (callIdx.length ? Math.min(...callIdx.map(i => Math.abs(i - c.idx))) : 0);
  const pool = future.some(c => c.nearCall) ? future.filter(c => c.nearCall) : future.filter(c => !c.aboutBoardOrResults);
  pool.sort((a, b) => distToCall(a) - distToCall(b));
  let date = pool.length ? pool[0].iso : null;
  if (!date && hint.date && /^\d{4}-\d{2}-\d{2}$/.test(hint.date) && hint.date >= todayIst) date = hint.date;

  let time = null;
  if (hint.time && /^\d{1,2}:\d{2}$/.test(hint.time)) time = hint.time.padStart(5, "0");
  if (!time) {
    const m12 = src.match(/\b(\d{1,2})(?:[:.](\d{2}))?\s*(a\.?m\.?|p\.?m\.?)\s*(?:\(?IST\)?)?/i);
    const m24 = src.match(/\b([01]?\d|2[0-3])[:.]([0-5]\d)\s*(?:hrs|hours|IST)\b/i);
    if (m12) {
      let h = +m12[1] % 12;
      if (/p/i.test(m12[3])) h += 12;
      time = `${String(h).padStart(2, "0")}:${m12[2] || "00"}`;
    } else if (m24) {
      time = `${m24[1].padStart(2, "0")}:${m24[2]}`;
    }
  }

  // Only a conferencing / registration link counts: a known provider, or any link written next to "join", "dial-in",
  // "register" or "webcast". A stray URL elsewhere in the document (a slide's source footnote) is not how to join the call.
  const links = [...src.matchAll(/https?:\/\/[^\s"'<>)\]]+/gi)].map(m => ({ url: m[0].replace(/[.,;]+$/, ""), idx: m.index }))
    .filter(l => !/nseindia|bseindia|sebi\.gov/i.test(l.url));
  const joinWords = /\b(?:join|dial[\s-]?in|register|registration|webcast|webinar|pre-?register)/i;
  const nearJoinWord = (l) => joinWords.test(src.slice(Math.max(0, l.idx - 80), l.idx));
  const link = (links.find(l => /diamondpass|choruscall|zoom|webex|teams|meet\.|webcast|researchbytes|orientcapital|bit\.ly|tinyurl|link/i.test(l.url))
    || links.find(nearJoinWord))?.url || null;

  return { date, time, link };
}

/**
 * Detects if an announcement title and text is related to a concall, transcript, or audio recording.
 */
export function isConcallOrTranscript(title, rawText = "") {
  return !!getConcallType(title, rawText);
}


/**
 * Resets announcements stuck in 'pending' for too long.
 */
export async function resetStuckPending(timeoutMs = 15 * 60 * 1000) {
  const timeoutSec = Math.floor(timeoutMs / 1000);
  await pool.query(
    `UPDATE corporate_announcements 
     SET status = 'failed' 
     WHERE status = 'pending' 
     AND processed_at < NOW() - interval '${timeoutSec} seconds'`
  );
  // Auto-archive ancient un-executed deep-dive tasks older than 60 days so they don't block fresh queues
  await pool.query(
    `UPDATE corporate_announcements 
     SET deep_dive_status = 'archived'
     WHERE deep_dive_status IN ('pending_stage1', 'pending_stage2', 'pending_audio')
     AND created_at < NOW() - interval '60 days'`
  ).catch(err => console.warn('[RESET] Ancient deep dive archive error:', err.message));
}

/**
 * Exchange timestamps (NSE "12102026142235" / "12-Oct-2026 14:22:35", BSE "2026-10-23T16:58:29.837")
 * are all IST wall-clock times WITHOUT a zone. Parsing them with `new Date(...)` on a UTC server shifts
 * every filing by 5.5 hours. This pins them to +05:30 and returns an ISO string (or null).
 */
export function parseExchangeTimestamp(value) {
  if (value === null || value === undefined || value === "") return null;
  const raw = String(value).trim();

  // Already zoned (Z or +hh:mm)
  if (/[zZ]$|[+-]\d{2}:?\d{2}$/.test(raw) && /\d{4}-\d{2}-\d{2}T/.test(raw)) {
    const d = new Date(raw);
    return isNaN(d.getTime()) ? null : d.toISOString();
  }

  let m = raw.match(/^(\d{2})(\d{2})(\d{4})(\d{2})(\d{2})(\d{2})$/); // ddmmyyyyHHMMSS
  if (m) return toIstIso(m[3], m[2], m[1], m[4], m[5], m[6]);

  m = raw.match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.\d+)?$/);
  if (m) return toIstIso(m[1], m[2], m[3], m[4], m[5], m[6]);

  m = raw.match(/^(\d{2})-([A-Za-z]{3})-(\d{4})\s+(\d{2}):(\d{2}):(\d{2})$/);
  if (m) {
    const months = { jan: "01", feb: "02", mar: "03", apr: "04", may: "05", jun: "06", jul: "07", aug: "08", sep: "09", oct: "10", nov: "11", dec: "12" };
    const mm = months[m[2].toLowerCase()];
    if (mm) return toIstIso(m[3], mm, m[1], m[4], m[5], m[6]);
  }

  m = raw.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (m) return toIstIso(m[1], m[2], m[3], "00", "00", "00");

  const fallback = new Date(raw);
  return isNaN(fallback.getTime()) ? null : fallback.toISOString();
}

function toIstIso(y, mo, d, h, mi, sec) {
  const dt = new Date(`${y}-${mo}-${d}T${h}:${mi}:${sec}+05:30`);
  return isNaN(dt.getTime()) ? null : dt.toISOString();
}

/**
 * Age of a filing in hours (never negative). Unknown timestamps count as fresh (age 0).
 */
export function getFilingAgeHours(timestamp, now = Date.now()) {
  const iso = parseExchangeTimestamp(timestamp);
  if (!iso) return 0;
  return Math.max(0, (now - new Date(iso).getTime()) / 3600000);
}

/**
 * Formats a Date as BSE's YYYYMMDD query-string date.
 */
function toBseDate(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}${m}${day}`;
}

const BSE_PAGE_LIMIT = 4;

/**
 * Fetches recent announcements from the BSE API for a specific scrip code.
 *
 * The BSE endpoint now REJECTS requests without an explicit date window
 * ("Both From Date and To Date must be provided.") and the old per-category
 * calls silently produced zero rows. A single all-category (strCat=-1) call over
 * a date window returns every category (Result, Board Meeting, Company Update,
 * Analyst/Investor Meet, AGM/EGM, ...) and is paginated.
 *
 * Rows are normalised to the shape the scanner expects (NEWS_ID, NEWSSUB, DT_TM,
 * PDFFLAG) and enriched with ATTACHMENTNAME (the real PDF file name — NEWSID is
 * NOT the document name), the exchange's own descriptive text, and any
 * concall audio link.
 *
 * @param {string} scripCode
 * @param {number} lookbackDays
 */
const BSE_SESSION_TTL_MS = 15 * 60 * 1000;
const BSE_EMPTY_SESSION_TTL_MS = 5 * 60 * 1000;
const BSE_BROWSER_HEADERS = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
  "Accept": "application/json, text/plain, */*",
  "Accept-Language": "en-US,en;q=0.9",
  "Origin": "https://www.bseindia.com",
  "Referer": "https://www.bseindia.com/",
  "Sec-Fetch-Dest": "empty",
  "Sec-Fetch-Mode": "cors",
  "Sec-Fetch-Site": "same-site",
  "Connection": "keep-alive"
};

let bseSession = { cookie: "", at: 0 };

/** Forgets the cached BSE browser session (used after a block, and by tests). */
export function resetBseSession() {
  bseSession = { cookie: "", at: 0 };
}

/** A refused request from an exchange: a block (403/429) rather than a failure of the exchange itself. */
export class ExchangeBlockedError extends Error {
  constructor(message, status) {
    super(message);
    this.name = "ExchangeBlockedError";
    this.blocked = true;
    this.status = status;
  }
}

/**
 * Opens a browser-like session on the BSE site and keeps its cookies for a while: the API refuses requests that arrive
 * without the cookies a real visit sets. Best effort: any failure leaves an empty session and the call is still attempted.
 */
async function getBseCookie() {
  // A session with cookies holds 15 min; a failed or cookie-less warm-up holds briefly. (It used to be cached as an empty cookie that
  // this check ignored, so every stock of a scan paid the homepage request again, up to 15 s each.)
  if (bseSession.at && Date.now() - bseSession.at < (bseSession.cookie ? BSE_SESSION_TTL_MS : BSE_EMPTY_SESSION_TTL_MS)) return bseSession.cookie;
  try {
    const res = await fetch("https://www.bseindia.com/", {
      headers: {
        ...BSE_BROWSER_HEADERS,
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Sec-Fetch-Dest": "document",
        "Sec-Fetch-Mode": "navigate",
        "Sec-Fetch-Site": "none"
      },
      signal: AbortSignal.timeout(15000)
    });
    const raw = typeof res.headers?.getSetCookie === "function" ? res.headers.getSetCookie() : [res.headers?.get?.("set-cookie")].filter(Boolean);
    const cookie = raw.map(c => String(c).split(";")[0].trim()).filter(Boolean).join("; ");
    bseSession = { cookie, at: Date.now() };
  } catch (err) {
    console.warn(`[BSE] Session warm-up failed: ${err.message} — continuing without cookies.`);
    bseSession = { cookie: "", at: Date.now() };
  }
  return bseSession.cookie;
}

/**
 * One BSE API GET: through the owner's relay when BSE_PROXY_URL is set (a host the exchange does not block), otherwise
 * directly with a browser session. A block (403/429) is retried once with a fresh session before it is reported.
 */
async function bseGet(url, scripCode, retryDelayMs) {
  const proxyUrl = (process.env.BSE_PROXY_URL || "").trim().replace(/\/+$/, "");
  const attempt = async () => {
    if (proxyUrl) {
      const headers = { "Accept": "application/json" };
      if (process.env.BSE_PROXY_TOKEN) headers["x-proxy-token"] = process.env.BSE_PROXY_TOKEN;
      return fetch(`${proxyUrl}/?url=${encodeURIComponent(url)}`, { headers, signal: AbortSignal.timeout(30000) });
    }
    const cookie = await getBseCookie();
    return fetch(url, { headers: cookie ? { ...BSE_BROWSER_HEADERS, Cookie: cookie } : { ...BSE_BROWSER_HEADERS }, signal: AbortSignal.timeout(30000) });
  };

  let res = await attempt();
  if (!res.ok && (res.status === 403 || res.status === 429)) {
    resetBseSession();
    if (retryDelayMs > 0) await new Promise(r => setTimeout(r, retryDelayMs));
    res = await attempt();
  }
  if (res.ok) return res;

  let snippet = "";
  try { snippet = String(await res.text()).replace(/\s+/g, " ").trim().slice(0, 120); } catch { /* body unreadable */ }
  const message = `BSE announcements HTTP ${res.status} for scrip ${scripCode}${snippet ? ` (${snippet})` : ""}`;
  if (res.status === 403 || res.status === 429) throw new ExchangeBlockedError(message, res.status);
  throw new Error(message);
}

export async function fetchBseAnnouncements(scripCode, lookbackDays = 7, { retryDelayMs = 800 } = {}) {
  if (!scripCode) return [];

  const baseUrl = `https://api.bseindia.com/BseIndiaAPI/api/AnnSubCategoryGetData/w`;

  const today = new Date();
  const from = new Date(Date.now() - lookbackDays * 24 * 60 * 60 * 1000);

  const seen = new Set();
  const merged = [];

  for (let page = 1; page <= BSE_PAGE_LIMIT; page++) {
    const params = new URLSearchParams({
      pageno: String(page),
      strCat: "-1",
      strPrevDate: toBseDate(from),
      strScrip: String(scripCode),
      strSearch: "P",
      strToDate: toBseDate(today),
      strType: "C",
      subcategory: "-1"
    });

    const res = await bseGet(`${baseUrl}?${params.toString()}`, scripCode, retryDelayMs);
    const data = await res.json();

    // Surface API-level rejections instead of silently reporting "0 announcements".
    if (data && data.Status === false && data.Message) {
      throw new Error(`BSE announcements rejected for scrip ${scripCode}: ${data.Message}`);
    }

    const rows = Array.isArray(data?.Table) ? data.Table : [];
    for (const raw of rows) {
      const id = String(raw.NEWSID || raw.NEWS_ID || raw.XML_NAME || "").trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);

      const description = String(raw.MORE || raw.HEADLINE || "").trim();
      const audioLink = raw.AUDIO_VIDEO_FILE ? String(raw.AUDIO_VIDEO_FILE).trim() : "";
      const extraText = [description, audioLink ? `Audio/Video link: ${audioLink}` : ""].filter(Boolean).join("\n");

      merged.push({
        ...raw,
        NEWS_ID: id,
        NEWSSUB: raw.NEWSSUB,
        DT_TM: parseExchangeTimestamp(raw.DT_TM || raw.NEWS_DT) || raw.DT_TM || raw.NEWS_DT,
        PDFFLAG: raw.PDFFLAG ?? 0,
        ATTACHMENTNAME: raw.ATTACHMENTNAME || null,
        CATEGORYNAME: raw.CATEGORYNAME || null,
        attachment_text: extraText || undefined
      });
    }

    const totalRows = Number(data?.Table1?.[0]?.ROWCNT ?? rows.length);
    if (rows.length === 0 || merged.length >= totalRows) break;
  }

  return merged;
}

const NSE_USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Safari/537.36";

const NSE_BROWSER_HEADERS = {
  "User-Agent": NSE_USER_AGENT,
  "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8",
  "Accept-Language": "en-US,en;q=0.9",
  "Connection": "keep-alive",
  "Upgrade-Insecure-Requests": "1",
  "Sec-Fetch-Dest": "document",
  "Sec-Fetch-Mode": "navigate",
  "Sec-Fetch-Site": "none",
  "Sec-Fetch-User": "?1",
  "Sec-Ch-Ua": '"Chromium";v="129", "Not=A?Brand";v="24", "Google Chrome";v="129"',
  "Sec-Ch-Ua-Mobile": "?0",
  "Sec-Ch-Ua-Platform": '"Windows"',
};

const NSE_LANDING_URLS = [
  "https://www.nseindia.com/companies-listing/corporate-filings-announcements",
  "https://www.nseindia.com/companies-listing/corporate-filings-actions",
  "https://www.nseindia.com/all-reports",
  "https://www.nseindia.com/",
];

function extractCookiesFromResponse(res) {
  const raw = typeof res?.headers?.getSetCookie === "function"
    ? res.headers.getSetCookie()
    : [res?.headers?.get ? res.headers.get("set-cookie") : ""].filter(Boolean);
  const pairs = raw.map((c) => String(c).split(";")[0].trim()).filter(Boolean);
  return pairs.join("; ");
}

function fetchCookiesViaCurl(url) {
  try {
    const args = [
      "-s", "-c", "-",
      "-A", NSE_USER_AGENT,
      "-H", "Accept: text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      "-H", "Accept-Language: en-US,en;q=0.9",
      "-H", "Sec-Fetch-Dest: document",
      "-H", "Sec-Fetch-Mode: navigate",
      "-H", "Sec-Fetch-Site: none",
      url,
    ];
    const output = execFileSync("curl", args, { encoding: "utf8", timeout: 15000 });
    const lines = output.split("\n");
    const pairs = [];
    for (const line of lines) {
      if (!line || line.startsWith("#")) continue;
      const parts = line.split("\t");
      if (parts.length >= 7) {
        pairs.push(`${parts[5]}=${parts[6].trim()}`);
      }
    }
    return pairs.join("; ");
  } catch {
    return "";
  }
}

/**
 * Fetches NSE session cookies with modern browser headers, multi-landing page cascade,
 * and curl fallback for datacenter/cloud IPs (e.g. Oracle Cloud VM) where bare homepage returns 403.
 */
let nseCookies = "";
let nseCookieFailedAt = 0;
const NSE_COOKIE_RETRY_MS = 10 * 60 * 1000;
// Every NSE request is bounded: on 2026-12-05 NSE held cookie-carrying API requests from the Oracle host ~74 s before failing.
const NSE_REQUEST_TIMEOUT_MS = 12 * 1000;
// When a request carrying the session cookie gets no answer, NSE is asked without the cookie until this window passes.
let nseCookieRequestFailedAt = 0;
/** An abort signal that fires after `ms` (the timer never keeps the process alive). */
function nseRequestSignal(ms = NSE_REQUEST_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(Object.assign(new Error(`NSE request timed out after ${ms} ms`), { name: "TimeoutError" })), ms);
  timer.unref?.();
  return controller.signal;
}

export function resetNseCookies() {
  nseCookies = "";
  nseCookieFailedAt = 0;
  nseCookieRequestFailedAt = 0;
}

export async function getNseCookies() {
  if (nseCookies) return nseCookies;
  // a refused cascade is not asked again for every stock of the same run
  if (nseCookieFailedAt && Date.now() - nseCookieFailedAt < NSE_COOKIE_RETRY_MS) return "";

  // 1. Try modern browser fetch across NSE landing pages
  for (const pageUrl of NSE_LANDING_URLS) {
    try {
      const res = await fetch(pageUrl, { headers: NSE_BROWSER_HEADERS, signal: nseRequestSignal() });
      if (res.ok || res.status === 200) {
        const cookies = extractCookiesFromResponse(res);
        if (cookies) {
          nseCookies = cookies;
          nseCookieFailedAt = 0;
          return nseCookies;
        }
      }
    } catch {
      // ignore and try next page or curl fallback
    }
  }

  // 2. Fallback to curl with cookie-jar (bypasses TLS fingerprint blocks on datacenter/cloud IPs)
  for (const pageUrl of NSE_LANDING_URLS) {
    const curlCookies = fetchCookiesViaCurl(pageUrl);
    if (curlCookies) {
      nseCookies = curlCookies;
      nseCookieFailedAt = 0;
      return nseCookies;
    }
  }

  nseCookieFailedAt = Date.now();
  console.warn("[NSE] Could not obtain session cookies — proceeding without cookies (cloud IP likely).");
  return "";
}

/** NSE symbols that were renamed: a filing may carry either one. */
const NSE_SYMBOL_ALIASES = [["HBLPOWER", "HBLENGINE"]];

/** The requested symbol first, then its alias(es). */
function nseSymbolGroup(symbol) {
  const s = String(symbol || "").trim().toUpperCase();
  const group = NSE_SYMBOL_ALIASES.find((g) => g.includes(s));
  return group ? [s, ...group.filter((x) => x !== s)] : [s];
}

/**
 * Keeps only the NSE rows whose own `symbol` field is the requested symbol (or its renamed alias).
 * A row without a symbol is NOT assumed to belong: ownership is never guessed.
 */
export function selectNseRowsForSymbol(rows, symbol) {
  if (!Array.isArray(rows)) return [];
  const wanted = new Set(nseSymbolGroup(symbol));
  return rows.filter((r) => wanted.has(String(r?.symbol || "").trim().toUpperCase()));
}

const nseAnnouncementTime = ann => parseExchangeTimestamp(ann.dt) || parseExchangeTimestamp(ann.an_dt) || parseExchangeTimestamp(ann.sort_date);

export function cleanAttachmentRef(value) {
  if (value === null || value === undefined) return null;
  const trimmed = String(value).trim();
  if (!trimmed || /^(?:-|null|none|n\/?a|undefined)$/i.test(trimmed)) return null;
  return trimmed;
}

export function normalizeNseAnnouncement(ann) {
  const rawAttachment = cleanAttachmentRef(ann.attchmntFile);
  const attachmentFilename = rawAttachment ? rawAttachment.split('/').pop()?.split('?')[0] : null;
  return {
    NEWS_ID: ann.seq_id || attachmentFilename || `${ann.desc}_${ann.sort_date || ann.an_dt || ann.dt}`,
    ALT_IDS: [ann.seq_id, attachmentFilename].filter(Boolean).map(String),
    NEWSSUB: ann.desc,
    DT_TM: nseAnnouncementTime(ann) || ann.sort_date || ann.an_dt || ann.dt,
    SOURCE: 'NSE',
    attachment: rawAttachment
      ? (rawAttachment.startsWith('http') ? rawAttachment : `https://nsearchives.nseindia.com/corporate/${rawAttachment}`)
      : null,
    attachment_text: ann.attchmntText
  };
}

/** The recent feed can return only the latest filings even when its dates request a long history. */
export async function fetchNseHistoricalAnnouncements(symbol, { since, until, fetcher = fetch }) {
  const dayMs = 86_400_000;
  const istMs = 330 * 60_000;
  const start = Date.parse(since + 'T00:00:00Z');
  const end = Date.parse(until + 'T00:00:00Z');
  if (!/^[A-Z0-9&.-]+$/i.test(symbol || '') || !Number.isFinite(start) || !Number.isFinite(end) ||
      end < start || end - start > 1200 * dayMs) throw new Error('A ticker and a bounded historical date range are required');
  const exchangeDate = timestamp => new Date(timestamp).toISOString().slice(0, 10).split('-').reverse().join('-');
  const filings = new Map();
  for (let from = start; from <= end; from += 90 * dayMs) {
    const to = Math.min(end, from + 89 * dayMs);
    for (const alias of nseSymbolGroup(symbol)) {
      const url = new URL('https://www.nseindia.com/api/corporate-announcements');
      url.search = new URLSearchParams({ index: 'equities', symbol: alias, from_date: exchangeDate(from), to_date: exchangeDate(to) });
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 10000);
      let payload;
      try {
        const response = await fetcher(url, { signal: controller.signal,
          headers: { 'User-Agent': NSE_USER_AGENT, Accept: 'application/json',
            Referer: 'https://www.nseindia.com/companies-listing/corporate-filings-announcements' } });
        if (!response.ok) throw new Error(`Dated NSE archive returned HTTP ${response.status} for ${alias} from ${exchangeDate(from)}`);
        payload = await response.json();
      } finally {
        clearTimeout(timer);
      }
      if (!Array.isArray(payload)) throw new Error('Dated NSE archive did not return a filing list');
      for (const row of selectNseRowsForSymbol(payload, symbol)) {
        const timestamp = Date.parse(nseAnnouncementTime(row)) + istMs;
        if (!Number.isFinite(timestamp) || timestamp < from || timestamp >= to + dayMs) continue;
        const filing = normalizeNseAnnouncement(row);
        if (/^(?:general\s+)?updates$/i.test(filing.NEWSSUB || '') &&
            /\babout\s+(?:an?\s+)?investor(?:s|['’]s)?\s+presentation\b/i.test(filing.attachment_text || '')) {
          filing.NEWSSUB = 'Investor Presentation';
        }
        filings.set(String(filing.NEWS_ID), filing);
      }
    }
  }
  return [...filings.values()].sort((a, b) => a.DT_TM.localeCompare(b.DT_TM));
}

/**
 * Fetches recent announcements from NSE API for a specific symbol.
 * @param {string} symbol
 * @param {number} lookbackDaysNum Number of days to look back (default 30)
 */
export async function fetchNseAnnouncements(symbol, lookbackDaysNum = 30) {
  if (!symbol) return [];
  const cookies = await getNseCookies();

  const toDateObj = new Date();
  const fromDateObj = new Date();
  fromDateObj.setDate(fromDateObj.getDate() - lookbackDaysNum);

  const formatDate = (d) => {
    const day = String(d.getDate()).padStart(2, '0');
    const month = String(d.getMonth() + 1).padStart(2, '0');
    const year = d.getFullYear();
    return `${day}-${month}-${year}`;
  };

  const fromDateStr = formatDate(fromDateObj);
  const toDateStr = formatDate(toDateObj);

  // An endpoint that answered (even with no rows of this symbol) is an empty feed; no answer from any endpoint is a failure.
  let answered = 0;
  const failures = [];
  const getRows = async (url, refererSymbol) => {
    const referer = `https://www.nseindia.com/companies-listing/corporate-filings-announcements`;
    // the session cookie first (NSE has required it at times); without it when the cookie request gets no answer
    const cookieHeld = nseCookieRequestFailedAt && Date.now() - nseCookieRequestFailedAt < NSE_COOKIE_RETRY_MS;
    for (const withCookie of cookies && !cookieHeld ? [true, false] : [false]) {
      try {
        const res = await fetch(url, {
          headers: {
            "User-Agent": NSE_USER_AGENT,
            "Accept": "application/json, text/plain, */*",
            "Referer": referer,
            ...(withCookie ? { "Cookie": cookies } : {}),
            "Sec-Fetch-Dest": "empty",
            "Sec-Fetch-Mode": "cors",
            "Sec-Fetch-Site": "same-origin",
          },
          signal: nseRequestSignal(),
        });
        if (res.status === 401 || res.status === 403) {
          if (withCookie) resetNseCookies();
          failures.push(`HTTP ${res.status}`);
          continue;
        }
        if (res.ok) {
          const body = await res.json();
          answered++;
          return Array.isArray(body) ? body : [];
        }
        failures.push(`HTTP ${res.status}`);
      } catch (err) {
        // no answer (network failure or timeout): with the cookie, stop sending it for a while and ask again without it
        failures.push(err?.name === "TimeoutError" ? "timeout" : (err?.cause?.code || err?.message || "fetch failed"));
        if (withCookie) {
          nseCookieRequestFailedAt = Date.now();
          console.warn(`[NSE] A request with the session cookie got no answer (${failures.at(-1)}); asking without the cookie for ${NSE_COOKIE_RETRY_MS / 60000} min.`);
        }
      }
    }

    // Resilient fallback: curl with cookies and referer (for datacenter IPs where undici TLS is blocked); not while
    // cookie-carrying requests go unanswered (curl blocks the process until its own timeout)
    if (cookies && !(nseCookieRequestFailedAt && Date.now() - nseCookieRequestFailedAt < NSE_COOKIE_RETRY_MS)) {
      try {
        const args = [
          "-s",
          "-A", NSE_USER_AGENT,
          "-H", "Accept: application/json, text/plain, */*",
          "-H", `Referer: ${referer}`,
          "-H", `Cookie: ${cookies}`,
          "-H", "Sec-Fetch-Dest: empty",
          "-H", "Sec-Fetch-Mode: cors",
          "-H", "Sec-Fetch-Site: same-origin",
          url,
        ];
        const out = execFileSync("curl", args, { encoding: "utf8", timeout: 15000 });
        const body = JSON.parse(out);
        answered++;
        return Array.isArray(body) ? body : [];
      } catch {
        // curl also failed or output was not json
        failures.push("curl failed");
      }
    }

    return [];
  };

  try {
    // NSE's NextApi answers with the latest filings of the WHOLE market (any symbol, even a made-up one) since 2026-11-06, and
    // that answer is never empty, so the old "empty -> legacy endpoint" fallback never fired. Every row is therefore checked
    // against the requested symbol, and only rows that belong to it count; no matching row -> the per-symbol endpoint.
    let foreignRows = 0;
    const mine = (rows) => {
      const kept = selectNseRowsForSymbol(rows, symbol);
      foreignRows += rows.length - kept.length;
      return kept;
    };

    let data = mine(await getRows(
      `https://www.nseindia.com/api/NextApi/apiClient/GetQuoteApi?functionName=getCorporateAnnouncement&symbol=${symbol}&marketApiType=equities&subject=&fromDate=${fromDateStr}&toDate=${toDateStr}`,
      symbol
    ));

    if (data.length === 0) {
      // the per-symbol endpoint filters on the server; the requested symbol first, then its renamed alias (HBLPOWER <-> HBLENGINE)
      for (const sym of nseSymbolGroup(symbol)) {
        data = mine(await getRows(
          `https://www.nseindia.com/api/corporate-announcements?index=equities&symbol=${sym}&from_date=${fromDateStr}&to_date=${toDateStr}`,
          sym
        ));
        if (data.length) break;
      }
    }

    if (foreignRows > 0) {
      console.warn(`[NSE] ${symbol}: the API returned ${foreignRows} filing(s) of other companies (dropped; they would have been saved under ${symbol}).`);
    }
    if (!answered) {
      // callers count this as an NSE error; an empty list would read as "no new filings" while the feed is down
      throw Object.assign(new Error(`NSE gave no answer for ${symbol} (${[...new Set(failures)].join(", ") || "no request"})`), { code: "NSE_UNREACHABLE" });
    }

    const lookbackDate = new Date();
    lookbackDate.setDate(lookbackDate.getDate() - lookbackDaysNum);

    return (Array.isArray(data) ? data : [])
      .filter(ann => {
        const iso = nseAnnouncementTime(ann);
        const annDate = iso ? new Date(iso) : new Date(ann.sort_date || ann.an_dt || ann.dt);
        return annDate >= lookbackDate;
      })
      .map(normalizeNseAnnouncement);
  } catch (err) {
    if (err.code === "NSE_UNREACHABLE") throw err;
    console.error(`[NSE API ERROR] Failed for ${symbol}:`, err.message);
    return [];
  }
}

/**
 * Generates a unique hash for an announcement to prevent duplicates 
 * when source_id (NEWS_ID) is missing or unreliable.
 */
export function generateAnnouncementHash(ticker, title, timestamp, discriminator = null) {
  // An exchange ID identifies a filing before its PDF is available. Standard exchange subjects
  // can repeat for different orders on one day; cross-exchange copies are checked by content.
  const norm = normalizeTitle(title);
  const iso = parseExchangeTimestamp(timestamp);
  const date = iso ? iso.split('T')[0] : 'nodate';
  const disc = discriminator ? `:${discriminator}` : '';
  const data = `${ticker}:${norm}:${date}${disc}`;
  return crypto.createHash("md5").update(data).digest("hex");
}

/**
 * Checks if an announcement has already been processed or ingested in the DB.
 */
export async function isAnnouncementProcessed(ticker, sourceId, titleHash, altSourceIds = []) {
  // One NSE filing has two ids: its file name (what the NextApi-era rows stored) and a numeric seq_id (what the per-symbol endpoint
  // returns). Either one means "already stored", otherwise a change of endpoint would re-ingest the last 30 days.
  const ids = [...new Set([sourceId, ...(altSourceIds || [])].map((x) => (x == null ? "" : String(x).trim())).filter(Boolean))];
  // A 'failed' row (classification could not run) counts as "already handled" only while its backoff timer is running;
  // once the timer passes (or if none was recorded) it is picked up again.
  const result = await pool.query(
    `SELECT id FROM corporate_announcements
     WHERE ticker = $1
     AND (($2::text[] IS NOT NULL AND source_id = ANY($2::text[])) OR title_hash = $3)
     AND (status != 'failed'
          OR (status = 'failed' AND (event_analysis->>'scan_next_retry_at')::timestamptz > NOW()))`,
    [ticker, ids.length ? ids : null, titleHash]
  );
  return result.rows.length > 0;
}

/**
 * Records one more failed classification of a saved 'failed' row and schedules its next retry with growing delay
 * (5, 10, 20, 30, 60 minutes) so a provider outage is not hammered every scan cycle.
 * @returns {{failures: number, nextRetryAt: Date|null}}
 */
export async function recordClassificationFailure(ticker, sourceId, titleHash) {
  const cleanSourceId = sourceId && String(sourceId).trim().length > 0 ? String(sourceId).trim() : null;
  const { rows } = await pool.query(
    `UPDATE corporate_announcements
     SET event_analysis = COALESCE(event_analysis, '{}'::jsonb) || jsonb_build_object(
           'scan_failures', COALESCE((event_analysis->>'scan_failures')::int, 0) + 1,
           'scan_first_failed_at', COALESCE(event_analysis->>'scan_first_failed_at', NOW()::text))
     WHERE ticker = $1
       AND (($2::text IS NOT NULL AND source_id = $2) OR title_hash = $3)
       AND status = 'failed'
     RETURNING (event_analysis->>'scan_failures')::int AS failures`,
    [ticker, cleanSourceId, titleHash]
  );
  if (!rows[0]) return { failures: 0, nextRetryAt: null };
  const failures = rows[0].failures || 1;
  const nextRetryAt = new Date(Date.now() + backoffDelayMs(failures));
  await pool.query(
    `UPDATE corporate_announcements
     SET event_analysis = COALESCE(event_analysis, '{}'::jsonb) || jsonb_build_object('scan_next_retry_at', $1::text)
     WHERE ticker = $2
       AND (($3::text IS NOT NULL AND source_id = $3) OR title_hash = $4)
       AND status = 'failed'`,
    [nextRetryAt.toISOString(), ticker, cleanSourceId, titleHash]
  );
  return { failures, nextRetryAt };
}

/**
 * Extracts rupee amounts (normalised to a plain number string) from free text, e.g. "₹420 Cr", "Rs. 1,250.5 crore".
 */
function extractAmounts(text) {
  const out = new Set();
  const src = String(text || "");
  for (const m of src.matchAll(/(?:₹|rs\.?|inr)\s*([\d,]+(?:\.\d+)?)/gi)) out.add(String(parseFloat(m[1].replace(/,/g, ""))));
  for (const m of src.matchAll(/([\d,]+(?:\.\d+)?)\s*(?:cr\b|crores?\b|lakhs?\b|mn\b|million\b)/gi)) out.add(String(parseFloat(m[1].replace(/,/g, ""))));
  return out;
}

/**
 * True when BOTH texts quote rupee amounts and they share none — i.e. two different deals/orders.
 */
function amountsDiffer(a, b) {
  const A = extractAmounts(a);
  const B = extractAmounts(b);
  if (A.size === 0 || B.size === 0) return false;
  for (const v of A) if (B.has(v)) return false;
  return true;
}

/**
 * Checks if a Telegram alert for a specific event identity has ALREADY been sent
 * for this ticker within the last 6 to 24 hours.
 * Prevents duplicate alerts when NSE and BSE publish slightly different titles or multiple
 * circulars for the exact same underlying event, while allowing distinct events to pass.
 */
export async function isEventAlertRecentlySent({ ticker, title, summary, concall_type, is_earnings_release, attachment_url, filing_category, filing_date = null }) {
  if (!ticker) return false;
  const hasFilingDate = filing_date != null && !Number.isNaN(Date.parse(filing_date));
  const windowWhere = (baseParams, hours) => {
    if (!hasFilingDate) return { clause: `processed_at > NOW() - interval '${hours} hours'`, params: baseParams };
    const idx = baseParams.length + 1;
    return {
      clause: `(processed_at > NOW() - interval '${hours} hours' OR (filing_date IS NOT NULL AND ABS(EXTRACT(EPOCH FROM (filing_date - $${idx}::timestamptz))) <= ${hours * 3600}))`,
      params: [...baseParams, String(filing_date)]
    };
  };

  // 1. Check attachment URL / filename matching first if present (Exact & Base Document Deduplication)
  if (attachment_url) {
    const rawFilename = attachment_url.split('/').pop()?.split('?')[0];
    if (rawFilename && rawFilename.length > 8) {
      // 1a. Exact filename match
      const exactWin = windowWhere([ticker, `%${rawFilename}%`], 24);
      const res = await pool.query(
        `SELECT id FROM corporate_announcements 
         WHERE ticker = $1 
           AND sent_to_telegram = true 
           AND attachment_url ILIKE $2 
           AND ${exactWin.clause}`,
        exactWin.params
      );
      if (res.rows.length > 0) return true;

      // 1b. Base document match (stripping NSE timestamp prefix e.g. TIMETECHNO_29092026204150_Outcome29092026_signed.pdf -> Outcome29092026_signed.pdf)
      const baseFilename = rawFilename.replace(/^[A-Z0-9]+_\d{14}_/i, "").replace(/^\d{14}_/, "");
      if (baseFilename && baseFilename.length >= 10 && baseFilename !== rawFilename) {
        const baseWin = windowWhere([ticker, `%${baseFilename}%`], 24);
        const baseRes = await pool.query(
          `SELECT id FROM corporate_announcements 
           WHERE ticker = $1 
             AND sent_to_telegram = true 
             AND attachment_url ILIKE $2 
             AND ${baseWin.clause}`,
          baseWin.params
        );
        if (baseRes.rows.length > 0) return true;
      }
    }
  }

  // Distinct orders and commissioning events can share the exact standard exchange subject
  // and even the same amount. The filename checks above and the scanner's PDF-content check
  // handle actual copies; title/summary similarity must not suppress a new source document.
  if (["ORDER_WIN", "CAPEX_COMMISSIONING"].includes(filing_category)) return false;

  // 2. Earnings Release deduplication check (1 release alert per ticker per 24 hours)
  if (is_earnings_release) {
    const earnWin = windowWhere([ticker], 24);
    const res = await pool.query(
      `SELECT id FROM corporate_announcements 
       WHERE ticker = $1 
         AND sent_to_telegram = true 
         AND is_earnings_release = true 
         AND ${earnWin.clause}`,
      earnWin.params
    );
    if (res.rows.length > 0) return true;
  }

  // 3. Concall Stage deduplication check (1 alert per concall_type stage per ticker per 24 hours)
  if (concall_type) {
    const typeKeyword = concall_type;
    // Only look at the filing's own title/summary (raw_text matches words like "audio" or "scheduled" almost anywhere)
    // and, for scheduled/done calls, require an actual call-style title.
    const keywordPattern = (typeKeyword === 'audio' || typeKeyword === 'transcript')
      ? `%${typeKeyword}%`
      : `%call%`;
    const callWin = windowWhere([ticker, keywordPattern], 24);
    const res = await pool.query(
      `SELECT id FROM corporate_announcements 
       WHERE ticker = $1 
         AND sent_to_telegram = true 
         AND (
           title ILIKE $2 
           OR summary ILIKE $2
         ) 
         AND ${callWin.clause}`,
      callWin.params
    );
    if (res.rows.length > 0) return true;
  }

  // 4. Major Board Action / Restructuring Same-Day Event Deduplication (Rolling 3-hour window)
  // Prevents duplicate alerts when a board meeting outcome is filed, followed by an annexure/scheme filing minutes later.
  const SINGULAR_CATEGORIES = new Set([
    "RESTRUCTURING",
    "CAPITAL_RAISE",
    "CAPITAL_RETURN",
    "ACQUISITION",
    "CREDIT_EVENT"
  ]);

  if (filing_category && SINGULAR_CATEGORIES.has(filing_category)) {
    const { rows: recentCatRows } = await pool.query(
      `SELECT id, title, summary, raw_text, filing_category FROM corporate_announcements 
       WHERE ticker = $1 
         AND sent_to_telegram = true 
         AND filing_category = $2
         AND processed_at > NOW() - interval '3 hours'`,
      [ticker, filing_category]
    );

    if (recentCatRows.length > 0) {
      for (const prev of recentCatRows) {
        // If either title is generic corporate outcome/announcement wording
        const genericTitles = new Set(["outcome", "board", "meeting", "scheme", "arrangement", "disclosure", "regulation", "general", "update", "updates", "intimation"]);
        const titleWords = (title || "").toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length > 3);
        const prevTitleWords = (prev.title || "").toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length > 3);
        const isCurrentGeneric = titleWords.length === 0 || titleWords.every(w => genericTitles.has(w));
        const isPrevGeneric = prevTitleWords.length === 0 || prevTitleWords.every(w => genericTitles.has(w));

        if (isCurrentGeneric || isPrevGeneric) {
          return true;
        }

        // Check summary keyword/entity overlap (e.g., subsidiary or transaction name)
        if (summary && prev.summary) {
          const currentSumTokens = summary.toLowerCase().replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter(w => w.length >= 4);
          const prevSumLower = prev.summary.toLowerCase();
          const overlap = currentSumTokens.filter(t => prevSumLower.includes(t));
          if (overlap.length >= 2) {
            return true;
          }
        }
      }
    }
  }

  // 5. Same-Day Event Identity Deduplication (Same ticker + matching subject tokens within 12 hours)
  if (title) {
    // Extract key identifying words (ignore generic stock/corporate stop words & press wrappers)
    const stopWords = new Set([
      "outcome", "board", "meeting", "intimation", "disclosure", "update", "updates", 
      "general", "under", "regulation", "sebi", "lodr", "ltd", "limited", "the", "and", 
      "for", "with", "share", "shares", "company", "announcement", "press", "release", 
      "media", "news", "dated", "regarding", "about", "copy", "submission", "schedule",
      "notice", "circular", "investor", "investors"
    ]);
    const tokens = title.toLowerCase().replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter(w => w.length > 3 && !stopWords.has(w));
    
    if (tokens.length > 0) {
      const idWin = windowWhere([ticker], 12);
      const { rows } = await pool.query(
        `SELECT id, title, summary, raw_text, filing_category FROM corporate_announcements 
         WHERE ticker = $1 
           AND sent_to_telegram = true 
           AND ${idWin.clause}`,
        idWin.params
      );
      
      for (const prev of rows) {
        // Compare only against the earlier alert's own title + summary (its 4,000-char raw_text matches generic words everywhere)
        const prevText = `${prev.title || ""} ${prev.summary || ""}`.toLowerCase();
        if (amountsDiffer(summary, prev.summary)) continue; // different ₹ amounts => different order / deal / investment
        const matchingTokens = tokens.filter(t => prevText.includes(t));
        // Distinct events from the same company routinely share 1-2 generic words ("order", "subsidiary").
        // Require strong overlap before suppressing an alert.
        if (matchingTokens.length >= 3 || (tokens.length === 2 && matchingTokens.length === 2)) {
          return true;
        }
      }
    }
  }

  // 6. Cross-Category Summary Entity & Generic Wrapper Overlap (Rolling 12-hour window)
  // Catches duplicate marketing disclosures (e.g. "Press Release" or "General Updates")
  // that accompany or follow statutory disclosures (e.g. strategic partnership, subsidiary incorporation, order win)
  if (summary) {
    const sumWin = windowWhere([ticker], 12);
    const { rows: sumRows } = await pool.query(
      `SELECT id, title, summary, raw_text, filing_category FROM corporate_announcements 
       WHERE ticker = $1 
         AND sent_to_telegram = true 
         AND ${sumWin.clause}`,
      sumWin.params
    );

    const SUMMARY_STOP_WORDS = new Set([
      "company", "companies", "limited", "board", "directors", "director", "meeting", 
      "intimation", "disclosure", "disclosures", "regulation", "regulations", "sebi", 
      "lodr", "approved", "approval", "approvals", "dated", "hereby", "informs", 
      "held", "disclosed", "pursuant", "regarding", "information", "exchange", 
      "exchanges", "stock", "announcement", "announcements", "outcome", "business", 
      "financial", "financials", "quarter", "quarterly", "ended", "ending", "statement", 
      "statements", "details", "under", "general", "press", "release", "media", 
      "update", "updates", "report", "reports", "submission", "letter", "signed", 
      "enclosed", "herewith", "scheduled", "consider", "committee", "further", "shall", 
      "their", "about", "which", "would", "there", "these", "other", "after", "first", 
      "second", "third", "fourth", "annual", "month", "months", "years", "today", 
      "yesterday", "million", "billion", "crores", "crore", "lakhs", "rupees", 
      "indian", "india", "private", "public", "proceedings", "transacted", "matters",
      "noted", "taken", "record", "office", "registered", "place", "copy"
    ]);

    const tickerWord = String(ticker || "").toLowerCase();
    const sumWords = summary.toLowerCase()
      .replace(/[^a-z0-9\s]/g, " ")
      .split(/\s+/)
      .filter(w => w.length >= 4 && !SUMMARY_STOP_WORDS.has(w) && !(tickerWord && (w === tickerWord || tickerWord.startsWith(w))));

    const GENERIC_WRAPPER_REGEX = /\b(press release|media release|general update|general updates|corporate announcement|company update|business update|disclosure under regulation 30|intimation under regulation 30|outcome of board meeting|investor update)\b/i;
    const isCurrentWrapper = GENERIC_WRAPPER_REGEX.test(title || "") || filing_category === "GENERAL" || !filing_category;

    for (const prev of sumRows) {
      if (!prev.summary) continue;

      const prevTitle = prev.title || "";
      const prevSumLower = prev.summary.toLowerCase();
      const prevCombined = `${prevTitle.toLowerCase()} ${prevSumLower}`;
      if (amountsDiffer(summary, prev.summary)) continue; // different ₹ amounts => a different event

      const commonWords = sumWords.filter(w => prevCombined.includes(w));
      const isPrevWrapper = GENERIC_WRAPPER_REGEX.test(prevTitle) || prev.filing_category === "GENERAL";
      const isSameCategory = prev.filing_category === filing_category;

      // 6a. If either filing is a generic wrapper (Press Release / Media Release / GENERAL):
      // 2 or more substantive entity tokens indicate it is marketing/PR duplication of the same event
      if ((isCurrentWrapper || isPrevWrapper) && commonWords.length >= 3) {
        return true;
      }

      // 6b. Same-category filings: 4 or more substantive content words match across summaries
      if (isSameCategory && commonWords.length >= 4) {
        return true;
      }

      // 6c. Cross-category match: 6 or more substantive entity tokens match across summaries
      if (commonWords.length >= 6) {
        return true;
      }
    }
  }

  return false;
}


/**
 * True when the SAME filing was already alerted in the last 24h under a slightly different exchange title.
 * Compares full normalised titles (equality / containment) — NOT a 3-word prefix, which used to swallow
 * distinct filings such as "Award of Order ..." for two different customers.
 */
export async function isFuzzyDuplicateTitle(ticker, title) {
  const norm = normalizeTitle(title);
  if (!ticker || !norm || norm.length < 20) return false;
  const { rows } = await pool.query(
    `SELECT title FROM corporate_announcements
     WHERE ticker = $1
       AND status = 'sent'
       AND processed_at > NOW() - interval '24 hours'`,
    [ticker]
  );
  return rows.some(r => {
    const prev = normalizeTitle(r.title);
    return prev.length >= 20 && (prev === norm || (norm.length >= 30 && (prev.includes(norm) || norm.includes(prev))));
  });
}

/** Stable identity of the complete extracted PDF, independent of exchange title and filename. */
export function documentContentHash(extractedText) {
  const normalized = String(extractedText || '').replace(/\s+/g, ' ').trim();
  return normalized.length >= 150 ? crypto.createHash('sha256').update(normalized).digest('hex') : null;
}

/** Cross-exchange document deduplication, requiring the full body rather than a shared cover. */
export async function findContentDuplicate(ticker, extractedText, withinDays = 10) {
  const text = String(extractedText || "");
  const hash = documentContentHash(text);
  if (!ticker || !hash) return null;
  const { rows } = await pool.query(
    `SELECT id, status, deep_dive_status, sent_to_telegram, title, raw_text, event_analysis->>'content_hash' AS content_hash
     FROM corporate_announcements
     WHERE ticker = $1
       AND created_at > NOW() - ($2 || ' days')::interval
       AND status != 'failed'
       AND (event_analysis->>'content_hash' = $3 OR raw_text LIKE $4)
     ORDER BY created_at DESC LIMIT 50`,
    [ticker, String(withinDays), hash, `%${text.slice(0, 150)}%`]
  );
  return rows.find(row => row.content_hash === hash ||
    row.event_analysis?.content_hash === hash ||
    (text.length <= 4000 && String(row.raw_text || '').endsWith(text))) || null;
}

/**
 * Saves a processed announcement to the database.
 * If the row already exists as 'pending' (capped from a previous run),
 * it is promoted to 'sent' or 'ignored' so it isn't evaluated again.
 */
export async function saveAnnouncement({
  stock_id, ticker, source_id, title_hash, title, raw_text, priority, impact, confidence, summary, status, sent_to_telegram, is_earnings_release, attachment_url, filing_date,
  filing_category = "GENERAL", event_analysis = null, deep_dive_status = "not_required", key_data = null, deep_dive_indicator = null
}) {
  await pool.query(
    `INSERT INTO corporate_announcements 
      (stock_id, ticker, source_id, title_hash, title, raw_text, priority, impact, confidence, summary, status, sent_to_telegram, is_earnings_release, processed_at, attachment_url, filing_date, filing_category, event_analysis, deep_dive_status, key_data, deep_dive_indicator)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, NOW(), $14, $15, $16, $17, $18, $19, $20)
     ON CONFLICT (ticker, source_id) DO UPDATE
       SET status = CASE
             -- Promote if currently pending (capped mid-run) OR failed (NIM outage, now recovered)
             WHEN corporate_announcements.status IN ('pending', 'failed') THEN EXCLUDED.status
             ELSE corporate_announcements.status
           END,
           sent_to_telegram = CASE
             WHEN corporate_announcements.status IN ('pending', 'failed') THEN EXCLUDED.sent_to_telegram
             ELSE corporate_announcements.sent_to_telegram
           END,
           summary = CASE
             WHEN corporate_announcements.status IN ('pending', 'failed') OR corporate_announcements.summary LIKE 'AI classification failed%' THEN EXCLUDED.summary
             ELSE corporate_announcements.summary
           END,
           priority = CASE
             WHEN corporate_announcements.status IN ('pending', 'failed') OR corporate_announcements.summary LIKE 'AI classification failed%' THEN EXCLUDED.priority
             ELSE corporate_announcements.priority
           END,
           impact = CASE
             WHEN corporate_announcements.status IN ('pending', 'failed') OR corporate_announcements.summary LIKE 'AI classification failed%' THEN EXCLUDED.impact
             ELSE corporate_announcements.impact
           END,
           confidence = CASE
             WHEN corporate_announcements.status IN ('pending', 'failed') OR corporate_announcements.summary LIKE 'AI classification failed%' THEN EXCLUDED.confidence
             ELSE corporate_announcements.confidence
           END,
           key_data = CASE
             WHEN corporate_announcements.status IN ('pending', 'failed') OR corporate_announcements.summary LIKE 'AI classification failed%' THEN EXCLUDED.key_data
             ELSE corporate_announcements.key_data
           END,
           deep_dive_indicator = CASE
             WHEN corporate_announcements.status IN ('pending', 'failed') OR corporate_announcements.summary LIKE 'AI classification failed%' THEN EXCLUDED.deep_dive_indicator
             ELSE corporate_announcements.deep_dive_indicator
           END,
           raw_text = CASE
             WHEN corporate_announcements.status IN ('pending', 'failed') OR LENGTH(COALESCE(corporate_announcements.raw_text, '')) <= LENGTH(COALESCE(corporate_announcements.title, '')) THEN EXCLUDED.raw_text
             ELSE corporate_announcements.raw_text
           END,
           filing_category = EXCLUDED.filing_category,
           event_analysis = COALESCE(EXCLUDED.event_analysis, corporate_announcements.event_analysis),
           deep_dive_status = CASE
             WHEN corporate_announcements.deep_dive_status = 'completed' AND EXCLUDED.deep_dive_status IN ('pending_stage2', 'pending_audio') THEN EXCLUDED.deep_dive_status
             WHEN corporate_announcements.deep_dive_status IN ('not_required', 'failed') THEN EXCLUDED.deep_dive_status
             ELSE corporate_announcements.deep_dive_status
           END,
           processed_at = CASE
             WHEN corporate_announcements.status IN ('pending', 'failed') THEN NOW()
             ELSE corporate_announcements.processed_at
           END
    `,
    [stock_id, ticker, source_id, title_hash, title, raw_text, priority, impact, confidence, summary, status, sent_to_telegram, is_earnings_release, attachment_url, filing_date, filing_category, event_analysis ? JSON.stringify(event_analysis) : null, deep_dive_status, key_data, deep_dive_indicator]
  ).catch(err => {
    // Silently handle title_hash unique constraint violations (cross-exchange dedup race).
    // These are not real errors — the announcement was already processed from the other exchange.
    if (err.code === '23505') {
      console.log(`[DB] Duplicate title_hash skipped for ${ticker}: ${title.substring(0, 60)}`);
      return;
    }
    throw err;
  });
}


/**
 * Deterministically extracts upcoming financial results board meeting dates from filing text.
 * Covers standard Indian exchange phrasing (e.g. "scheduled to be held on Wednesday, October 28, 2026 ... to consider ... Financial Results")
 * 
 * @param {string} text 
 * @returns {string|null} YYYY-MM-DD or null
 */
export function extractResultDateFromText(text) {
  if (!text) return null;
  const lower = text.toLowerCase();
  
  // Must be about financial results & board meeting
  const hasResults = lower.includes("financial results") || lower.includes("financial statement") || lower.includes("quarterly results") || lower.includes("unaudited financial") || lower.includes("audited financial");
  const hasBoardMeet = lower.includes("board of directors") || lower.includes("board meeting") || lower.includes("meeting of the board") || lower.includes("inter-alia, to consider") || lower.includes("inter alia to consider");
  
  if (!hasResults || !hasBoardMeet) return null;

  const months = {
    jan: "01", january: "01",
    feb: "02", february: "02",
    mar: "03", march: "03",
    apr: "04", april: "04",
    may: "05",
    jun: "06", june: "06",
    jul: "07", july: "07",
    aug: "08", august: "08",
    sep: "09", sept: "09", september: "09",
    oct: "10", october: "10",
    nov: "11", november: "11",
    dec: "12", december: "12"
  };

  // Pattern 1: "held on [Day,] October 28, 2026" or "scheduled on October 28, 2026"
  const m1 = text.match(/(?:held\s+on|scheduled\s+(?:to\s+be\s+held\s+)?on|meeting\s+on)\s+(?:(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)[,\s]+)?([A-Za-z]+)\s+(\d{1,2})(?:st|nd|rd|th)?[,\s]+(\d{4})/i);
  if (m1) {
    const month = months[m1[1].toLowerCase()];
    const day = m1[2].padStart(2, "0");
    const year = m1[3];
    if (month && year >= "2024" && year <= "2035") {
      return `${year}-${month}-${day}`;
    }
  }

  // Pattern 2: "held on [Day,] 28th October, 2026" or "28 October 2026"
  const m2 = text.match(/(?:held\s+on|scheduled\s+(?:to\s+be\s+held\s+)?on|meeting\s+on)\s+(?:(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)[,\s]+)?(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]+)[,\s]+(\d{4})/i);
  if (m2) {
    const day = m2[1].padStart(2, "0");
    const month = months[m2[2].toLowerCase()];
    const year = m2[3];
    if (month && year >= "2024" && year <= "2035") {
      return `${year}-${month}-${day}`;
    }
  }

  // Pattern 3: "held on 28/10/2026" or "28-10-2026"
  const m3 = text.match(/(?:held\s+on|scheduled\s+(?:to\s+be\s+held\s+)?on|meeting\s+on)\s+(?:(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)[,\s]+)?(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})/i);
  if (m3) {
    const day = m3[1].padStart(2, "0");
    const month = m3[2].padStart(2, "0");
    const year = m3[3];
    if (year >= "2024" && year <= "2035" && parseInt(month) >= 1 && parseInt(month) <= 12) {
      return `${year}-${month}-${day}`;
    }
  }

  return null;
}

/**
 * Validates date format YYYY-MM-DD.
 */
export function isValidDate(dateStr) {
  if (!dateStr) return false;
  return /^\d{4}-\d{2}-\d{2}$/.test(dateStr);
}

/**
 * A "results date" must be a plausible board-meeting date for the filing it came from. Models often return the
 * reporting-period end ("2026-09-30") instead; fiscal quarter-ends and dates far before the filing are rejected.
 * @returns {string|null} YYYY-MM-DD or null
 */
export function sanitizeResultDate(resultDate, filingTimestamp = null) {
  if (!isValidDate(resultDate)) return null;
  const [y, m, d] = resultDate.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (isNaN(dt.getTime()) || dt.getUTCMonth() !== m - 1) return null;
  const mmdd = resultDate.slice(5);
  if (["03-31", "06-30", "09-30", "12-31"].includes(mmdd)) return null;
  const filedAt = filingTimestamp ? new Date(filingTimestamp) : null;
  if (filedAt && !isNaN(filedAt.getTime())) {
    const daysBeforeFiling = (filedAt.getTime() - dt.getTime()) / 86400000;
    if (daysBeforeFiling > 21) return null;
  }
  return resultDate;
}

/**
 * Updates the result date for a specific stock with validation guards.
 */
export async function updateStockResultDate(stockId, resultDate, confidence) {
  if (!isValidDate(resultDate) || confidence !== "HIGH") {
    console.warn(`[DATE] Skipped update for stock ${stockId}: Invalid date or low confidence.`);
    return;
  }

  const existingRes = await pool.query(
    "SELECT next_results_date FROM stocks WHERE id = $1",
    [stockId]
  );
  const existing = existingRes.rows[0]?.next_results_date;
  
  // Format existing date to YYYY-MM-DD for comparison if it's a Date object
  const existingStr = existing ? new Date(existing).toISOString().split('T')[0] : null;

  if (resultDate !== existingStr) {
    await pool.query(
      "UPDATE stocks SET next_results_date = $1 WHERE id = $2",
      [resultDate, stockId]
    );
    console.log(`[DATE] Updated result date for ${stockId}: ${existingStr || 'none'} -> ${resultDate}`);
  }
}

/**
 * Returns the current hour in Asia/Kolkata timezone (0 to 23).
 * Uses hourCycle: 'h23' to ensure midnight (00:00) is strictly 0 and never 24.
 */
export function getIstHour(date = new Date()) {
  const hourStr = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Kolkata",
    hour: "numeric",
    hourCycle: "h23"
  }).format(date);
  return parseInt(hourStr, 10);
}

/**
 * Checks if the end-of-day quiet day summary is needed.
 * Triggered ONLY:
/**
 * Checks if the end-of-day quiet day summary is needed.
 * Permanently disabled per user mandate: only weekly heartbeat is dispatched if 0 alerts fired in week.
 */
export async function isNightlyQuietSummaryNeeded() {
  return false;
}

/**
 * Sends the single nightly quiet day summary to Telegram and marks it as sent.
 */
export async function sendNightlyQuietSummary(stocksCount) {
  return;
}

/**
 * Checks if the weekly heartbeat notification is needed.
 * Triggered ONLY:
 * 1. Once per week on Sunday between 10:00 and 12:00 IST (or after >= 7 days)
 * 2. If ZERO alerts were sent to Telegram in the entire past 7 days
 * 3. Has NOT already been sent this calendar week
 */
export async function isWeeklyHeartbeatNeeded() {
  const now = new Date();
  const istHour = getIstHour(now);
  if (istHour < 10 || istHour > 12) return false;

  const dayStr = new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Kolkata", weekday: "short" }).format(now);
  if (dayStr !== "Sun") return false;

  const todayIst = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(now);
  const res = await pool.query("SELECT value FROM system_settings WHERE key = 'last_weekly_heartbeat_at'");
  const lastSent = res.rows[0]?.value ? (typeof res.rows[0].value === 'string' ? res.rows[0].value.replace(/"/g, '') : res.rows[0].value) : null;
  if (lastSent === todayIst) return false;

  // Check if ANY alert was sent to Telegram across all stocks in the rolling 7-day period
  const alertRes = await pool.query(
    `SELECT COUNT(*) FROM corporate_announcements 
     WHERE sent_to_telegram = true 
       AND processed_at >= NOW() - INTERVAL '7 days'`
  );
  const count = parseInt(alertRes.rows[0]?.count || 0, 10);
  return count === 0;
}

/**
 * Sends the weekly heartbeat summary to Telegram and marks it as sent.
 */
export async function sendWeeklyHeartbeat(stocksCount = 20) {
  const now = new Date();
  const todayIst = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(now);
  const dateFormatted = now.toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata", weekday: 'short', day: '2-digit', month: 'short', year: 'numeric' });
  const timestamp = now.toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata", hour: '2-digit', minute: '2-digit', hour12: true });

  let message = `🟢 *SYSTEM HEARTBEAT: 24/7 SCANNER ACTIVE*\n`;
  message    += `──────────────────────────────\n`;
  message    += `📡 *Status:* Weekly Silent Check-in\n`;
  message    += `📅 *Period:* Past 7 Days (Clean Run)\n`;
  message    += `🏢 *Coverage:* ${stocksCount} stocks monitored (BSE & NSE)\n`;
  message    += `🎯 *Summary:* 0 material / price-sensitive events triggered this week\n`;
  message    += `🛡️ *System Health:* Active 24/7 daemon operating normally\n`;
  message    += `──────────────────────────────\n`;
  message    += `🕐 ${timestamp} IST (${dateFormatted})`;

  await sendTelegramMessage(message);

  await pool.query(
    `INSERT INTO system_settings (key, value, updated_at) 
     VALUES ('last_weekly_heartbeat_at', $1, NOW()) 
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
    [JSON.stringify(todayIst)]
  );
  console.log("[HEARTBEAT] Sent weekly silent check-in heartbeat to Telegram.");
}

/**
 * Backward-compatible alias: delegates to isWeeklyHeartbeatNeeded.
 */
export async function isHeartbeatNeeded() {
  return isWeeklyHeartbeatNeeded();
}

/**
 * Marks daily/weekly heartbeat as sent in system_settings.
 */
export async function markHeartbeatSent() {
  const now = new Date();
  const todayIst = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(now);
  await pool.query(
    `INSERT INTO system_settings (key, value, updated_at) 
     VALUES ('last_weekly_heartbeat_at', $1, NOW()) 
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
    [JSON.stringify(todayIst)]
  );
}

const SCAN_LEASE_KEY = "scan_lease";
const SCAN_LEASE_TTL_SEC = 120;
const SCAN_LEASE_RENEW_MS = 30000;

/**
 * Cross-process scan lease. Oracle PM2 (every 5 min) and the GitHub Actions failover (every 30 min) share one
 * database; without a lease both can analyse and alert the same filing. The lease is renewed by a heartbeat and
 * expires on its own if the process is killed (PM2 cron restart, runner timeout). Fails OPEN on any error so a
 * lease problem can never stop alerts.
 * @returns {Promise<object|null>} lease handle, or null when another scan currently holds it
 */
export async function acquireScanLease() {
  const holder = `${process.env.GITHUB_ACTIONS === "true" ? "gha" : "daemon"}-${process.pid}-${Date.now()}`;
  try {
    const res = await pool.query(
      `INSERT INTO system_settings (key, value, updated_at)
       VALUES ($1, $2::jsonb, NOW())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()
       WHERE system_settings.updated_at < NOW() - make_interval(secs => $3)
       RETURNING key`,
      [SCAN_LEASE_KEY, JSON.stringify({ holder }), SCAN_LEASE_TTL_SEC]
    );
    if (res.rows.length === 0) return null;

    const timer = setInterval(() => {
      pool.query(
        `UPDATE system_settings SET updated_at = NOW() WHERE key = $1 AND value::text LIKE $2`,
        [SCAN_LEASE_KEY, `%${holder}%`]
      ).catch(() => {});
    }, SCAN_LEASE_RENEW_MS);
    if (typeof timer.unref === "function") timer.unref();
    return { holder, timer };
  } catch (err) {
    console.warn(`[LEASE] Could not evaluate scan lease (${err.message}). Proceeding without it.`);
    return { holder, timer: null, failOpen: true };
  }
}

export async function releaseScanLease(lease) {
  if (!lease) return;
  if (lease.timer) clearInterval(lease.timer);
  if (lease.failOpen) return;
  try {
    await pool.query(
      `UPDATE system_settings SET updated_at = NOW() - interval '1 hour' WHERE key = $1 AND value::text LIKE $2`,
      [SCAN_LEASE_KEY, `%${lease.holder}%`]
    );
  } catch (err) {
    console.warn(`[LEASE] Could not release scan lease: ${err.message}`);
  }
}

const FAILURE_THRESHOLD = 3;
const COOLDOWN_HOURS = 6;

/**
 * Records a successful scan execution in system_settings.
 * Resets consecutive failure counter and sends a one-time recovery note if an alert was active.
 */
export async function recordScannerSuccess() {
  try {
    const now = new Date();
    const res = await pool.query(
      "SELECT key, value FROM system_settings WHERE key IN ('scanner_consecutive_failures', 'scanner_failure_alert_active')"
    );
    const settings = {};
    for (const r of res.rows) {
      settings[r.key] = typeof r.value === 'string' ? JSON.parse(r.value) : r.value;
    }

    const previousFailures = parseInt(settings.scanner_consecutive_failures || 0, 10);
    const alertWasActive = Boolean(settings.scanner_failure_alert_active);

    // If an alert was active and system recovered, send exactly one recovery notification
    if (alertWasActive && previousFailures >= FAILURE_THRESHOLD) {
      const timeIst = now.toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata", hour: '2-digit', minute: '2-digit', hour12: true });
      const recoveryMsg = `🟢 *SCANNER RECOVERED*\n` +
        `──────────────────────────────\n` +
        `✅ Corporate filing scanner resumed normal operation.\n` +
        `🕐 *Time:* ${timeIst} IST\n` +
        `📡 All feeds operating cleanly.\n` +
        `──────────────────────────────`;
      await sendTelegramMessage(recoveryMsg);
      console.log("[HEALTH] Sent recovery notification to Telegram.");
    }

    // Reset failure counter and update last_successful_scan_at
    await pool.query(
      `INSERT INTO system_settings (key, value, updated_at) 
       VALUES 
         ('last_successful_scan_at', $1, NOW()),
         ('scanner_consecutive_failures', '0', NOW()),
         ('scanner_failure_alert_active', 'false', NOW())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
      [JSON.stringify(now.toISOString())]
    );
  } catch (err) {
    console.warn("[HEALTH WARN] Failed to record scanner success:", err.message);
  }
}

/**
 * Records a scanner run failure in system_settings.
 * Dispatches a Telegram alert ONCE when consecutive failures >= FAILURE_THRESHOLD,
 * muted for COOLDOWN_HOURS to prevent spam.
 */
export async function recordScannerFailure(error, options = {}) {
  try {
    const now = new Date();
    const envLabel = options.environment || (process.env.GITHUB_ACTIONS === 'true' ? 'GitHub Actions Runner' : 'Server PM2 Daemon');

    const res = await pool.query(
      "SELECT key, value FROM system_settings WHERE key IN ('scanner_consecutive_failures', 'last_scanner_failure_alert_at')"
    );
    const settings = {};
    for (const r of res.rows) {
      settings[r.key] = typeof r.value === 'string' ? JSON.parse(r.value) : r.value;
    }

    const currentFailures = (parseInt(settings.scanner_consecutive_failures || 0, 10)) + 1;
    const lastAlertAt = settings.last_scanner_failure_alert_at ? new Date(settings.last_scanner_failure_alert_at) : null;
    
    const hoursSinceLastAlert = lastAlertAt ? (now.getTime() - lastAlertAt.getTime()) / (1000 * 60 * 60) : 999;
    const canAlert = hoursSinceLastAlert >= COOLDOWN_HOURS;

    // Persist failure count
    await pool.query(
      `INSERT INTO system_settings (key, value, updated_at) 
       VALUES ('scanner_consecutive_failures', $1, NOW())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
      [JSON.stringify(currentFailures)]
    );

    console.warn(`[HEALTH] Scanner failure recorded. Consecutive failure count: ${currentFailures}`);

    // If threshold met and outside cooldown, dispatch single Telegram alert
    if (currentFailures >= FAILURE_THRESHOLD && canAlert) {
      const timeIst = now.toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata", hour: '2-digit', minute: '2-digit', hour12: true });
      const errMsg = (error?.message || String(error)).substring(0, 300);
      
      const alertMsg = `🚨 *SCANNER ALERT: REPEATED FAILURES*\n` +
        `──────────────────────────────\n` +
        `⚠️ *Consecutive Failures:* ${currentFailures}\n` +
        `📡 *Environment:* ${envLabel}\n` +
        `🕐 *Time:* ${timeIst} IST\n` +
        `❌ *Error:* \`${errMsg}\`\n` +
        `──────────────────────────────\n` +
        `🔒 *Anti-Spam:* Alert muted for the next ${COOLDOWN_HOURS} hours unless resolved.\n` +
        `_ThesisIQ Diagnostics Guard_`;

      await sendTelegramMessage(alertMsg);
      console.log("[HEALTH] Dispatched single circuit-breaker failure alert to Telegram.");

      await pool.query(
        `INSERT INTO system_settings (key, value, updated_at) 
         VALUES 
           ('last_scanner_failure_alert_at', $1, NOW()),
           ('scanner_failure_alert_active', 'true', NOW())
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
        [JSON.stringify(now.toISOString())]
      );
    }
  } catch (err) {
    console.error("[HEALTH ERROR] Failed to record scanner failure:", err.message);
  }
}


/** Gemini likes markdown; the deterministic statement parser reads plain statement text. */
export function stripOcrMarkdown(text) {
  return String(text || "")
    .replace(/^\s*\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)*\|?\s*$/gm, "")   // table separator rows
    .replace(/\*\*|__/g, "")                                              // bold
    .replace(/^#{1,6}\s*/gm, "")                                           // headings
    .replace(/[^\S\r\n]*\|[^\S\r\n]*/g, " ");                                          // column separators -> plain spacing (the statement parser tokenises on whitespace)
}

const TABLE_FIDELITY_RULES = "Output plain text only: no markdown, no bold, no headings, no separator rows. Keep every row label and keep the column order and column headings exactly as printed (Quarter Ended, Preceding Quarter, Corresponding Quarter, Half Year Ended, Year Ended). Write each table row on one line with its numbers separated by ' | ', and state the exact unit printed in each table heading (crores, lakhs, millions or another printed unit); never convert units or relabel millions as crores. Preserve exact numbers and parentheses for negatives; never estimate or fill in a figure you cannot read.";
// Re-reading only the statements keeps the call to ~20 s (a full 15-page transcription takes ~90 s, longer than the pipeline may block before an alert).
const STATEMENTS_OCR_PROMPT = `Transcribe ONLY the financial results statements in this filing: the Standalone statement and the Consolidated statement of profit and loss (revenue, expenses, profit before tax, tax, profit for the period, other comprehensive income, profit attributable to owners, earnings per share) and the segment results table if present. Skip auditor reports, notes, balance sheets and cash-flow statements. ${TABLE_FIDELITY_RULES}`;
const FULL_OCR_PROMPT = `Transcribe the text of this corporate filing verbatim. Reproduce every financial results table row by row. ${TABLE_FIDELITY_RULES}`;
const pageBatchPrompt = pageNumbers => `${FULL_OCR_PROMPT} Read each supplied image separately, in order. Begin each image's transcription with its exact marker: ${pageNumbers.map(n => `[PAGE ${n}]`).join(', ')}. Include every marker exactly once, even if that image has no readable text; then write [NO READABLE TEXT] for that image. Do not merge images or omit a marker.`;

export function isOcrUnitConsistent(nativeText, ocrText) {
  const printed = detectDocumentUnit(nativeText);
  const transcribed = detectDocumentUnit(ocrText);
  return !printed || !transcribed || printed === transcribed;
}

/** pdf.js can return hundreds of characters of page counters from an otherwise image-only filing. */
export function hasSubstantivePdfText(text) {
  const content = String(text || "")
    .replace(/^\s*--\s*\d+\s+of\s+\d+\s*--\s*$/gm, " ")
    .replace(/\s+/g, " ")
    .trim();
  return (content.match(/[A-Za-z]/g) || []).length >= 35 && (content.match(/[A-Za-z]{2,}/g) || []).length >= 5;
}

const canFallBackFromGemini = error => ['OCR_RATE_LIMITED', 'OCR_BUSY', 'OCR_UNAVAILABLE'].includes(error.code);

/**
 * Multimodal Gemini Vision OCR fallback for scanned zero-text PDFs.
 * @param {{statementsOnly?: boolean}} [opts] statementsOnly: transcribe just the results statements (fast re-read)
 */
export async function ocrPdfWithGemini(uint8Buffer, apiKey, { statementsOnly = false, accept = null, totalMs = 80000, perModelMs = 35000, minMs = 5000, images = null, pageNumbers = null, quotaGate = geminiOcrQuotaGate, cache = ocrTextCache, imageFallback = null } = {}) {
  // `images`: PNG renders of just the pages worth reading (the statement pages of a long filing), sent instead of the whole PDF.
  const haveImages = Array.isArray(images) && images.length > 0;
  if (!apiKey || (!haveImages && (!uint8Buffer || uint8Buffer.length === 0))) return null;
  // Guard: max 20MB inline base64
  if (!haveImages && uint8Buffer.length > 20 * 1024 * 1024) {
    console.warn("[PDF OCR WARN] PDF exceeds 20MB inline limit for Gemini OCR.");
    return null;
  }

  const prompt = statementsOnly ? STATEMENTS_OCR_PROMPT : Array.isArray(pageNumbers) ? pageBatchPrompt(pageNumbers) : FULL_OCR_PROMPT;
  const cacheKey = cache ? ocrCacheKey({ bytes: uint8Buffer, images: haveImages ? images : null, prompt }) : null;
  const cached = cache ? await cache.get(cacheKey) : null;
  if (cached && (!accept || accept(cached))) {
    console.log(`[GEMINI OCR] Reused ${cached.length} characters from the content-verified transcription cache.`);
    return cached;
  }
  const configuredPrimary = GEMINI_API_KEY || process.env.GEMINI_API_KEY;
  const fallbacks = quotaGate === geminiOcrQuotaGate && apiKey === configuredPrimary ? geminiOcrFallbacks(apiKey) : [];
  const canUseImageFallback = haveImages && images.length <= 3 && typeof accept === 'function' && typeof imageFallback === 'function';
  const deadline = Date.now() + totalMs;
  const reserveMs = canUseImageFallback ? Math.min(18000, Math.floor(totalMs / 3)) : 0;
  let geminiError;
  let text = await runGeminiOcrWithFallback({ primaryKey: apiKey, fallbacks, primaryGate: quotaGate, totalMs: totalMs - reserveMs, minMs }, async (activeKey, ocrDeadline) => {
  const docParts = haveImages
    ? images.map((img) => ({ inline_data: { mime_type: "image/png", data: Buffer.from(img).toString("base64") } }))
    : [{ inline_data: { mime_type: "application/pdf", data: Buffer.from(uint8Buffer).toString("base64") } }];
  const sizeKb = haveImages ? Math.round(images.reduce((n, i) => n + i.length, 0) / 1024) : Math.round(uint8Buffer.length / 1024);
  // Models come from the discovered registry (fast lite models first, then newer flash models), never a hard-coded list: on
  // 2026-10-31 a measured list was already out of date (newer models appeared, 2.5 was retired). Measured on the 10.8 MB
  // scanned GRAVITA PDF: lite models 11-25 s, flash models 37-50 s, all reading the statements correctly.
  const models = getGeminiModelNames();

  // The pipeline is restarted every 5 minutes, so OCR gets one bounded budget across all model attempts. Each model
  // is also capped to its own slice: a model that answers "503 high demand" only after ~60 s used to consume the whole
  // budget and leave the fallback 5-24 s, so scanned results PDFs could not be read at all.

  for (const model of models) {
    const msLeft = ocrDeadline - Date.now();
    if (msLeft < minMs) break;
    const sliceMs = Math.min(msLeft, perModelMs);
    console.log(`[GEMINI OCR] ${statementsOnly ? "Statements" : "Full-document"} transcription with ${model} (${haveImages ? `${images.length} page image(s), ` : ""}${sizeKb} KB, ${Math.round(sliceMs / 1000)}s slice, ${Math.round(msLeft / 1000)}s total left)...`);
    try {
      const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
        method: "POST",
        signal: AbortSignal.timeout(sliceMs),
        headers: { "Content-Type": "application/json", "x-goog-api-key": activeKey },
        body: JSON.stringify({
          contents: [{
            parts: [
              ...docParts,
              {
                text: prompt
              }
            ]
          }],
          generationConfig: {
            temperature: 0.1,
            maxOutputTokens: statementsOnly ? 12288 : 16384
          }
        })
      });

      if (!res.ok) {
        const errText = await res.text();
        console.warn(`[GEMINI OCR] Model ${model} returned ${res.status}: ${errText.substring(0, 100)}`);
        if (res.status === 429) throw ocrDeferred("OCR_RATE_LIMITED", ocrRetryAfterMs(res.headers, errText), "Gemini OCR rate limited (429)");
        continue;
      }

      const data = await res.json();
      const candidate = data.candidates?.[0];
      // Join every part: a long transcription can arrive split across several parts.
      const extractedText = (candidate?.content?.parts || []).map(p => p.text || "").join("");
      if (candidate?.finishReason && candidate.finishReason !== "STOP") {
        console.warn(`[GEMINI OCR] Model ${model} returned an incomplete transcription (finish=${candidate.finishReason}); trying next model.`);
        continue;
      }
      // a caller with its own acceptance check judges a short reply too (a page the model reports blank: "[PAGE 2] [NO READABLE TEXT]")
      const judgedByCaller = typeof accept === "function" && Boolean(extractedText?.trim());
      if ((!extractedText || extractedText.length <= 50) && !judgedByCaller) {
        console.warn(`[GEMINI OCR] Model ${model} returned no usable text (finish=${candidate?.finishReason || "none"}, blocked=${data.promptFeedback?.blockReason || "no"}).`);
      }
      if (extractedText && (extractedText.length > 50 || judgedByCaller)) {
        const cleaned = stripOcrMarkdown(extractedText)
          .replace(/[^\S\r\n]+/g, ' ')
          .replace(/\r\n/g, '\n')
          .replace(/\n{3,}/g, '\n\n')
          .trim();
        // The caller decides what a usable transcription is (e.g. "parses into financial statements"); a fragment
        // from one model must not stop the next model from trying.
        if (typeof accept === "function" && !accept(cleaned)) {
          console.warn(`[GEMINI OCR] Model ${model} returned ${cleaned.length} chars that failed the caller's acceptance check; trying next model.`);
          continue;
        }
        return cleaned;
      }
    } catch (err) {
      if (err.ocrDeferred) throw err;
      console.warn(`[GEMINI OCR] Attempt with ${model} failed: ${err.message}`);
    }
  }
  return null;
  }).catch(error => {
    if (!canUseImageFallback || !canFallBackFromGemini(error)) throw error;
    geminiError = error;
    return null;
  });
  const remaining = deadline - Date.now();
  if (!text && canUseImageFallback && remaining >= minMs) {
    try {
      const imagePrompt = statementsOnly
        ? `Transcribe only the financial statement rows actually visible in these page images. Start with the printed company, statement heading, unit and date column headings. Write one table row per line with all printed column values. If a statement, heading, unit or column is absent, omit it. Never add an unseen standalone or consolidated statement. ${TABLE_FIDELITY_RULES}`
        : prompt;
      const transcribed = await imageFallback(images, imagePrompt, Math.min(18000, remaining));
      const cleaned = typeof transcribed === 'string' ? stripOcrMarkdown(transcribed).trim() : '';
      if (hasSubstantivePdfText(cleaned) && (!statementsOnly || detectDocumentUnit(cleaned)) && accept(cleaned)) {
        console.log(`[PDF OCR] Groq transcribed ${images.length} page(s) and passed the caller's validation.`);
        text = cleaned;
      } else if (cleaned) {
        console.warn('[PDF OCR] Groq transcription failed source or caller validation.');
      }
    } catch (error) {
      console.warn(`[PDF OCR] Groq fallback failed: ${error.message}`);
    }
  }
  if (!text && geminiError) throw geminiError;
  if (text && cache) await cache.set(cacheKey, text);
  return text;
}

const DOWNLOAD_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

/** A one-page exchange letter may link the actual written call; the letter itself is not a transcript. */
export function isSubstantiveConcallTranscript(text) {
  const body = String(text || '');
  if (body.length < 2500) return false;
  if ((body.match(/^[A-Z][A-Za-z .()&'-]{2,90}:\s+\S/gm) || []).length >= 3) return true;
  // AGM transcripts may put the speaker role on a separate line and render moderator turns without colons.
  return /\bannual general meeting held on\b/i.test(body.slice(0,1200)) &&
    (body.match(/^Moderator[ \t]+(?:thank you|good (?:morning|afternoon|evening)|i (?:now )?request|yes|please)\b/gim) || []).length >= 3 &&
    /^(?:Chairman|Managing Director|Company Secretary)[ \t]*\r?\n[ \t]*\S/gim.test(body) &&
    /\b(?:questions from|speaker shareholders?|registered speakers?)\b/i.test(body);
}

/**
 * Reconnects URLs wrapped across line breaks in PDF text and repairs OCR single-slash schemes (`https:/host/...`).
 * Preserves sentence boundaries (e.g. POLICYBZR Zoom link + "Once registered...") cleanly.
 */
export function unwrapPdfUrls(text = "") {
  const isLinkRest = (rest, after) => /^[a-zA-Z0-9_\-\.\/?&=%#]+$/.test(rest) && (/[.\/?&=%#]/.test(rest) || /^[ \t]*(?:\r?\n|$)/.test(after));
  let out = String(text || "").replace(/\b(https?):\/(?=[a-z0-9-]+\.[a-z]{2,}\/)/gi, "$1://");
  for (let pass = 0; pass < 3; pass++) {
    const next = out
      .replace(/(https?:\/\/[^\s"'<>]+)-\r?\n([a-zA-Z0-9_\-\.\/?&=%#]+)(?=([\s\S]{0,3}))/gi, (match, p1, p2, after) => (isLinkRest(p2, after) ? `${p1}-${p2}` : match))
      .replace(/(https?:\/\/[^\s"'<>]+(?<!-))\r?\n([a-zA-Z0-9_\-\.\/?&=%#]+)(?=([\s\S]{0,3}))/gi, (match, p1, p2, after) => {
        if (/\.(?:html?|pdf|php|aspx?)$/i.test(p1)) return match;
        if (isLinkRest(p2, after) && !/^(To|From|Dear|Date|Subject|The|Ref|Yours|For|National|BSE|NSE|You|Please|Kindly|With)\b/i.test(p2)) {
          return `${p1}${p2}`;
        }
        return match;
      });
    if (next === out) break;
    out = next;
  }
  return out;
}

/** Detect short scanned cover letters whose target link was mangled across spaces/newlines or omitted by a bad text layer. */
export function needsCoverLinkOcr(text, { pageCount = 1 } = {}) {
  const raw = String(text || "");
  if (pageCount > 3 || !raw.trim() || raw.length >= 4000 || isSubstantiveConcallTranscript(raw)) return false;
  const mentionsTarget = /transcript|(?:investor|earnings|results|corporate)\s+presentation|(?:audio|video)\s+recor(?:d)?ing|(?:video|audio)\s+link|webcast/i.test(raw);
  if (!mentionsTarget) return false;
  const unwrapped = unwrapPdfUrls(raw);
  // A scanned URL broken across lines/spaces leaves a scheme prefix followed (in the same block) by space/newline tokens ending in .pdf/.mp4/.mp3
  const hasBrokenUrlFragment = /https?:\/+(?![^\s]*\.(?:pdf|mp3|mp4|m4a|wav|aac|ogg|html?)\b)[^\r\n]{1,120}(?:[ \t]*\r?\n[ \t]*[a-z0-9_.-]{1,30}|[ \t]+[a-z0-9_.-]{1,30}){1,8}\.(?:pdf|mp4|mp3|m4a|wav|aac|ogg)\b/i.test(raw);
  if (hasBrokenUrlFragment) return true;
  if (!/https?:\/+/i.test(raw)) return false;
  // A transcript/deck cover that prints a URL yet could not extract any PDF link (and not only a bare exchange link) also needs OCR.
  if (/transcript/i.test(raw) && !transcriptPdfLinkFromCover(unwrapped) && /transcript[^\n]{0,80}https?:\/\//i.test(unwrapped)) return true;
  if (/(?:investor|earnings|results|corporate)\s+presentation/i.test(raw) && !presentationPdfLinkFromCover(unwrapped) && /presentation[^\n]{0,80}https?:\/\//i.test(unwrapped)) return true;
  return false;
}

export function transcriptPdfLinkFromCover(text) {
  const raw = String(text || '');
  if (raw.length > 4000 || isSubstantiveConcallTranscript(raw) || !/transcript/i.test(raw) ||
      (!/\blink\b|website|\bavailable\b|\buploaded\b/i.test(raw) && !/transcript\s*:?\s*https?:\/\//i.test(raw))) return null;
  const body = unwrapPdfUrls(raw);
  for (const match of body.matchAll(/https?:\/\/[^\s<>"']+?\.pdf(?:\?[^\s<>"']*)?/gi)) {
    try {
      const url = new URL(match[0]);
      const host = url.hostname.toLowerCase();
      const prefix = body.slice(Math.max(0, match.index - 160), match.index);
      const labelled = /\btranscript(?:\s+pdf)?(?:\s+link)?\s*:?\s*$/i.test(prefix) ||
        /\b(?:link\s+(?:of|to|for)(?:\s+accessing)?\s+(?:the\s+)?transcript|transcript\s+is\s+available)\b[^\r\n.!?]{0,85}:?\s*$/i.test(prefix);
      const future = /\btranscript\b[^.!?\r\n]{0,90}\b(?:will|shall|would|to)\s+be\s+(?:available|uploaded|posted|published|shared|made available)\b/i.test(body);
      const namedTranscript = /transcript/i.test(url.pathname) && !future;
      if ((labelled || namedTranscript) && url.protocol === 'https:' && !url.username && !url.password && !url.port &&
          !/^(?:localhost|\d+\.\d+\.\d+\.\d+|\[.*\])$/.test(host) && !host.endsWith('.local')) return url.href;
    } catch { /* Ignore a malformed printed URL. */ }
  }
  return null;
}

/** A filing may be only a letter pointing at the actual presentation PDF. */
export function presentationPdfLinkFromCover(text) {
  const raw = String(text || '');
  if (raw.length > 4000 || !/(?:investor|earnings|results|corporate)\s+presentation/i.test(raw) ||
      (!/\blink\b|\bwebsite\b|\bavailable\b|\buploaded\b/i.test(raw) && !/presentation\s*:?\s*https?:\/\//i.test(raw))) return null;
  const body = unwrapPdfUrls(raw);
  for (const match of body.matchAll(/https?:\/\/[^\s<>"']+?\.pdf(?:\?[^\s<>"']*)?/gi)) {
    try {
      const url = new URL(match[0]);
      const host = url.hostname.toLowerCase();
      if (url.protocol === 'https:' && !/^(?:localhost|\d+\.\d+\.\d+\.\d+)$/.test(host) &&
          !host.endsWith('.local') && !/annual[-_ ]?report|transcript|notice|invitation/i.test(url.pathname)) return url.href;
    } catch { /* Ignore a malformed printed URL. */ }
  }
  return null;
}

/**
 * Downloads a binary document. BSE's file server emits headers that undici (Node's fetch) rejects as malformed
 * ("Unexpected whitespace after header value"), which silently turned every BSE PDF into "no text". On such a
 * parser failure we retry through node:https with the lenient HTTP parser.
 */
/** BSE moves older attachments from AttachLive to AttachHis; the live path then answers 404 (SHAKTIPUMP, 15 Nov 2026 filing, by 5 Dec). */
const bseArchivedCopy = url => (/^https?:\/\/(?:www\.)?bseindia\.com\/xml-data\/corpfiling\/AttachLive\//i.test(url) ? url.replace(/\/AttachLive\//i, "/AttachHis/") : null);

async function downloadBinary(url, signal) {
  try {
    let response = await fetch(url, { headers: { "User-Agent": DOWNLOAD_UA }, signal });
    const archived = response.status === 404 ? bseArchivedCopy(url) : null;
    if (archived) response = await fetch(archived, { headers: { "User-Agent": DOWNLOAD_UA }, signal });
    if (!response.ok) {
      throw new Error(`Failed to download PDF: ${response.status}`);
    }
    return Buffer.from(await response.arrayBuffer());
  } catch (err) {
    const parserError = /HPE_|HTTPParserError|does not match the HTTP|Unexpected whitespace|fetch failed/i.test(`${err?.message} ${err?.cause?.message || ""} ${err?.cause?.code || ""}`);
    if (!parserError || err?.name === "AbortError") throw err;
    console.warn(`[PDF] fetch() rejected the response (${err.cause?.message || err.message}). Retrying via lenient HTTPS parser...`);
    return httpsDownload(url, signal);
  }
}

function httpsDownload(url, signal, redirectsLeft = 3) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { "User-Agent": DOWNLOAD_UA }, insecureHTTPParser: true }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirectsLeft > 0) {
        res.resume();
        resolve(httpsDownload(new URL(res.headers.location, url).href, signal, redirectsLeft - 1));
        return;
      }
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error(`Failed to download PDF: ${res.statusCode}`));
        return;
      }
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve(Buffer.concat(chunks)));
      res.on("error", reject);
    });
    req.on("error", reject);
    if (signal) {
      if (signal.aborted) { req.destroy(new Error("aborted")); }
      signal.addEventListener("abort", () => req.destroy(Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true });
    }
  });
}

/**
 * Downloads a PDF from a URL and extracts its text content.
 * Limited to first ~10,000 characters to prevent AI context overflow.
 * 
 * @param {string} url 
 * @returns {Promise<string>}
 */
export async function extractTextFromPdfUrl(url, options = {}) {
  const result = await extractPdfTextDetailed(url, options);
  return result.reason?.startsWith('OCR_') ? '' : result.text;
}

// Resolve the assets from the same PDF.js installation used by pdf-parse.
const pdfAdapterPath = createRequire(import.meta.url).resolve("pdf-parse");
const pdfJsDir = dirname(createRequire(pdfAdapterPath).resolve("pdfjs-dist/package.json"));
const pdfJsAssetUrl = name => pathToFileURL(join(pdfJsDir, name) + sep).href;
const pdfRenderOptions = {
  wasmUrl: pdfJsAssetUrl("wasm"),
  standardFontDataUrl: pdfJsAssetUrl("standard_fonts"),
};

export async function withPdfParser(bytes, read) {
  const parser = new PDFParse({ data: bytes, ...pdfRenderOptions });
  try { return await read(parser); }
  finally {
    if (typeof parser.destroy === 'function') {
      try { await parser.destroy(); }
      catch (err) { console.warn(`[PDF CLEANUP] Could not release parser resources: ${err.message}`); }
    }
  }
}

/**
 * Same as extractTextFromPdfUrl but says WHY nothing came back, so callers can tell a CDN/download problem
 * (worth retrying for hours) from a scanned PDF (needs OCR), and can force the vision-OCR re-read of a PDF whose
 * embedded text layer is garbled.
 *
 * @param {string} url
 * @param {{forceOcr?: boolean, acceptOcr?: (text: string) => boolean}} [opts] forceOcr: read the results statements
 *   with Gemini vision even when a text layer exists; acceptOcr: a transcription is only taken when this returns true
 * @returns {Promise<{text: string, reason: null|"FETCH_FAILED"|"NO_TEXT"|"OCR_UNAVAILABLE", detail: string, ocrUsed: boolean}>}
 */
export async function extractPdfTextDetailed(url, { forceOcr = false, ocrMode = "auto", acceptOcr = null, allowOcr = true, maxTextChars = null } = {}) {
  let downloadUrl = url;
  if (downloadUrl.includes("drive.google.com/file/d/")) {
    const match = downloadUrl.match(/\/file\/d\/([^\/]+)/);
    if (match && match[1]) {
      downloadUrl = `https://drive.google.com/uc?export=download&id=${match[1]}`;
    }
  }

  const MAX_ATTEMPTS = 2;
  let lastErr = null;
  let failureStage = "fetch";

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    failureStage = "fetch";
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 60000); // 60s timeout for PDF download (presentations can be 10MB+)

    try {
      if (attempt > 1) {
        console.log(`[PDF RETRY] Retrying download (attempt ${attempt}/${MAX_ATTEMPTS}): ${downloadUrl}`);
      } else {
        console.log(`[PDF] Downloading... ${downloadUrl}`);
      }
      
      const bytes = await downloadBinary(downloadUrl, controller.signal);
      clearTimeout(timeoutId);

      console.log(`[PDF] Parsing...`);
      failureStage = "parse";
      const uint8 = new Uint8Array(bytes);

      // Suppress noisy pdf.js standardFontDataUrl / TT bytecode / getHexString warnings from stdout
      const origWarn = console.warn;
      console.warn = (...args) => {
        const msg = args.join(" ");
        if (
          msg.includes("standardFontDataUrl") ||
          msg.includes("TT: undefined function") ||
          msg.includes("getHexString") ||
          msg.includes("Indexing all PDF objects")
        ) return;
        origWarn(...args);
      };

      let cleanText = "";
      let pageList = [];
      let textTruncated = false;
      try {
        const { data, info } = await withPdfParser(uint8, async parser => {
          const parsed = await parser.getText();
          const pageInfo = Array.isArray(parsed?.pages) && parsed.pages.length > 0 && parsed.pages.length <= 5 &&
              typeof parser.getInfo === 'function'
            ? await parser.getInfo({ parsePageInfo: true }).catch(() => null)
            : null;
          return { data: parsed, info: pageInfo };
        });
        if (data && data.text) {
          pageList = Array.isArray(data.pages) ? data.pages : [];
          let normalised = data.text
            .replace(/[^\S\r\n]+/g, ' ')
            .replace(/\r\n/g, '\n')
            .replace(/\n{3,}/g, '\n\n')
            .trim();
          const hyperlinkUrls = [...new Set((info?.pages || []).flatMap(p => (p?.links || []).map(l => String(l?.url || '').trim())))]
            .filter(href => /^https?:\/\//i.test(href) && !/(?:nseindia\.com|bseindia\.com|w3\.org|adobe\.com)/i.test(href) && !normalised.includes(href));
          if (hyperlinkUrls.length && normalised.length <= 6000) {
            normalised = `${normalised}\n\n[embedded links]\n${hyperlinkUrls.join('\n')}`.trim();
          }
          // A long combined filing (letter + press release + deck + statements) is capped, but the statement pages are kept:
          // POLICYBZR's statements start at character 91,000 of a 143-page file, past the old 60,000-character cut.
          // A call transcript is NOT a combined filing: its Q&A is the second half, and a 60,000-character cut lost it (POLICYBZR's
          // call was cut mid-sentence with its later analysts and closing remarks missing). Everything downstream is bounded
          // (the verdict by capContext, the highlights by splitTranscript), so a transcript keeps up to 160,000 characters.
          const textCap = maxTextChars === 160000 || /transcript/i.test(String(url)) ? 160000 : 60000;
          textTruncated = normalised.length > textCap;
          cleanText = normalised.length > textCap && pageList.length && textCap === 60000 ? capDocumentText(pageList, textCap) : normalised.substring(0, textCap);
          if (!hasSubstantivePdfText(cleanText)) cleanText = "";
        }
      } catch (parseErr) {
        console.warn(`[PDF PARSE WARN] Native pdf-parse failed (${parseErr.message}). Falling back to Vision OCR.`);
      } finally {
        console.warn = origWarn;
      }

      // OCR Fallback: If native parse threw or extracted < 100 characters (scanned image or compressed xref), fallback to Gemini Vision
      const activeGeminiKey = allowOcr ? GEMINI_API_KEY || process.env.GEMINI_API_KEY : '';
      let ocrUsed = false;
      let ocrAttempted = false;
      // A readable exchange cover does not establish that the attached slides have a text layer.
      // Require OCR whenever a meaningful fraction of a multi-page PDF is unreadable.
      const unreadablePages = pageList.filter(p => !hasSubstantivePdfText(p.text)).length;
      const mixedUnreadable = pageList.length > 1 && unreadablePages > 0 &&
        unreadablePages / pageList.length >= 0.25 && Boolean(cleanText);

      // A long scanned deck cannot fit a single model response or worker deadline. OCR a bounded
      // page batch per cycle; completed batches survive restarts in the content-addressed cache.
      const scannedPageNumbers = pageList.filter(p => !hasSubstantivePdfText(p.text)).map(p => p.num);
      if (activeGeminiKey && scannedPageNumbers.length > 8 && (forceOcr || !cleanText || mixedUnreadable)) {
        if (!ocrTextCache) {
          return { text: '', reason: 'OCR_UNAVAILABLE', detail: 'Resumable OCR cache is disabled for a long scanned document', retryAfterMs: 300000, ocrUsed: false, ocrAttempted: false };
        }
        const transcribed = [];
        let freshBatches = 0;
        for (let i = 0; i < scannedPageNumbers.length; i += 4) {
          const pageNumbers = scannedPageNumbers.slice(i, i + 4);
          const images = await withPdfParser(new Uint8Array(bytes), async parser => {
            const shots = await parser.getScreenshot({ partial: pageNumbers, scale: 1.4, imageBuffer: true });
            const byNumber = new Map((shots?.pages || []).map((p, index) => [p.pageNumber || p.num || pageNumbers[index], Buffer.from(p.data)]));
            return pageNumbers.map(n => byNumber.get(n)).filter(Boolean);
          });
          if (images.length !== pageNumbers.length) {
            return { text: '', reason: 'OCR_UNAVAILABLE', detail: `Could not render scanned pages ${pageNumbers.join(', ')}`, retryAfterMs: 300000, ocrUsed: false, ocrAttempted: true };
          }
          const prompt = pageBatchPrompt(pageNumbers);
          const acceptsPages = (numbers, text) => {
            if (!hasSubstantivePdfText(text) || /\[NO READABLE TEXT\]/i.test(text)) return false;
            const markers = [...text.matchAll(/\[PAGE\s+(\d+)\]/gi)].map(match => Number(match[1]));
            return markers.length === numbers.length && numbers.every(n => markers.filter(m => m === n).length === 1);
          };
          const acceptsBatch = text => acceptsPages(pageNumbers, text);
          // A batch that reports a page blank is retried page by page, upright (a sideways slide can look blank). A page the model
          // still reports blank when read alone and upright is a blank page (a cover or signature page); it adds no text, and a
          // filing whose every scanned page is blank stays unreadable below.
          const isBlankPage = (n, text) => {
            const markers = [...String(text || '').matchAll(/\[PAGE\s+(\d+)\]/gi)].map(match => Number(match[1]));
            return markers.length === 1 && markers[0] === n && /\[NO READABLE TEXT\]/i.test(text) &&
              !String(text).replace(/\[PAGE\s+\d+\]|\[NO READABLE TEXT\]/gi, '').trim();
          };
          const acceptsSingle = (n, text) => acceptsPages([n], text) || isBlankPage(n, text);
          const cached = await ocrTextCache.get(ocrCacheKey({ bytes: null, images, prompt }));
          const validCached = cached && acceptsBatch(cached) ? cached : null;
          if (!validCached && freshBatches >= 1) {
            return { text: '', reason: 'OCR_PARTIAL', detail: `${i} of ${scannedPageNumbers.length} scanned pages cached; next batch queued`, retryAfterMs: 60000, ocrUsed: false, ocrAttempted: true };
          }
          try {
            let batchText = validCached;
            if (!batchText) {
              const rotated = await rotateOcrImages(images);
              const savedSingles = await Promise.all(pageNumbers.map((n, index) =>
                ocrTextCache.get(ocrCacheKey({ bytes: null, images: [rotated[index]], prompt: pageBatchPrompt([n]) }))));
              const validSingles = savedSingles.map((text, index) => text && acceptsSingle(pageNumbers[index], text) ? text : null);
              if (!cached && !validSingles.some(Boolean)) {
                batchText = await ocrPdfWithGemini(null, activeGeminiKey, {
                  images, pageNumbers, accept: acceptsBatch, totalMs: 60000, perModelMs: 30000
                });
                if (batchText) freshBatches++;
              }
              if (!batchText) {
                const pieces = [];
                for (let j = 0; j < pageNumbers.length; j++) {
                  const n = pageNumbers[j];
                  let pageText = validSingles[j];
                  if (!pageText && freshBatches >= 1) {
                    return { text: '', reason: 'OCR_PARTIAL', detail: `Scanned page ${n} queued for the next OCR cycle`, retryAfterMs: 60000, ocrUsed: false, ocrAttempted: true };
                  }
                  if (!pageText) {
                    pageText = await ocrPdfWithGemini(null, activeGeminiKey, {
                      images: [rotated[j]], pageNumbers: [n], accept: text => acceptsSingle(n, text), totalMs: 80000, perModelMs: 35000
                    });
                    if (!pageText) {
                      return { text: '', reason: 'OCR_UNAVAILABLE', detail: `No substantive OCR for scanned page ${n}`, retryAfterMs: 300000, ocrUsed: false, ocrAttempted: true };
                    }
                    freshBatches++;
                  }
                  if (!isBlankPage(n, pageText)) pieces.push(pageText);
                }
                batchText = pieces.join('\n\n');
              }
            }
            if (batchText) transcribed.push(`[scanned pages ${pageNumbers.join(', ')}]\n${batchText}`);
          } catch (ocrErr) {
            if (ocrErr.ocrDeferred) return { text: '', reason: ocrErr.code, detail: ocrErr.message, retryAfterMs: ocrErr.retryAfterMs, ocrUsed: false, ocrAttempted: true };
            throw ocrErr;
          }
        }
        if (!hasSubstantivePdfText(`${cleanText}\n${transcribed.join('\n')}`.replace(/\[(?:scanned pages [\d, ]+|PAGE\s+\d+)\]/gi, ' '))) {
          return { text: '', reason: 'OCR_UNAVAILABLE', detail: 'Every scanned page is blank', retryAfterMs: 300000, ocrUsed: false, ocrAttempted: true };
        }
        const joined = `${cleanText}\n\n${transcribed.join('\n\n')}`.trim();
        return { text: joined, reason: null, detail: '', ocrUsed: true, ocrAttempted: true, textTruncated };
      }

      const isCoverOcr = ocrMode === "cover" || (!forceOcr && needsCoverLinkOcr(cleanText, { pageCount: pageList.length || 1 }));
      const runStatementTargetedOcr = forceOcr || !isCoverOcr;

      // Statement pages whose text layer is garbled (a scan with broken labels): re-read ONLY those few pages by vision, not the
      // whole filing (143 pages of POLICYBZR never fitted the OCR budget). Any failure here keeps the text as it is.
      let targetedOcrAttempted = false;
      if (runStatementTargetedOcr && activeGeminiKey && pageList.length) {
        let stmtPages = findStatementPages(pageList, 3);
        // An image-only results packet can have blank text on every statement page. Find ruled tables in a bounded
        // low-resolution scan before spending the OCR budget on the entire PDF.
        if (!stmtPages.length && forceOcr) {
          const blankPages = pageList.filter((p) => String(p.text || '').trim().length < 80).slice(0, 24).map((p) => p.num);
          if (blankPages.length >= 2) {
            const thumbnails = await withPdfParser(new Uint8Array(bytes), parser =>
              parser.getScreenshot({ partial: blankPages, scale: 0.7, imageBuffer: true }));
            stmtPages = await rankScannedTablePages((thumbnails?.pages || []).map(p =>
              ({num: p.pageNumber || p.num, image: Buffer.from(p.data)})), 2);
            if (stmtPages.length) console.log(`[PDF OCR] Selected scanned table page(s) ${stmtPages.join(', ')} for targeted OCR.`);
          }
        }
        const garbledPages = stmtPages.filter((n) => looksGarbled(pageList.find((p) => p.num === n)?.text || ""));
        const consolidatedGarbled = garbledPages.filter((n) => /consol[ilf][dt]a[tl]ed/.test((pageList.find((p) => p.num === n)?.text || "").slice(0, 1200).toLowerCase().replace(/[^a-z]/g, "")));
        const targetPages = forceOcr ? stmtPages : (consolidatedGarbled.length ? consolidatedGarbled : garbledPages);
        if (targetPages.length) {
          try {
            console.log(`[PDF OCR] Statement page(s) ${targetPages.join(", ")} have a garbled text layer; reading just those pages by vision.`);
            const images = await withPdfParser(new Uint8Array(bytes), async parser => {
              const shots = await parser.getScreenshot({ partial: targetPages.slice(0, 3), scale: 1.8, imageBuffer: true });
              const pagesByNumber = new Map((shots?.pages || []).map((p, i) => [p.pageNumber || p.num || targetPages[i], Buffer.from(p.data)]));
              return targetPages.map(n => pagesByNumber.get(n)).filter(b => b?.length > 0);
            });
            targetedOcrAttempted = images.length > 0;
            ocrAttempted = targetedOcrAttempted;
            const declaredUnit = detectDocumentUnit(cleanText);
            const statementText = pageList.filter(p => targetPages.includes(p.num)).map(p => p.text).join('\n');
            const acceptsStatement = (t) => isOcrUnitConsistent(statementText, t) &&
              (acceptOcr ? acceptOcr(t) : Boolean(extractDeterministicFinancials(t, { declaredUnit })?.revenue));
            const pageOcr = images.length ? await ocrPdfWithGemini(null, activeGeminiKey, { statementsOnly: true, images, accept: acceptsStatement }) : null;
            if (pageOcr && pageOcr.length > 50) {
              ocrUsed = true;
              const keep = cleanText.includes("[statement pages]") ? cleanText.slice(0, cleanText.indexOf("[statement pages]")) : cleanText.slice(0, 40000);
              // Clean statements must precede the garbled layer so the parser does not select broken rows first.
              const combined = `${pageOcr}\n\n[embedded text layer]\n${keep.trim()}`;
              textTruncated ||= !forceOcr && combined.length > 60000;
              cleanText = forceOcr ? pageOcr : combined.substring(0, 60000);
              console.log(`[PDF OCR SUCCESS] Read ${images.length} statement page(s) by vision (${pageOcr.length} characters).`);
            }
          } catch (pageErr) {
            if (pageErr.ocrDeferred) return { text: cleanText, reason: pageErr.code, detail: pageErr.message, retryAfterMs: pageErr.retryAfterMs, ocrUsed: false };
            console.warn(`[PDF OCR WARN] Page-targeted statement OCR failed (${pageErr.message}); keeping the text layer.`);
          }
        }
      }

      if (allowOcr && (forceOcr || isCoverOcr) && !activeGeminiKey) {
        console.warn(`[PDF OCR] Vision OCR requested but GEMINI_API_KEY is not configured; keeping the embedded text layer.`);
      }
      if (!targetedOcrAttempted && (forceOcr || isCoverOcr || cleanText.length < 100 || mixedUnreadable) && activeGeminiKey) {
        try {
          console.log(`[PDF OCR] ${forceOcr || isCoverOcr ? (isCoverOcr ? "Cover-link OCR re-read of" : "Forced re-read of") : "Native parse yielded"} ${cleanText.length} chars. Invoking Gemini Multimodal Document OCR...`);
          // `bytes` (the download buffer), NOT `uint8`: pdf.js takes ownership of the array it parses and leaves it empty.
          ocrAttempted = true;
          const statementsOnly = Boolean(forceOcr && !isCoverOcr);
          const ocrText = await ocrPdfWithGemini(bytes, activeGeminiKey, {
            statementsOnly,
            accept: (t) => (statementsOnly ? isOcrUnitConsistent(cleanText, t) : hasSubstantivePdfText(t)) && (!acceptOcr || acceptOcr(t))
          });
          if (ocrText && hasSubstantivePdfText(ocrText)) {
            ocrUsed = true;
            const normalizedOcr = ocrText
              .replace(/[^\S\r\n]+/g, ' ')
              .replace(/\r\n/g, '\n')
              .replace(/\n{3,}/g, '\n\n')
              .trim();
            const ocrCap = maxTextChars === 160000 ? 160000 : 60000;
            textTruncated ||= normalizedOcr.length > ocrCap;
            cleanText = normalizedOcr.substring(0, ocrCap);
            console.log(`[PDF OCR SUCCESS] Extracted ${cleanText.length} characters via Gemini Vision OCR.`);
          }
        } catch (ocrErr) {
          if (ocrErr.ocrDeferred) return { text: cleanText, reason: ocrErr.code, detail: ocrErr.message, retryAfterMs: ocrErr.retryAfterMs, ocrUsed: false };
          console.warn(`[PDF OCR WARN] Gemini vision fallback encountered an issue: ${ocrErr.message}`);
        }
      }

      if (mixedUnreadable && !ocrUsed) {
        return { text: '', reason: 'OCR_UNAVAILABLE', detail: `${unreadablePages} of ${pageList.length} pages have no substantive text layer`, retryAfterMs: 300000, ocrUsed: false, ocrAttempted };
      }
      if (hasSubstantivePdfText(cleanText)) {
        console.log(`[PDF] Extracted ${cleanText.length} characters.`);
        return { text: cleanText, reason: null, detail: "", ocrUsed, ocrAttempted, textTruncated };
      }
      if (ocrAttempted) {
        // The models were tried under one bounded budget. Re-downloading the same image-only PDF immediately only collides
        // with the shared OCR lease and hides the actual unreadable-source condition behind OCR_BUSY.
        return { text: "", reason: "OCR_UNAVAILABLE", detail: "Vision OCR returned no substantive text within its budget", retryAfterMs: 300000, ocrUsed: false, ocrAttempted: true };
      }
      if (!allowOcr) {
        return { text: '', reason: 'NO_TEXT', detail: 'Native PDF text is unavailable; worker OCR required', ocrUsed: false, ocrAttempted: false };
      }
      throw new Error(activeGeminiKey
        ? "Unable to extract readable text from PDF via native parser or OCR"
        : "Unable to extract readable text from PDF (no text layer, and GEMINI_API_KEY is not configured for OCR)");
    } catch (err) {
      clearTimeout(timeoutId);
      lastErr = err;
      if (attempt < MAX_ATTEMPTS) {
        console.warn(`[PDF RETRY] Download/parse failed (${err.message}). Waiting 2s before retry...`);
        await new Promise(r => setTimeout(r, 2000));
      }
    }
  }

  if (lastErr?.name === "AbortError") {
    console.warn(`[PDF TIMEOUT] Failed to download PDF within 30s: ${url}`);
  } else {
    console.error(`[PDF ERROR] Failed to extract text from ${url}:`, lastErr?.message || "Unknown error");
  }
  const timedOut = lastErr?.name === "AbortError";
  return {
    text: "",
    reason: failureStage === "fetch" ? "FETCH_FAILED" : "NO_TEXT",
    detail: timedOut ? "download timed out" : String(lastErr?.message || "unknown error").slice(0, 200),
    ocrUsed: false
  };
}

/**
 * High-level orchestration to sync announcements for a ticker from both NSE and BSE.
 */
export async function syncAnnouncementsForTicker(stockId, ticker, lookbackDays = 30, { historical = false } = {}) {
  console.log(`[SYNC] Fetching announcements for ${ticker} (lookback: ${lookbackDays} days)...`);
  
  const results = { nse: 0, bse: 0, saved: 0, skipped: 0 };

  // 1. Fetch NSE
  try {
    const today = new Date(Date.now() + 330 * 60_000);
    const until = today.toISOString().slice(0, 10);
    today.setUTCDate(today.getUTCDate() - lookbackDays);
    const nseAnnouncements = historical ? await fetchNseHistoricalAnnouncements(ticker, { since: today.toISOString().slice(0, 10), until })
      : await fetchNseAnnouncements(ticker, lookbackDays);
    results.nse = nseAnnouncements.length;
    for (const ann of nseAnnouncements) {
      const title = ann.NEWSSUB || "";
      const sourceId = String(ann.NEWS_ID || "");
      const timestamp = ann.DT_TM;
      const titleHash = generateAnnouncementHash(ticker, title, timestamp, sourceId);

      if (await isAnnouncementProcessed(ticker, sourceId, titleHash, ann.ALT_IDS)) {
        results.skipped++;
        continue;
      }

      if (!shouldProcessAnnouncement(title)) {
        results.skipped++;
        continue;
      }

      // Basic saving logic
      await saveAnnouncement({
        stock_id: stockId,
        ticker: ticker,
        source_id: sourceId,
        title_hash: titleHash,
        title: title,
        raw_text: ann.attachment_text || "",
        priority: "MEDIUM",
        impact: "NEUTRAL",
        confidence: "LOW",
        summary: "NSE Filing",
        status: "processed",
        sent_to_telegram: true,
        is_earnings_release: title.toLowerCase().includes("results"),
        attachment_url: ann.attachment,
        filing_date: timestamp
      });
      results.saved++;
    }
  } catch (err) {
    if (historical) throw err;
    console.error(`[NSE SYNC ERROR] ${ticker}:`, err.message);
  }

  // 2. Fetch BSE (BSE API doesn't support lookback easily, we just process what it gives)
  // But we skip if ticker doesn't have a scrip code
  const stockRes = await pool.query("SELECT bse_scrip_code FROM stocks WHERE id = $1", [stockId]);
  const scripCode = stockRes.rows[0]?.bse_scrip_code;
  
  if (scripCode) {
    try {
      // the dated, paginated BSE query honours the same look-back as NSE (a 2-year onboarding sync used to get only 7 days)
      const bseAnnouncements = await fetchBseAnnouncements(scripCode, lookbackDays);
      results.bse = bseAnnouncements.length;
      for (const ann of bseAnnouncements) {
        const title = ann.NEWSSUB || "";
        const sourceId = String(ann.NEWS_ID || "");
        const timestamp = ann.DT_TM;
        const titleHash = generateAnnouncementHash(ticker, title, timestamp, sourceId);

        if (await isAnnouncementProcessed(ticker, sourceId, titleHash)) {
          results.skipped++;
          continue;
        }

        if (!shouldProcessAnnouncement(title)) {
          results.skipped++;
          continue;
        }

        await saveAnnouncement({
          stock_id: stockId,
          ticker: ticker,
          source_id: sourceId,
          title_hash: titleHash,
          title: title,
          raw_text: "", // BSE doesn't give text easily
          priority: "MEDIUM",
          impact: "NEUTRAL",
          confidence: "LOW",
          summary: "BSE Filing",
          status: "processed",
          sent_to_telegram: true,
          is_earnings_release: title.toLowerCase().includes("results"),
          attachment_url: ann.ATTACHMENTNAME 
            ? (ann.ATTACHMENTNAME.startsWith("http") ? ann.ATTACHMENTNAME : `https://www.bseindia.com/xml-data/corpfiling/AttachLive/${ann.ATTACHMENTNAME}`)
            : null,
          filing_date: timestamp
        });
        results.saved++;
      }
    } catch (err) {
      console.error(`[BSE SYNC ERROR] ${ticker}:`, err.message);
    }
  }

  return results;
}
