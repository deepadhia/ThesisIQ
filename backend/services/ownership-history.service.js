const MONTH_END = { Mar: '03-31', Jun: '06-30', Sep: '09-30', Dec: '12-31' };
const KEYS = ['promoters', 'fiis', 'diis'];

function quarterEnd(label) {
  const match = /^(Mar|Jun|Sep|Dec) (\d{4})$/.exec(String(label || ''));
  return match ? `${match[2]}-${MONTH_END[match[1]]}` : null;
}

function percentage(value) {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 && parsed <= 100 ? parsed : null;
}

function snapshot(row) {
  const periodEnd = quarterEnd(row.quarter);
  if (!periodEnd) return null;
  const shares = Object.fromEntries([...KEYS, 'public_holding', 'others'].map(key => [key, percentage(row[key])]));
  const total = Object.values(shares).reduce((sum, value) => sum + (value ?? 0), 0);
  const valid = Object.values(shares).some(value => value !== null) && total >= 98 && total <= 102;
  const officialUrl = /^https:\/\/(?:www\.)?(?:nsearchives\.nseindia\.(?:in|com)|bseindia\.com)\//i.test(String(row.source_url || ''));
  return { quarter: row.quarter, periodEnd, ...shares, totalPct: Math.round(total * 100) / 100,
    valid, importedAt: row.created_at || null, sourceUrl: row.source_url || null,
    sourceSha256: row.source_sha256 || null, fetchedAt: row.fetched_at || null,
    sourceStatus: row.source_sha256 && officialUrl ? 'OFFICIAL_EXCHANGE_REG31'
      : row.source_sha256 && row.source_url ? 'SECONDARY_HASHED_IMPORT' : 'SECONDARY_NO_HASH' };
}

function expectedQuarterEnd(asOf) {
  const date = new Date(asOf);
  if (!Number.isFinite(date.getTime())) return null;
  const year = date.getUTCFullYear();
  const candidates = [year - 1, year].flatMap(y => Object.values(MONTH_END).map(md => `${y}-${md}`)).sort();
  const mature = candidates.filter(end => date.getTime() >= Date.parse(`${end}T00:00:00Z`) + 45 * 86400000);
  return mature.at(-1) || null;
}

function priorQuarterEnd(periodEnd) {
  const year = Number(periodEnd.slice(0, 4));
  const ends = [year - 1, year].flatMap(y => Object.values(MONTH_END).map(md => `${y}-${md}`)).sort();
  return ends[ends.indexOf(periodEnd) - 1] || null;
}

/** Percentage-point movement in adjacent reported quarters; never treats a missing or stale quarter as accumulation. */
export function buildOwnershipHistory(rows = [], { asOf = new Date().toISOString() } = {}) {
  const byEnd = new Map();
  for (const row of rows) {
    const parsed = snapshot(row);
    if (!parsed) continue;
    const previous = byEnd.get(parsed.periodEnd);
    if (!previous || Date.parse(parsed.importedAt) > Date.parse(previous.importedAt)) byEnd.set(parsed.periodEnd, parsed);
  }
  const history = [...byEnd.values()].sort((a, b) => b.periodEnd.localeCompare(a.periodEnd));
  const latest = history[0] || null;
  const prior = latest && byEnd.get(priorQuarterEnd(latest.periodEnd)) || null;
  const current = latest?.periodEnd === expectedQuarterEnd(asOf);
  const comparable = Boolean(current && latest.valid && prior?.valid);
  const changesPp = Object.fromEntries(KEYS.map(key => [key,
    comparable && latest[key] !== null && prior[key] !== null ? Math.round((latest[key] - prior[key]) * 100) / 100 : null]));
  const allThreeIncreased = comparable && KEYS.every(key => changesPp[key] !== null && changesPp[key] > 0);
  const status = !latest ? 'NO_HISTORY' : !latest.valid ? 'INVALID_TOTAL' : !current ? 'STALE' :
    !prior ? 'MISSING_PRIOR_QUARTER' : !prior.valid ? 'INVALID_PRIOR_TOTAL' : 'COMPARABLE';
  return { status, latest, prior, changesPp, allThreeIncreased, history,
    expectedQuarterEnd: expectedQuarterEnd(asOf), sourceStatus: latest?.sourceStatus || 'NO_SOURCE' };
}
