import crypto from 'node:crypto';

const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');
const MATERIAL = /\d|\b(?:guidance|outlook|approval|risk|warning|margin|order|contract|capex|subsidiary|dilut\w*)\b/i;
const MIN_SHARED = 6;
const MAX_SENTENCES = 500;

function materialSentences(sourceText) {
  return String(sourceText || '').replace(/\s+/g, ' ').split(/(?<=[.!?])\s+/)
    .map(text => ({ text: text.trim(), canonical: text.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim() }))
    .filter(item => item.canonical.length >= 25 && MATERIAL.test(item.text));
}

/** Compact provenance for a later transcript revision; no full filing text is persisted. */
export function fingerprintCallEvidence(sourceText) {
  const sentences = materialSentences(sourceText);
  return { version: 1, complete: sentences.length <= MAX_SENTENCES,
    hashes: sentences.length <= MAX_SENTENCES ? [...new Set(sentences.map(item => sha256(item.canonical)))] : [] };
}

/** Report changed source passages only when most material evidence is shared with an earlier call. Never suppress the filing. */
export function compareCallEvidenceRevision(sourceText, previous) {
  const current = fingerprintCallEvidence(sourceText);
  if (!current.complete || !previous?.complete || previous.version !== 1 || !Array.isArray(previous.hashes)) return { sameCall: false, changed: [] };
  const old = new Set(previous.hashes);
  const now = new Set(current.hashes);
  const shared = [...now].filter(hash => old.has(hash)).length;
  if (shared < MIN_SHARED || shared / Math.max(old.size, now.size) < 0.9) return { sameCall: false, changed: [] };
  const changed = materialSentences(sourceText).filter(item => !old.has(sha256(item.canonical))).map(item => item.text.slice(0, 350));
  return { sameCall: true, changed: [...new Set(changed)].slice(0, 4), changedCount: changed.length, sharedCount: shared };
}
