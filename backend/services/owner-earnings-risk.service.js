/** Source-text review signal: an explicit, quantified prospective reduction in owners' EPS. */
export function findForwardOwnerEarningsRisk(sourceText) {
  const sentences = String(sourceText || '').replace(/\s+/g, ' ').split(/(?<=[.!?])\s+/);
  for (const sentence of sentences) {
    if (sentence.includes('?') || !/\bEPS\b/i.test(sentence) || !/\d+(?:\.\d+)?\s*%/.test(sentence)) continue;
    if (!/\b(?:expect(?:ing|ed)?|anticipat\w*|forecast\w*|project\w*|will|would)\b/i.test(sentence)) continue;
    if (!/\b(?:drop|declin\w*|reduc\w*|dilut\w*|fall)\b/i.test(sentence)) continue;
    if (/\b(?:no|not|without)\b.{0,50}\b(?:expect\w*|drop|declin\w*|reduc\w*|dilut\w*|fall)\b/i.test(sentence)) continue;
    const forwardPart = sentence.match(/\b(?:expect(?:ing|ed)?|anticipat\w*|forecast\w*|project\w*|will|would)\b(.{0,200})/i)?.[1] || '';
    const percentages = [...forwardPart.matchAll(/(\d+(?:\.\d+)?)\s*%/g)].map(match => Number(match[1]));
    if (!percentages.length || percentages.some(value => value <= 0 || value > 100)) continue;
    return { kind: 'FUTURE_EPS_REDUCTION', lowPct: Math.min(...percentages), highPct: Math.max(...percentages), quote: sentence.trim().slice(0, 350) };
  }
  return null;
}
