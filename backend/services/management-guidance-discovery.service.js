/** Offline, source-grounded candidate discovery. It never writes data or grants review status. */
import { prepareManagementGuidanceClaim } from './management-guidance-ledger.service.js';

const DEFAULT_CHUNK_CHARS = 14000;
const OVERLAP_CHARS = 250;
const MAX_SOURCE_CHARS = 240000;

const SYSTEM_PROMPT = `Extract issuer forward commitments from the supplied filing passage. Return only JSON with a claims array.
Each claim must have a verbatim sourceQuote copied from this passage, speakerRole (MANAGEMENT, ISSUER or UNKNOWN), metricKey,
businessScope, accountingScope (CONSOLIDATED, STANDALONE, SEGMENT or UNRESOLVED), targetPeriod, targetPeriodEnd (ISO date or null),
unit, targetLow (number or null), targetHigh (number or null), comparison (AT_LEAST, AT_MOST, RANGE or MILESTONE), and modality
(FIRM, CONDITIONAL or ASPIRATIONAL). Do not infer a fiscal period, segment scope, approved capex, speaker or certainty absent
from the source. Use UNRESOLVED or UNKNOWN where needed. Distinguish management answers from analyst questions, completed
results from future targets, and volume growth from revenue growth. Return [] when there is no forward commitment. Never
paraphrase the quote or add a number not present in it.`;

function chunksOf(text, chunkChars) {
  const size = Math.max(500, Math.trunc(chunkChars) || DEFAULT_CHUNK_CHARS);
  const chunks = [];
  const step = size - Math.min(OVERLAP_CHARS, Math.floor(size / 4));
  for (let start = 0; start < text.length; start += step) {
    chunks.push(text.slice(start, start + size));
    if (start + size >= text.length) break;
  }
  return chunks;
}

function parseClaims(raw) {
  if (typeof raw !== 'string') throw new Error('Model returned no JSON text');
  const clean = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  const parsed = JSON.parse(clean);
  if (Array.isArray(parsed)) return parsed;
  if (!parsed || !Array.isArray(parsed.claims)) throw new Error('Model JSON omitted claims[]');
  return parsed.claims;
}

async function readPassage(callLlm, passage, label) {
  const deadline = Date.now() + 60000;
  const ask = (text, heading) => callLlm(SYSTEM_PROMPT,
    heading + '. Extract all forward commitments. Keep each exact quote as short as the evidence allows.\n\n' + text,
    { maxTotalMs: Math.max(1, deadline - Date.now()) });
  const raw = await ask(passage, label);
  try {
    return parseClaims(raw);
  } catch (error) {
    if (passage.length < 1000 || Date.now() >= deadline) throw error;
    // A dense response can exceed a provider's output limit. Retry once as two overlapping passages.
    const midpoint = Math.floor(passage.length / 2);
    const parts = [passage.slice(0, midpoint + OVERLAP_CHARS), passage.slice(midpoint - OVERLAP_CHARS)];
    const claims = [];
    for (const part of parts) {
      if (Date.now() >= deadline) throw error;
      claims.push(...parseClaims(await ask(part, label + ' (shorter retry)')));
    }
    return claims;
  }
}

// An empty model response is only credible when the source itself has no obvious numeric target.
// This is a coverage alarm, not an extracted claim: it cannot enter the ledger or an alert.
function hasUncoveredNumericTarget(text) {
  const lines = text.split(/\r?\n/);
  return lines.some(line => /\b(?:target(?:ed|ing)?|guidance|intend(?:s|ed)?|expect(?:s|ed|ing)?|anticipate(?:s|d)?)\b.{0,110}\b\d+(?:\.\d+)?\s*%/i.test(line) ||
    /\b(?:target(?:ed|ing)?|guidance|intend(?:s|ed)?|expect(?:s|ed|ing)?|anticipate(?:s|d)?)\b.{0,110}\b(?:INR|Rs\.?|₹)\s*[\d,]+/i.test(line));
}

/** Numeric segment rows under a stated volume-growth heading are easy for a model to skip. Keep them as unreviewed leads. */
function deckVolumeRows(sourceText) {
  const lines = sourceText.split(/\r?\n/).map(line => line.trim());
  const found = [];
  for (let i = 0; i < lines.length; i++) {
    if (!/^VOLUME\s+GROWTH\s+DRIVERS?$/i.test(lines[i])) continue;
    if (!lines.slice(i + 1, i + 4).some(line => /\bSEGMENT\b.*\bGROWTH\b/i.test(line))) continue;
    let started = false;
    for (const line of lines.slice(i + 1, i + 16)) {
      const row = /^(?:\d{1,2})\s+(.{3,110}?)\s+(\d{1,3}(?:\.\d+)?)\s*[-–]\s*(\d{1,3}(?:\.\d+)?)\s*%$/.exec(line);
      if (!row) { if (started) break; continue; }
      started = true;
      found.push({ sourceQuote: line, speakerRole: 'ISSUER', metricKey: 'SEGMENT_VOLUME_GROWTH',
        businessScope: row[1].trim(), accountingScope: 'SEGMENT', targetPeriod: 'UNRESOLVED', targetPeriodEnd: null,
        unit: 'PCT', targetLow: Number(row[2]), targetHigh: Number(row[3]), comparison: 'RANGE', modality: 'FIRM' });
    }
  }
  return found;
}

export async function discoverManagementGuidanceCandidates({ source, sourceText, callLlm, chunkChars = DEFAULT_CHUNK_CHARS } = {}) {
  if (!source?.stockId || !source?.ticker || !source?.sourceAnnouncementId || !source?.sourceUrl ||
      typeof sourceText !== 'string' || !sourceText.trim() || typeof callLlm !== 'function') {
    throw new Error('Source identity, extracted text and LLM caller are required');
  }
  if (sourceText.length > MAX_SOURCE_CHARS) {
    return { status: 'INCOMPLETE', error: 'Source exceeds the bounded offline reader limit', processedChunks: 0,
      totalChunks: null, accepted: 0, rejected: 0, input: { sources: [{ ...source, claims: [] }] } };
  }
  const chunks = chunksOf(sourceText, chunkChars);
  const accepted = [], rejections = [], seen = new Set();
  const accept = proposal => {
    try {
      const claim = prepareManagementGuidanceClaim({ ...proposal, ...source, sourceText });
      if (source.documentKind === 'CONCALL') {
        const tail = sourceText.slice(claim.sourceOffset);
        const quotedQuestion = claim.sourceQuote.endsWith('?') ||
          (tail.startsWith(claim.sourceQuote) && /^\s*\?/.test(tail.slice(claim.sourceQuote.length)));
        if (quotedQuestion) throw new Error('A question is not evidence of a management commitment');
        const labels = sourceText.slice(0, claim.sourceOffset).matchAll(/(?:^|\n)[ \t]*([\p{L}][\p{L} ./'’()-]{0,62}):[ \t]*/gu);
        let speaker;
        for (const label of labels) speaker = label[1].trim();
        const quoteSpeaker = /^\s*(Analyst|Participant|Moderator|Operator|Investor)\s*:/i.exec(claim.sourceQuote)?.[1];
        if (['MANAGEMENT', 'ISSUER'].includes(claim.speakerRole) && /^(?:analyst|participant|moderator|operator|investor)\b/i.test(quoteSpeaker || speaker || '')) {
          throw new Error('Explicit non-management speaker for the proposed commitment');
        }
      }
      if (seen.has(claim.claimIdentitySha256)) return;
      seen.add(claim.claimIdentitySha256);
      accepted.push(proposal);
    } catch (err) {
      rejections.push({ sourceQuote: proposal?.sourceQuote || null, reason: err.message });
    }
  };
  if (source.documentKind === 'DECK') deckVolumeRows(sourceText).forEach(accept);
  let processedChunks = 0, error = null, rateLimited = false;
  for (let i = 0; i < chunks.length; i++) {
    let proposals;
    try {
      proposals = await readPassage(callLlm, chunks[i], `Passage ${i + 1} of ${chunks.length}`);
    } catch (err) { error = err.message; rateLimited = Boolean(err.rateLimited); break; }
    processedChunks++;
    proposals.forEach(accept);
  }
  if (!error && accepted.length === 0 && hasUncoveredNumericTarget(sourceText)) {
    error = 'Possible forward target in source, but no grounded claim was extracted; review required';
  }
  return { status: error ? 'INCOMPLETE' : 'COMPLETE', error, rateLimited, processedChunks, totalChunks: chunks.length,
    accepted: accepted.length, rejected: rejections.length, rejections,
    input: { sources: [{ ...source, claims: accepted }] } };
}
