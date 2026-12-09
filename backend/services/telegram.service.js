import { TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID } from "../config/env.js";
import { pool } from "../db/pool.js";
import { deduplicateCommitments, deduplicateGuidanceBullets } from "./guidance-dedup.service.js";

/**
 * Telegram Bot Service
 * Sends formatted alerts to a configured Telegram chat.
 */

// ─── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Returns the current time formatted in IST (Indian Standard Time).
 * @returns {string} e.g. "11:42 AM IST"
 */
function getIstTimestamp() {
  return new Date().toLocaleTimeString("en-IN", {
    timeZone: "Asia/Kolkata",
    hour: "2-digit",
    minute: "2-digit",
    hour12: true,
  }).toUpperCase() + " IST";
}

/**
 * Builds a BSE filing document URL from a NEWS_ID and PDFFLAG.
 * PDFFLAG routing (reverse-engineered from BSE AngularJS controller):
 *   0 → AttachLive (current filings)
 *   1 → AttachHis  (historical filings)
 *   2 → CorpAttachment (corporate actions)
 *
 * @param {string|number} newsId
 * @param {number} pdfFlag - 0, 1, or 2
 * @returns {string|null}
 */
export function buildBseDocumentUrl(newsId, pdfFlag, attachmentName = null) {
  // BSE's NEWSID is NOT the document name: the PDF lives under ATTACHMENTNAME (verified against the live API).
  // AttachLive serves current AND historical files, so it is the safe default for PDFFLAG 0/1.
  const fileName = attachmentName ? String(attachmentName).trim() : (newsId ? `${newsId}.pdf` : null);
  if (!fileName) return null;
  const basePaths = {
    0: "AttachLive",
    1: "AttachLive",
    2: "CorpAttachment",
  };
  const base = basePaths[Number(pdfFlag)] ?? "AttachLive";
  return `https://www.bseindia.com/xml-data/corpfiling/${base}/${fileName}`;
}

// ─── Core send ────────────────────────────────────────────────────────────────

export function isTelegramConfigured() {
  return Boolean(TELEGRAM_BOT_TOKEN && TELEGRAM_CHAT_ID);
}

const TELEGRAM_MAX_CHARS = 3900;
const TELEGRAM_MIN_INTERVAL_MS = 1100; // Telegram allows ~1 msg/sec per chat; bursts get HTTP 429
const TELEGRAM_MAX_ATTEMPTS = 4;

let telegramQueue = Promise.resolve();
let lastTelegramSendAt = 0;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Splits long text into <=TELEGRAM_MAX_CHARS chunks on paragraph / line boundaries.
 */
export function splitTelegramText(text, limit = TELEGRAM_MAX_CHARS) {
  const chunks = [];
  let rest = String(text || "").trim();
  while (rest.length > limit) {
    let cut = rest.lastIndexOf("\n\n", limit - 100);
    if (cut < limit * 0.4) cut = rest.lastIndexOf("\n", limit - 100);
    if (cut < limit * 0.4) cut = limit - 100;
    chunks.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) chunks.push(rest);

  // A tail of a few lines (the signal footer, one last metric) arriving as its own message reads as noise. When the last piece is
  // small, re-cut the last two pieces together at the paragraph / line break nearest their middle so both are substantial.
  if (chunks.length >= 2 && chunks[chunks.length - 1].length < limit * 0.25) {
    const tail = chunks.pop();
    const head = chunks.pop();
    const joined = `${head}\n\n${tail}`;
    const mid = Math.floor(joined.length / 2);
    const breaks = [];
    for (const sep of ["\n\n", "\n"]) {
      let at = joined.indexOf(sep);
      while (at !== -1) { breaks.push({ at, sep }); at = joined.indexOf(sep, at + sep.length); }
      if (breaks.length) break; // prefer paragraph breaks; fall back to single line breaks only when there are none
    }
    const usable = breaks.filter(b => b.at <= limit && joined.length - b.at - b.sep.length <= limit);
    if (usable.length) {
      usable.sort((a, b) => Math.abs(a.at - mid) - Math.abs(b.at - mid));
      const best = usable[0];
      chunks.push(joined.slice(0, best.at).trim(), joined.slice(best.at + best.sep.length).trim());
    } else {
      chunks.push(head, tail);
    }
  }
  return chunks;
}

async function postTelegram(body) {
  const url = `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 20000);
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: controller.signal,
      body: JSON.stringify(body),
    });
    let data = null;
    try { data = await response.json(); } catch (_) { data = null; }
    return { ok: response.ok, status: response.status, data };
  } finally {
    clearTimeout(timeoutId);
  }
}

/**
 * Sends one (already short enough) message with pacing, 429 back-off and a Markdown -> plain-text fallback.
 */
async function sendOneTelegramMessage(text) {
  let lastError = null;
  for (let attempt = 1; attempt <= TELEGRAM_MAX_ATTEMPTS; attempt++) {
    const wait = lastTelegramSendAt + TELEGRAM_MIN_INTERVAL_MS - Date.now();
    if (wait > 0) await sleep(wait);

    try {
      let res = await postTelegram({
        chat_id: TELEGRAM_CHAT_ID,
        text,
        parse_mode: "Markdown",
        // Disable web page preview so PDF links don't expand into huge blocks
        disable_web_page_preview: true,
      });
      lastTelegramSendAt = Date.now();

      // Resilient fallback: unescaped entities in AI text must never drop an alert
      if (!res.ok && res.data?.description && /can't parse entities/i.test(res.data.description)) {
        console.warn("[TELEGRAM WARN] Markdown entity parse failed — retrying as plain text...");
        res = await postTelegram({
          chat_id: TELEGRAM_CHAT_ID,
          text: text.replace(/[*_`]/g, "").replace(/\[([^\]]+)\]\(([^)]+)\)/g, "$1: $2"),
          disable_web_page_preview: true,
        });
        lastTelegramSendAt = Date.now();
      }

      if (res.ok) return res.data;

      if (res.status === 429) {
        const retryAfterSec = Number(res.data?.parameters?.retry_after) || 5;
        console.warn(`[TELEGRAM] Rate limited (429). Waiting ${retryAfterSec}s before retry ${attempt}/${TELEGRAM_MAX_ATTEMPTS}...`);
        lastError = new Error(`Telegram API error: ${res.data?.description || "Too Many Requests"}`);
        await sleep((retryAfterSec + 1) * 1000);
        continue;
      }

      console.error("[TELEGRAM ERROR] API failed:", res.data);
      lastError = new Error(`Telegram API error (${res.status}): ${res.data?.description || "unknown"}`);
      if (res.status >= 500 && attempt < TELEGRAM_MAX_ATTEMPTS) {
        await sleep(1500 * attempt);
        continue;
      }
      throw lastError;
    } catch (err) {
      if (err.name === "AbortError") {
        lastError = new Error("Telegram API request timed out (20s)");
        if (attempt < TELEGRAM_MAX_ATTEMPTS) { await sleep(1500 * attempt); continue; }
        throw lastError;
      }
      if (err === lastError) throw err;
      lastError = err;
      if (/fetch failed|ECONNRESET|ETIMEDOUT|ENOTFOUND/i.test(err.message || "") && attempt < TELEGRAM_MAX_ATTEMPTS) {
        await sleep(1500 * attempt);
        continue;
      }
      throw err;
    }
  }
  throw lastError || new Error("Telegram send failed");
}

/**
 * Sends a message to the configured Telegram chat.
 * Messages are serialised through a queue (Telegram throttles bursts), long messages are split on
 * paragraph boundaries, and a failure is THROWN so callers never mistake "not delivered" for "sent".
 * @param {string} text - Markdown formatted text.
 */
export async function sendTelegramMessage(text) {
  if (!isTelegramConfigured()) {
    const msg = "Telegram bot token or chat ID not configured.";
    console.error(`[TELEGRAM ERROR] ${msg} Alert NOT delivered.`);
    throw new Error(msg);
  }

  const run = async () => {
    const chunks = splitTelegramText(text);
    let last = null;
    for (const chunk of chunks) {
      last = await sendOneTelegramMessage(chunk);
    }
    return last;
  };

  // Keep the queue alive even when a send fails; each caller still gets its own result/rejection.
  const result = telegramQueue.then(run, run);
  telegramQueue = result.catch(() => {});
  return result;
}

// ─── Announcement Alert ───────────────────────────────────────────────────────

/**
 * Formats and sends a detailed corporate announcement alert.
 * For HIGH priority: includes BSE document link, timestamp, and deep analysis.
 *
 * @param {object} params
 * @param {string}  params.ticker
 * @param {string}  params.title              - Raw announcement title (from BSE/NSE)
 * @param {string}  params.priority           - HIGH | MEDIUM | LOW
 * @param {string}  params.impact             - POSITIVE | NEGATIVE | NEUTRAL
 * @param {string}  params.summary            - AI-generated summary (multi-sentence)
 * @param {string}  params.confidence         - HIGH | LOW
 * @param {string}  [params.key_data]         - Specific numbers/figures extracted
 * @param {string}  [params.deep_dive_indicator] - Why investor should dig deeper
 * @param {string}  [params.result_date]      - YYYY-MM-DD of next results
 * @param {string}  [params.news_id]          - BSE NEWS_ID for document link
 * @param {number}  [params.pdf_flag]         - BSE PDFFLAG (0/1/2) for URL routing
 * @param {string}  [params.source]           - "BSE" | "NSE"
 */
function cleanReaderFriendlyText(text) {
  if (!text) return "";
  return text
    // Convert Indian crore expressions: "Rs. 94.81/- Crores only", "574 crore" -> "₹574 Cr"
    .replace(/(?:₹|Rs\.?|INR)?\s*([\d,]+(?:\.\d+)?)\s*(?:\/-)?\s*crores?(?:\s*only)?/gi, " ₹$1 Cr ")
    // Convert Lakhs to ₹ Cr if >= 100 Lakhs, else ₹X Lakhs
    .replace(/(?:₹|Rs\.?|INR)?\s*([\d,]+(?:\.\d+)?)\s*(?:\/-)?\s*lakhs?(?:\s*only)?/gi, (match, numStr) => {
      const val = parseFloat(numStr.replace(/,/g, ""));
      return val >= 100 ? ` ₹${(val / 100).toFixed(2)} Cr ` : ` ₹${val.toFixed(2)} Lakhs `;
    })
    // Convert 7 or 8-digit full rupees (e.g. ₹5,00,00,000 or Rs. 10,00,00,000/-) into ₹ Cr
    .replace(/(?:₹|Rs\.?|INR)\s*([\d,]+)(?:\/-)?\s*(?:only)?/gi, (match, numStr) => {
      const cleanNum = parseFloat(numStr.replace(/,/g, ""));
      if (cleanNum >= 10000000) {
        return ` ₹${(cleanNum / 10000000).toFixed(2)} Cr `;
      } else if (cleanNum >= 100000) {
        return ` ₹${(cleanNum / 100000).toFixed(2)} Lakhs `;
      }
      return match;
    })
    .replace(/([\d,]+)\s*\/-(\s*(?:only)?)?/gi, (match, numStr) => {
      const cleanNum = parseFloat(numStr.replace(/,/g, ""));
      if (cleanNum >= 10000000) {
        return ` ₹${(cleanNum / 10000000).toFixed(2)} Cr `;
      } else if (cleanNum >= 100000) {
        return ` ₹${(cleanNum / 100000).toFixed(2)} Lakhs `;
      }
      return match;
    })
    // Clean legalistic boilerplate
    .replace(/pursuant to regulation \d+[^,\.]*[,.]?/gi, "")
    .replace(/under regulation \d+ of (?:the )?sebi [^,\.]*[,.]?/gi, "")
    .replace(/in terms of regulation \d+[^,\.]*[,.]?/gi, "")
    .replace(/pursuant to a rights issue made by [^,\.]*under section \d+[^,\.]*[,.]?/gi, "")
    .replace(/read with sebi master circular[^,\.]*[,.]?/gi, "")
    .replace(/with effect from the appointed date of/gi, "effective")
    .replace(/further to our letter dated[^,\.]*[,.]?/gi, "")
    .replace(/intimation under regulation \d+[^,\.]*[-–]?/gi, "")
    .replace(/hereby informs that|we wish to inform that|this is to inform you that/gi, "announced that")
    .replace(/\s+([,.;:])/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

function formatToBullets(text) {
  if (!text) return "";
  const cleaned = cleanReaderFriendlyText(
    text
      .replace(/^•\s*/, "")
      .replace(/^(summary|executive summary|key takeaways?|highlights?):\s*/i, "")
      .trim()
  );

  // Protect abbreviations, titles, and decimal numbers before splitting
  const protectedText = cleaned
    .replace(/\b(Sr|Jr|Mr|Mrs|Ms|Dr|Prof|Ltd|Inc|Corp|Co|Pvt|Rs|vs|approx|viz|No|Dept|EVP|SVP|VP|CTO|CFO|CEO|MD|AGM|EGM)\./gi, "$1__DOT__")
    .replace(/(\d+)\.(\d+)/g, "$1__DECIMAL__$2");

  const sentences = protectedText
    .split(/(?<=[.!?])\s+(?=[A-Z0-9])/)
    .map(s => s
      .replace(/__DOT__/g, ".")
      .replace(/__DECIMAL__/g, ".")
      .trim()
    )
    .filter(Boolean);

  if (sentences.length > 1) {
    return sentences.map(s => `• ${s}`).join("\n");
  }
  return `• ${cleaned}`;
}

export function cleanCompanyName(name) {
  if (!name) return "";
  return name
    .replace(/\s+share\s+price\s*$/i, "")
    .replace(/\s+(?:ltd|limited)\b\.?/gi, " Ltd")
    .replace(/\s+ltd\s+ltd/gi, " Ltd")
    .trim();
}

function isNotDisclosed(val) {
  if (!val) return true;
  const s = String(val).trim().toLowerCase();
  return (
    s === "null" ||
    s === "undefined" ||
    s === "not disclosed" ||
    s === "not applicable" ||
    s === "n/a" ||
    s === "none" ||
    s === "nil" ||
    s.startsWith("not disclosed") ||
    s.startsWith("none disclosed")
  );
}

function isValidBullet(bullet) {
  if (!bullet) return false;
  const s = String(bullet).trim().toLowerCase();
  if (s.length < 5) return false;
  if (
    s.includes("not disclosed") ||
    s.includes("no export orders") ||
    s.includes("none disclosed") ||
    s.includes("voltage classes not disclosed")
  ) {
    return false;
  }
  return true;
}

/**
 * Shortens text to at most `max` characters WITHOUT cutting mid-word: prefers the end of a sentence, otherwise the
 * last whole word followed by an ellipsis.
 */
function truncateAtBoundary(text, max) {
  const s = String(text || "").trim();
  if (s.length <= max) return s;
  const window = s.slice(0, max);
  const sentenceEnd = Math.max(window.lastIndexOf(". "), window.lastIndexOf("! "), window.lastIndexOf("? "));
  if (sentenceEnd >= max * 0.5) return window.slice(0, sentenceEnd + 1);
  const lastSpace = window.lastIndexOf(" ");
  return `${(lastSpace > 0 ? window.slice(0, lastSpace) : window).replace(/[\s,;:(–-]+$/, "")}…`;
}

function cleanBullet(text) {
  if (!text) return "";
  return String(text).replace(/^•\s*/, "").trim();
}

/**
 * Formats a high-impact, professional institutional flash note alert for Telegram.
 */
export function formatAnnouncementMessage(params) {
  const {
    ticker, title, priority = "MEDIUM", impact = "NEUTRAL", summary, confidence,
    forward_catalysts, financial_metrics, corporate_actions,
    key_data, key_omissions_or_risks, deep_dive_indicator, promises_reconciliation, thesis_strengthened, result_date,
    is_earnings_release, concall_type, concall_date, concall_time, is_rescheduled, category, filing_category, exchangeTimestamp, docUrl, source = "NSE",
    is_agm, is_egm, is_postal_ballot, agm_status, agm_highlights, has_substantive_business_insights,
    companyName, thesis_drift_state, root_cause, recovery_state, final_action, action_signal_authorized = false,
    eventAnalysis = null, event_analysis = null,
    audio_analysis = null, concall_highlights = null
  } = params || {};

  const analysis = eventAnalysis || event_analysis;
  const priorityBadge = priority === "HIGH" ? "🔴 High Priority" : priority === "MEDIUM" ? "🟡 Medium Priority" : "⚪ Low Priority";
  
  // Format the exchange timestamp to IST
  const timestamp = exchangeTimestamp 
    ? new Date(exchangeTimestamp).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true })
    : getIstTimestamp();

  // Determine Event Label with strict EGM / Postal Ballot / Milestone separation
  let eventTypeLabel = "Corporate Filing";
  let isMilestoneEvent = false;

  const titleLower = (title || "").toLowerCase();
  const isCreditFiling = 
    filing_category === "CREDIT_EVENT" ||
    titleLower.includes("credit rating") ||
    titleLower.includes("rating update") ||
    titleLower.includes("update on credit rating") ||
    titleLower.includes("debt rating") ||
    titleLower.includes("rating revision");

  const isCommissioningFiling = 
    !isCreditFiling && (
      filing_category === "CAPEX_COMMISSIONING" ||
      titleLower.includes("commercial production") ||
      titleLower.includes("commercial operation") ||
      titleLower.includes("commissioning of plant") ||
      titleLower.includes("plant commissioning")
    );

  const hasSubstantiveInsights = Boolean(
    has_substantive_business_insights ||
    titleLower.includes("speech") ||
    titleLower.includes("address") ||
    titleLower.includes("presentation") ||
    titleLower.includes("investor presentation")
  );

  if (is_earnings_release) eventTypeLabel = "Financial Results & Performance";
  else if (is_agm && (titleLower.includes("presentation") || titleLower.includes("investor presentation"))) {
    eventTypeLabel = "AGM Investor Presentation & Strategy";
  }
  else if (is_agm && (titleLower.includes("speech") || titleLower.includes("address") || (agm_status === "completed" && hasSubstantiveInsights))) {
    eventTypeLabel = "AGM Chairman's Strategic Address";
  }
  else if (is_agm && agm_status === "completed") {
    eventTypeLabel = "AGM Voting Proceedings (Procedural)";
  }
  else if (is_agm) {
    eventTypeLabel = "Annual General Meeting (AGM) Notice";
  }
  else if (is_egm) eventTypeLabel = "Extraordinary General Meeting (EGM) Notice";
  else if (is_postal_ballot) eventTypeLabel = "Postal Ballot Notice";
  else if (isCommissioningFiling) {
    eventTypeLabel = "🏆 Key Thesis Milestone: Capacity Expansion & Commissioning";
    isMilestoneEvent = true;
  }
  else if (filing_category === "ORDER_WIN") eventTypeLabel = "Order Win & Contract Award";
  else if (filing_category === "CAPITAL_RAISE") eventTypeLabel = "Capital Raise & Strategic Infusion";
  else if (filing_category === "CAPITAL_RETURN") eventTypeLabel = "Capital Action (Bonus / Split / Dividend)";
  else if (filing_category === "RESTRUCTURING") eventTypeLabel = "Corporate Restructuring & Scheme of Merger";
  else if (filing_category === "REGULATORY_ACTION") eventTypeLabel = "Regulatory Action / Clearance";
  else if (filing_category === "GOVERNANCE_RISK") eventTypeLabel = "Management / Governance Update";
  else if (filing_category === "CREDIT_EVENT") eventTypeLabel = "Credit Rating Action";
  else if (filing_category === "ACQUISITION") eventTypeLabel = "🤝 M&A / Strategic Acquisition";
  else if (concall_type === "transcript") eventTypeLabel = "🎙️ Concall Transcript Audit";
  else if (concall_type === "audio") eventTypeLabel = "🎙️ Concall Audio Recording & Guidance Audit";

  const cleanedCompany = cleanCompanyName(companyName);
  const companyHeader = cleanedCompany ? `*${ticker.toUpperCase()}* | ${cleanedCompany}` : `*${ticker.toUpperCase()}*`;

  let message = `🏢 ${companyHeader}\n`;
  message    += `📢 *Event:* ${eventTypeLabel} • ${isMilestoneEvent ? "🟢 *High Catalyst*" : priorityBadge}\n`;
  message    += `──────────────────────────────\n\n`;

  // Milestone Highlight Banner
  if (isMilestoneEvent) {
    message += `⭐ *MILESTONE FULFILLMENT:* 🟢 *COMMISSIONED & OPERATIONAL*\n\n`;
  }

  // 1. Executive Summary / What Happened
  if (summary) {
    message += `💡 *Executive Summary:*\n${formatToBullets(summary)}\n\n`;
  }

  // 2. Specialized Key Details / Metrics (strictly deduplicated against summary)
  const summaryLower = (summary || "").toLowerCase();
  const audioData = audio_analysis || analysis?.audio_analysis;
  const concallData = concall_highlights || analysis?.concall_highlights;

  if (audioData || concall_type === "audio") {
    const data = audioData || {};
    // Forward Guidance & Commitments
    if (Array.isArray(data.commitments) && data.commitments.length > 0) {
      const dedupedComm = deduplicateCommitments(data.commitments, 4);
      const commItems = dedupedComm.map(c => {
        const target = c.target_value ? ` [Target: ${c.target_value}]` : "";
        const timeline = c.timeline ? ` [Timeline: ${c.timeline}]` : "";
        return `• *${c.metric || 'Guidance'}:* ${cleanReaderFriendlyText(cleanBullet(c.statement))}${target}${timeline}`;
      });
      message += `🎯 *Forward Guidance & Commitments:*\n\n${commItems.join("\n\n")}\n\n`;
    }

    // Capacity & Operational Run-Rate
    if (data.capacity_and_utilization) {
      message += `🏭 *Capacity & Operational Run-Rate:*\n• ${cleanReaderFriendlyText(cleanBullet(data.capacity_and_utilization))}\n\n`;
    }

    // Margin & Cost Dynamics
    if (data.margin_and_cost_dynamics) {
      message += `📈 *Margin & Cost Dynamics:*\n• ${cleanReaderFriendlyText(cleanBullet(data.margin_and_cost_dynamics))}\n\n`;
    }

    // Key Management Q&A Insights
    if (Array.isArray(data.qa_highlights) && data.qa_highlights.length > 0) {
      const qaItems = data.qa_highlights.slice(0, 3).map(qa => {
        const who = qa.analyst_or_shareholder ? ` (${qa.analyst_or_shareholder})` : "";
        const ans = truncateAtBoundary(cleanReaderFriendlyText(cleanBullet(qa.management_answer)), 1200);
        return `• *Q${who}:* ${cleanReaderFriendlyText(cleanBullet(qa.question))}\n  *A:* ${ans}`;
      });
      message += `💬 *Key Management Q&A Insights:*\n\n${qaItems.join("\n\n")}\n\n`;
    }

    // Strategic Catalysts
    const catalysts = Array.isArray(data.catalysts) && data.catalysts.length > 0 ? data.catalysts : (forward_catalysts || []);
    if (Array.isArray(catalysts) && catalysts.length > 0) {
      message += `🚀 *Strategic Catalysts:*\n\n${catalysts.map(c => `• ${cleanReaderFriendlyText(cleanBullet(c))}`).join("\n\n")}\n\n`;
    }
  } else if (concallData) {
    const ch = concallData;
    if ((ch.financial_performance || ch.performance_overview || []).length > 0) {
      message += `📊 *Financial Metrics & Order Book:*\n\n${(ch.financial_performance || ch.performance_overview).map(p => `• ${cleanReaderFriendlyText(cleanBullet(p))}`).join('\n\n')}\n\n`;
    }
    if ((ch.business_performance || ch.segment_highlights || []).length > 0) {
      message += `📦 *Business Execution & Contract Wins:*\n\n${(ch.business_performance || ch.segment_highlights).map(b => `• ${cleanReaderFriendlyText(cleanBullet(b))}`).join('\n\n')}\n\n`;
    }
    if ((ch.operational_highlights || []).length > 0) {
      message += `🏭 *Capex & Capacity Expansion:*\n\n${ch.operational_highlights.map(o => `• ${cleanReaderFriendlyText(cleanBullet(o))}`).join('\n\n')}\n\n`;
    }
    if ((ch.growth_initiatives || []).length > 0) {
      message += `🚀 *Growth Initiatives & Partnerships:*\n\n${ch.growth_initiatives.map(g => `• ${cleanReaderFriendlyText(cleanBullet(g))}`).join('\n\n')}\n\n`;
    }
    const rawGuidItems = (ch.quarterly_guidance?.length || ch.annual_guidance?.length || ch.multi_year_targets?.length)
      ? [...(ch.quarterly_guidance || []), ...(ch.annual_guidance || []), ...(ch.multi_year_targets || [])]
      : (ch.management_guidance || []);
    const guidItems = deduplicateGuidanceBullets(rawGuidItems, 4);
    if (guidItems.length > 0) {
      message += `📈 *Forward Guidance & Targets:*\n\n${guidItems.map(g => `• ${cleanReaderFriendlyText(cleanBullet(g))}`).join('\n\n')}\n\n`;
    }
    if ((ch.key_positives || []).length > 0) {
      message += `✅ *Key Positives:*\n\n${ch.key_positives.map(p => `• ${cleanReaderFriendlyText(cleanBullet(p))}`).join('\n\n')}\n\n`;
    }
    if ((ch.key_challenges || ch.key_risks || []).length > 0) {
      message += `⚠️ *Key Risks & Challenges:*\n\n${(ch.key_challenges || ch.key_risks).map(c => `• ${cleanReaderFriendlyText(cleanBullet(c))}`).join('\n\n')}\n\n`;
    }
    if (ch.management_tone) {
      message += `🗣️ *Management Tone:* ${ch.management_tone}\n\n`;
    }
  } else if (filing_category === "ORDER_WIN" && analysis?.extracted_data) {
    const ext = analysis.extracted_data;
    const orderDetails = [];
    if (ext.order_value_cr && !isNotDisclosed(ext.order_value_cr)) {
      orderDetails.push(`• Total Value: ₹${ext.order_value_cr} Cr`);
    }
    if (ext.revenue_visibility_impact && !isNotDisclosed(ext.revenue_visibility_impact)) {
      const cleanScale = cleanBullet(ext.revenue_visibility_impact)
        .replace(/^(order scale relative to annual run-rate|scale relative to run-rate|relative scale|order scale):\s*/i, "");
      orderDetails.push(`• Relative Scale: ${cleanReaderFriendlyText(cleanScale)}`);
    }
    if (ext.scope_and_voltage && !isNotDisclosed(ext.scope_and_voltage)) {
      orderDetails.push(`• Scope: ${cleanReaderFriendlyText(cleanBullet(ext.scope_and_voltage))}`);
    } else if (Array.isArray(ext.order_breakdown) && ext.order_breakdown.length > 0) {
      const validItems = ext.order_breakdown.filter(b => isValidBullet(b));
      if (validItems.length > 0) {
        orderDetails.push(`• Scope: ${validItems.map(b => cleanReaderFriendlyText(cleanBullet(b))).slice(0, 2).join(", ")}`);
      }
    }
    if (ext.client_name && !isNotDisclosed(ext.client_name)) {
      orderDetails.push(`• Client: ${cleanBullet(ext.client_name)}`);
    }
    if (ext.margin_and_thesis_impact && !isNotDisclosed(ext.margin_and_thesis_impact)) {
      orderDetails.push(`• Margin Driver: ${cleanReaderFriendlyText(cleanBullet(ext.margin_and_thesis_impact))}`);
    } else if (ext.thesis_relevance && !isNotDisclosed(ext.thesis_relevance)) {
      orderDetails.push(`• Margin Driver: ${cleanReaderFriendlyText(cleanBullet(ext.thesis_relevance))}`);
    }
    if (ext.execution_period_months && !isNotDisclosed(ext.execution_period_months)) {
      orderDetails.push(`• Execution Timeline: ${ext.execution_period_months} months`);
    }
    if (orderDetails.length > 0) {
      message += `📊 *Order Highlights:*\n${orderDetails.join("\n")}\n\n`;
    }
  } else if (filing_category === "CAPITAL_RAISE" && analysis?.extracted_data) {
    const ext = analysis.extracted_data;
    const capDetails = [];
    let targetStr = "";
    if (ext.target_entity) {
      if (typeof ext.target_entity === "object") {
        const entName = ext.target_entity.entity || ext.target_entity.name || "";
        const relName = ext.target_entity.relationship ? ` (${ext.target_entity.relationship})` : "";
        targetStr = `${entName}${relName}`.trim();
      } else {
        targetStr = cleanBullet(ext.target_entity);
      }
    }
    targetStr = targetStr.replace(/^(?:rights issue|investment|preferential allotment|qip)\s+(?:in|into)\s+/i, "");
    if (targetStr && !isNotDisclosed(targetStr)) {
      capDetails.push(`• Target Entity: ${cleanReaderFriendlyText(targetStr)}`);
    }
    if (ext.raise_type && !isNotDisclosed(ext.raise_type)) {
      capDetails.push(`• Instrument: ${cleanReaderFriendlyText(cleanBullet(ext.raise_type))}`);
    }
    if (ext.total_amount_cr && !isNotDisclosed(ext.total_amount_cr)) {
      let cumStr = "";
      if (ext.cumulative_infused_cr && !isNotDisclosed(ext.cumulative_infused_cr)) {
        const cVal = String(ext.cumulative_infused_cr).trim();
        cumStr = cVal.includes("Cr") ? ` (Cumulative: ${cVal})` : ` (Cumulative: ₹${cVal} Cr)`;
      }
      capDetails.push(`• Infusion Amount: ₹${ext.total_amount_cr} Cr${cumStr}`);
    } else if (ext.total_amount_raised_cr && !isNotDisclosed(ext.total_amount_raised_cr)) {
      capDetails.push(`• Total Amount Raised: ₹${ext.total_amount_raised_cr} Cr`);
    }
    if (ext.issue_price && !isNotDisclosed(ext.issue_price)) {
      const pVal = String(ext.issue_price).trim();
      const formattedPrice = /^\d+(\.\d+)?$/.test(pVal) ? `₹${pVal}/share at par` : pVal;
      capDetails.push(`• Issue Terms: ${cleanReaderFriendlyText(cleanBullet(formattedPrice))}`);
    }
    if (ext.shareholding_pct && !isNotDisclosed(ext.shareholding_pct)) {
      const sVal = String(ext.shareholding_pct).trim();
      const formattedPct = /^\d+(\.\d+)?$/.test(sVal) ? `${sVal}% ownership retained` : sVal;
      capDetails.push(`• Ownership Post-Issue: ${cleanBullet(formattedPct)}`);
    } else if (ext.dilution_percentage && !isNotDisclosed(ext.dilution_percentage)) {
      capDetails.push(`• Equity Dilution: ${cleanBullet(ext.dilution_percentage)}`);
    }
    if (ext.parent_cash_outflow_cr && !isNotDisclosed(ext.parent_cash_outflow_cr)) {
      capDetails.push(`• Parent Cash Outgo: ${cleanReaderFriendlyText(cleanBullet(ext.parent_cash_outflow_cr))}`);
    }
    if (ext.use_of_proceeds && !isNotDisclosed(ext.use_of_proceeds)) {
      capDetails.push(`• Strategic Purpose: ${cleanReaderFriendlyText(cleanBullet(ext.use_of_proceeds))}`);
    }
    if (capDetails.length > 0) {
      message += `📊 *Capital Infusion Details:*\n${capDetails.join("\n")}\n\n`;
    }
  } else if (filing_category === "RESTRUCTURING" && analysis?.extracted_data) {
    const ext = analysis.extracted_data;
    const restDetails = [];
    let transEntity = "";
    if (ext.transferor_entity) {
      transEntity = typeof ext.transferor_entity === "object" 
        ? (ext.transferor_entity.entity || ext.transferor_entity.name || "") 
        : ext.transferor_entity;
      transEntity = cleanBullet(transEntity);
    }
    if (transEntity && !isNotDisclosed(transEntity)) {
      restDetails.push(`• Merging Entity: ${cleanReaderFriendlyText(transEntity)}`);
    }
    if (ext.scheme_type && !isNotDisclosed(ext.scheme_type)) {
      restDetails.push(`• Structure: ${cleanReaderFriendlyText(cleanBullet(ext.scheme_type))}`);
    }
    if (ext.swap_ratio && !isNotDisclosed(ext.swap_ratio)) {
      restDetails.push(`• Share Swap Ratio: ${cleanReaderFriendlyText(cleanBullet(ext.swap_ratio))}`);
    }
    if (ext.dilution_percentage && !isNotDisclosed(ext.dilution_percentage)) {
      restDetails.push(`• Equity Dilution: ${cleanBullet(ext.dilution_percentage)}`);
    }
    if (ext.financials_absorbed && !isNotDisclosed(ext.financials_absorbed)) {
      let finStr = "";
      if (typeof ext.financials_absorbed === "object") {
        const parts = [];
        if (ext.financials_absorbed.turnover) parts.push(`Revenue: ${cleanReaderFriendlyText(ext.financials_absorbed.turnover)}`);
        if (ext.financials_absorbed.net_profit || ext.financials_absorbed.ebitda) parts.push(`PAT: ${cleanReaderFriendlyText(ext.financials_absorbed.net_profit || ext.financials_absorbed.ebitda)}`);
        if (ext.financials_absorbed.net_worth) parts.push(`Net Worth: ${cleanReaderFriendlyText(ext.financials_absorbed.net_worth)}`);
        finStr = parts.join(" | ");
      } else {
        finStr = cleanReaderFriendlyText(cleanBullet(ext.financials_absorbed));
      }
      if (finStr) {
        restDetails.push(`• Financials Absorbed: ${finStr}`);
      }
    }
    if (ext.strategic_rationale && !isNotDisclosed(ext.strategic_rationale)) {
      restDetails.push(`• Strategic Rationale: ${cleanReaderFriendlyText(cleanBullet(ext.strategic_rationale))}`);
    }
    if (ext.approval_horizon_months && !isNotDisclosed(ext.approval_horizon_months)) {
      restDetails.push(`• Regulatory Horizon: ${cleanBullet(ext.approval_horizon_months)}`);
    } else if (ext.nclt_sebi_stage && !isNotDisclosed(ext.nclt_sebi_stage)) {
      restDetails.push(`• Approval Stage: ${cleanBullet(ext.nclt_sebi_stage)}`);
    }
    if (restDetails.length > 0) {
      message += `📊 *Merger Terms & Valuation:*\n${restDetails.join("\n")}\n\n`;
    }
  } else if (filing_category === "CAPEX_COMMISSIONING" && analysis?.extracted_data) {
    const ext = analysis.extracted_data;
    const capexDetails = [];
    if (ext.capacity_added_or_expanded && !isNotDisclosed(ext.capacity_added_or_expanded)) {
      capexDetails.push(`• Capacity Added: ${cleanReaderFriendlyText(cleanBullet(ext.capacity_added_or_expanded))}`);
    }
    if (ext.facility_location && !isNotDisclosed(ext.facility_location)) {
      capexDetails.push(`• Plant Location: ${cleanBullet(ext.facility_location)}`);
    }
    if (ext.phase_details && !isNotDisclosed(ext.phase_details)) {
      capexDetails.push(`• Milestone Status: ${cleanBullet(ext.phase_details)}`);
    }
    if (ext.backward_integration_impact && !isNotDisclosed(ext.backward_integration_impact)) {
      capexDetails.push(`• Margin Benefit: ${cleanReaderFriendlyText(cleanBullet(ext.backward_integration_impact))}`);
    }
    if (ext.revenue_and_order_visibility && !isNotDisclosed(ext.revenue_and_order_visibility)) {
      capexDetails.push(`• Order Support: ${cleanReaderFriendlyText(cleanBullet(ext.revenue_and_order_visibility))}`);
    }
    if (capexDetails.length > 0) {
      message += `📊 *Capacity & Capex Details:*\n${capexDetails.join("\n")}\n\n`;
    }
  } else if (filing_category === "ACQUISITION" && analysis?.extracted_data) {
    const ext = analysis.extracted_data;
    const acqDetails = [];
    if (ext.target_company && !isNotDisclosed(ext.target_company)) {
      acqDetails.push(`• Target Entity: ${ext.target_company}`);
    }
    if (ext.deal_value_cr && !isNotDisclosed(ext.deal_value_cr)) {
      acqDetails.push(`• Total Consideration: ₹${ext.deal_value_cr} Cr`);
    }
    if (ext.cash_consideration_cr && !isNotDisclosed(ext.cash_consideration_cr)) {
      acqDetails.push(`• Cash Payout: ₹${ext.cash_consideration_cr} Cr`);
    }
    if (ext.equity_swap_cr && !isNotDisclosed(ext.equity_swap_cr)) {
      acqDetails.push(`• Share Swap Consideration: ₹${ext.equity_swap_cr} Cr`);
    }
    if (ext.strategic_rationale && !isNotDisclosed(ext.strategic_rationale)) {
      acqDetails.push(`• Strategic Rationale: ${cleanReaderFriendlyText(ext.strategic_rationale)}`);
    }
    if (acqDetails.length > 0) {
      message += `📊 *M&A Consideration & Synergies:*\n${acqDetails.join("\n")}\n\n`;
    }
  } else {
    // Collect distinct metrics/catalysts without duplication
    const collectedItems = new Set();
    const detailBullets = [];

    const addUniqueBullet = (item) => {
      if (!item) return;
      const clean = cleanReaderFriendlyText(cleanBullet(item));
      if (clean.length < 5 || isNotDisclosed(clean) || clean.toLowerCase().includes("no specific")) return;
      
      const cleanLower = clean.toLowerCase();
      // Extract numeric & key token fingerprint (e.g. "dividend_0.20", "slump_sale")
      const keyTokens = cleanLower.match(/[a-z]{4,}|\d+(?:\.\d+)?/g) || [];
      const fingerprint = keyTokens.slice(0, 3).join("_");

      if (collectedItems.has(cleanLower) || (fingerprint && collectedItems.has(fingerprint))) return;

      // Filter if summary already covers both the topic and figures
      if (summaryLower.includes(cleanLower.slice(0, 25))) return;

      collectedItems.add(cleanLower);
      if (fingerprint) collectedItems.add(fingerprint);
      detailBullets.push(`• ${clean}`);
    };

    // Forward catalysts / AGM highlights
    const catalysts = Array.isArray(forward_catalysts) && forward_catalysts.length > 0 
      ? forward_catalysts 
      : (agm_highlights ? (Array.isArray(agm_highlights) ? agm_highlights : [agm_highlights]) : []);
    catalysts.forEach(addUniqueBullet);

    // Financial metrics & Corporate actions
    if (Array.isArray(financial_metrics)) financial_metrics.forEach(addUniqueBullet);
    if (Array.isArray(corporate_actions)) corporate_actions.forEach(addUniqueBullet);

    if (detailBullets.length > 0) {
      const sectionHeader = isCommissioningFiling 
        ? "📊 *Capacity & Capex Details:*"
        : (filing_category === "ACQUISITION" ? "📊 *M&A Consideration & Synergies:*" : ((is_agm && hasSubstantiveInsights) ? "📊 *Strategic Insights & Forward Guidance:*" : "📊 *Key Details:*"));
      message += `${sectionHeader}\n${detailBullets.slice(0, 3).join("\n")}\n\n`;
    }
  }

  // Information Gaps & Omissions (Institutional Red Flags)
  const rawOmission = analysis?.extracted_data?.key_omissions_or_risks || key_omissions_or_risks;
  if (rawOmission && !isNotDisclosed(rawOmission)) {
    const omissionItems = Array.isArray(rawOmission) ? rawOmission : [rawOmission];
    const cleanOmissions = omissionItems
      .map((item) => cleanReaderFriendlyText(cleanBullet(item)))
      .filter((s) => s.length > 5 && !s.toLowerCase().includes("none") && !s.toLowerCase().includes("null"));
    if (cleanOmissions.length > 0) {
      message += `⚠️ *Key Information Gaps:*\n${cleanOmissions.slice(0, 3).map((item) => `• ${item}`).join("\n")}\n\n`;
    }
  }

  // 3. Strategic & Thesis Impact
  const thesisContent = thesis_strengthened || deep_dive_indicator;
  const isAuditedAction = Boolean(action_signal_authorized) && (Boolean(is_earnings_release) || Boolean(concall_type));

  let impactBadge = `⚪ *NEUTRAL* — No Material Thesis Change`;
  if (impact === 'POSITIVE') {
    impactBadge = `🟢 *POSITIVE* — Strategic Catalyst / Value Accretive`;
  } else if (impact === 'NEGATIVE') {
    impactBadge = `🔴 *NEGATIVE* — Potential Thesis Deviation / Headwind`;
  }

  if (isAuditedAction && final_action) {
    const actionUpper = final_action.toUpperCase();
    const actionEmoji = actionUpper.includes('BUY') || actionUpper.includes('ACCUMULATE') ? '🟢' : actionUpper.includes('HOLD') ? '🟡' : '🔴';
    message += `🎯 *Action Verdict:* ${actionEmoji} *${actionUpper}*\n\n`;
  } else {
    message += `🎯 *Thesis Impact:*\n${impactBadge}\n`;
    if (thesisContent && !thesisContent.toLowerCase().includes("no specific") && !thesisContent.toLowerCase().includes("does not reinforce")) {
      const cleanThesis = thesisContent.replace(/^•\s*/, "").trim();
      if (!summaryLower.includes(cleanThesis.slice(0, 30).toLowerCase())) {
        message += `_${cleanThesis}_\n`;
      }
    }
    message += `\n`;
  }

  // 4. Footer
  message += `──────────────────────────────\n`;
  const mediaBadge = concall_type === "audio" ? " • 🎧 Concall Audio Recording" : (concall_type === "transcript" ? " • 📄 Concall Transcript" : "");
  if (docUrl) {
    message += `📄 [View Official Filing →](${docUrl})${mediaBadge} • 🕐 ${timestamp} (${source})`;
  } else {
    message += `🕐 ${timestamp} (${source})${mediaBadge}`;
  }

  return message;
}

/**
 * Sends a high-impact, professional institutional flash note alert to Telegram.
 */
export async function sendAnnouncementAlert(params) {
  const { 
    is_agm, 
    is_egm,
    agm_status, 
    has_substantive_business_insights, 
    title = "", 
    attachment_url = "", 
    is_routine_credit_reaffirmation,
    priority = "",
    impact = ""
  } = params || {};
  const tLower = (title || "").toLowerCase();
  const attLower = (attachment_url || "").toLowerCase();

  // 1. All AGM, EGM, and Postal Ballot filings are permanently suppressed from live Telegram dispatch per user mandate
  if (is_agm || is_egm || params.is_postal_ballot) {
    console.log(`[ALERT SUPPRESSED] Routine AGM/EGM/Postal ballot filing suppressed from Telegram dispatch: ${title}`);
    return false;
  }

  // 2. Corrigendum / Errata to notices or routine clerical disclosures (unless earnings restatement)
  const isCorrigendum = 
    tLower.includes("corrigendum") || 
    tLower.includes("errata") ||
    attLower.includes("corrigendum") ||
    attLower.includes("errata");

  const isFinancialResult = 
    tLower.includes("financial result") || 
    attLower.includes("financialresult");

  if (isCorrigendum && !isFinancialResult) {
    console.log(`[ALERT SUPPRESSED] Routine clerical corrigendum/errata suppressed from live Telegram dispatch: ${title}`);
    return false;
  }

  // 3. Routine credit rating reaffirmation
  if (is_routine_credit_reaffirmation) {
    console.log(`[ALERT SUPPRESSED] Routine credit rating reaffirmation suppressed from live Telegram dispatch: ${title}`);
    return false;
  }

  // 4. Routine / Neutral meeting notices with priority !== "HIGH"
  if ((is_egm || is_agm) && priority !== "HIGH" && (String(impact).includes("NEUTRAL") || !has_substantive_business_insights)) {
    console.log(`[ALERT SUPPRESSED] Neutral/Routine meeting notice suppressed from live Telegram dispatch: ${title}`);
    return false;
  }

  const message = formatAnnouncementMessage(params);
  const result = await sendTelegramMessage(message);
  return result || true;
}

/**
 * Short heads-up for an upcoming earnings concall (date / time / joining link).
 */
export function formatConcallScheduleMessage({ ticker, companyName, schedule = {}, isRescheduled = false, docUrl = null, summary = null, resultDate = null }) {
  const cleanedCompany = cleanCompanyName(companyName);
  const header = cleanedCompany ? `*${ticker.toUpperCase()}* | ${cleanedCompany}` : `*${ticker.toUpperCase()}*`;
  let when = "see the filing";
  if (schedule.date) {
    const [yy, mm, dd] = schedule.date.split("-").map(Number);
    const weekday = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][new Date(Date.UTC(yy, mm - 1, dd)).getUTCDay()];
    const monthName = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][mm - 1];
    const dateStr = `${weekday}, ${String(dd).padStart(2, "0")} ${monthName} ${yy}`;
    let timeStr = "";
    if (schedule.time) {
      const [h, m] = schedule.time.split(":").map(Number);
      timeStr = ` • ${((h + 11) % 12) + 1}:${String(m).padStart(2, "0")} ${h >= 12 ? "PM" : "AM"} IST`;
    }
    when = `${dateStr}${timeStr}`;
  }
  let msg = `🏢 ${header}\n`;
  msg += `📞 *Event:* Earnings Concall ${isRescheduled ? "Rescheduled" : "Scheduled"}\n`;
  msg += `──────────────────────────────\n`;
  msg += `🗓️ *When:* ${when}\n`;
  if (schedule.link) msg += `🔗 *Join:* ${schedule.link}\n`;
  if (resultDate) msg += `📊 *Results date:* ${resultDate}\n`;
  if (summary) msg += `• ${truncateAtBoundary(cleanReaderFriendlyText(cleanBullet(summary)), 220)}\n`;
  msg += `──────────────────────────────\n`;
  msg += docUrl ? `📄 [View Official Intimation →](${docUrl}) • 🕐 ${getIstTimestamp()}\n` : `🕐 ${getIstTimestamp()}\n`;
  msg += `_Transcript & thesis-driver audit will follow when the call is filed._`;
  return msg;
}

export async function sendConcallScheduleAlert(params) {
  return sendTelegramMessage(formatConcallScheduleMessage(params));
}

// ─── Run Summary ──────────────────────────────────────────────────────────────

/**
 * Sends a post-scan run summary.
 * In live operations, cron heartbeat summaries are logged to stdout only to prevent Telegram noise.
 */
export async function sendRunSummary({
  stocksScanned, newAnnouncements, alertsSent,
  bseErrors = 0, nseErrors = 0, durationMs = 0,
  runUrl, isDryRun = false
}) {
  const durationSec = (durationMs / 1000).toFixed(1);
  console.log(`[SCAN SUMMARY] Stocks Scanned: ${stocksScanned} | New: ${newAnnouncements} | Alerts: ${alertsSent} | Time: ${durationSec}s`);
  // Always suppress sending scan summary heartbeats to Telegram to keep the channel clean and high-signal
  return false;
}

/**
 * Sends a high-priority Telegram alert when a discrepancy is detected
 * between live Concall Audio and the official Written Transcript.
 */
export async function sendConcallDiscrepancyAlert({
  ticker,
  companyName,
  discrepancyScore = 5,
  summaryVerdict,
  discrepancies = [],
  docUrl
}) {
  const timestamp = getIstTimestamp();
  const cleanedCompany = cleanCompanyName(companyName);
  const companyHeader = cleanedCompany ? `*${ticker.toUpperCase()}* | ${cleanedCompany}` : `*${ticker.toUpperCase()}*`;
  let message = `🏢 ${companyHeader}\n`;
  message += `🚨 *Event:* Forensic Concall Audit • *Severity:* ${discrepancyScore}/10\n`;
  message += `──────────────────────────────\n`;
  message += `🔍 *AUDIT SUMMARY*\n${formatToBullets(summaryVerdict)}\n\n`;

  if (discrepancies && discrepancies.length > 0) {
    message += `📋 *IDENTIFIED VARIANCES*\n`;
    for (const d of discrepancies.slice(0, 4)) {
      message += `• *${d.category || "VARIANCE"}:*\n`;
      if (d.audio_claim) message += `  🎙️ _Live Audio:_ "${d.audio_claim.slice(0, 140)}"\n`;
      if (d.written_transcript_claim) message += `  📄 _Transcript:_ "${d.written_transcript_claim.slice(0, 140)}"\n`;
      if (d.investor_implication) message += `  💡 _Impact:_ ${d.investor_implication.slice(0, 140)}\n`;
      message += `\n`;
    }
  }

  if (docUrl) {
    message += `📄 [View Official Transcript Filing →](${docUrl})\n`;
  }
  message += `──────────────────────────────\n`;
  message += `_Institutional Forensic Concall Audit • 🕐 ${timestamp}_`;

  return sendTelegramMessage(message);
}

/**
 * Sends a high-visibility pipeline failure alert when a material filing fails deep-dive extraction.
 * Ensures dead-letter items are never silently dropped.
 */
export function formatPipelineFailureAlert({ ticker, title, error, docUrl }) {
  const timestamp = getIstTimestamp();
  let message = `⚠️ *PIPELINE EXTRACTION FAILURE ALERT*\n`;
  message    += `──────────────────────────────\n`;
  message    += `🏢 *${(ticker || "UNKNOWN").toUpperCase()}* | ${cleanReaderFriendlyText(cleanBullet(title))}\n`;
  message    += `❌ *Failure Reason:* ${cleanReaderFriendlyText(error || "Unknown processing error")}\n`;
  message    += `📋 *Routing:* Marked as 'needs review' in dead-letter queue.\n`;
  message    += `──────────────────────────────\n`;
  if (docUrl) {
    message += `📄 [Inspect Source Document →](${docUrl}) • 🕐 ${timestamp}`;
  } else {
    message += `🕐 ${timestamp}`;
  }
  return message;
}

export async function sendPipelineFailureAlert(params) {
  return sendTelegramMessage(formatPipelineFailureAlert(params));
}
