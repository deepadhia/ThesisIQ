import { createHash } from 'node:crypto';
import * as cheerio from 'cheerio';

const SHP_API_URL = 'https://www.nseindia.com/api/corporate-share-holdings-master';
const ARCHIVE_HOSTS = new Set(['nsearchives.nseindia.in', 'nsearchives.nseindia.com']);
const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0 Safari/537.36',
  Accept: 'application/json,application/xml,text/xml,*/*',
  Referer: 'https://www.nseindia.com/companies-listing/corporate-integrated-filing',
};
const MONTHS = { JAN: '01', FEB: '02', MAR: '03', APR: '04', MAY: '05', JUN: '06', JUL: '07', AUG: '08', SEP: '09', OCT: '10', NOV: '11', DEC: '12' };
const QUARTER_LABEL = { '03': 'Mar', '06': 'Jun', '09': 'Sep', '12': 'Dec' };

const MEMBER_CATEGORY = {
  ShareholdingOfPromoterAndPromoterGroupMember: 'promoters',
  InstitutionsForeignMember: 'fiis',
  InstitutionsDomesticMember: 'diis',
  NonInstitutionsMember: 'public_holding',
  NonPromoterNonPublicMember: 'others',
  NonPromoterNonPublicShareholdingMember: 'others',
  EmployeeBenefitsTrustsMember: 'others',
  SharesHeldByEmployeeTrustsMember: 'others',
  ShareholdingPatternMember: 'total',
};

const CONTEXT_FALLBACK = {
  ShareholdingOfPromoterAndPromoterGroup_ContextI: 'promoters',
  InstitutionsForeign_ContextI: 'fiis',
  InstitutionsDomestic_ContextI: 'diis',
  NonInstitutions_ContextI: 'public_holding',
  NonPromoterNonPublic_ContextI: 'others',
  NonPromoterNonPublicShareholding_ContextI: 'others',
  EmployeeBenefitsTrusts_ContextI: 'others',
  SharesHeldByEmployeeTrusts_ContextI: 'others',
  ShareholdingPattern_ContextI: 'total',
};

function round2(n) {
  return Math.round(n * 100) / 100;
}

async function fetchWithTimeout(fetcher, url, options, timeoutMs = 15000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    return await fetcher(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function officialXbrlUrl(raw) {
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' || !ARCHIVE_HOSTS.has(url.hostname) ||
      !url.pathname.startsWith('/corporate/xbrl/') || !url.pathname.toLowerCase().endsWith('.xml')) {
      return null;
    }
    return url.href;
  } catch {
    return null;
  }
}

function parseNseDate(value) {
  const m = /^(\d{2})-([A-Za-z]{3})-(\d{4})$/.exec(String(value || '').trim());
  if (!m) return null;
  const month = MONTHS[m[2].toUpperCase()];
  if (!month) return null;
  return `${m[3]}-${month}-${m[1]}`;
}

function quarterLabelFromPeriodEnd(periodEnd) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(periodEnd || '').trim());
  if (!m || !QUARTER_LABEL[m[2]]) return null;
  return `${QUARTER_LABEL[m[2]]} ${m[1]}`;
}

export function parseReg31ShareholdingXbrl(xml, { expectedSymbol = null } = {}) {
  if (!xml || typeof xml !== 'string') throw new Error('Empty Reg 31 XBRL payload');
  const $ = cheerio.load(xml, { xmlMode: true });

  const symbol = $('in-bse-shp\\:Symbol, Symbol').first().text().trim().toUpperCase();
  if (expectedSymbol && symbol !== expectedSymbol.toUpperCase()) {
    throw new Error(`Reg 31 XBRL symbol mismatch: expected ${expectedSymbol}, got ${symbol || 'missing'}`);
  }

  const periodEnd = $('in-bse-shp\\:DateOfReport, DateOfReport').first().text().trim();
  const quarter = quarterLabelFromPeriodEnd(periodEnd);
  if (!quarter) throw new Error(`Unsupported or missing DateOfReport in Reg 31 XBRL: ${periodEnd || 'none'}`);

  const categoryByContext = new Map(Object.entries(CONTEXT_FALLBACK));
  $('xbrli\\:context, context').each((_, el) => {
    const id = $(el).attr('id');
    if (!id) return;
    const axisMember = $(el).find('[dimension*="CategoryOfShareholdersAxis"]').first().text().trim().replace(/^.*:/, '');
    if (MEMBER_CATEGORY[axisMember]) categoryByContext.set(id, MEMBER_CATEGORY[axisMember]);
  });

  const pctByCat = {};
  const sharesByCat = {};

  $('in-bse-shp\\:ShareholdingAsAPercentageOfTotalNumberOfShares, ShareholdingAsAPercentageOfTotalNumberOfShares').each((_, el) => {
    const cat = categoryByContext.get($(el).attr('contextRef'));
    if (!cat || pctByCat[cat] !== undefined) return;
    const num = Number($(el).text().trim());
    if (Number.isFinite(num)) pctByCat[cat] = num;
  });

  $('in-bse-shp\\:NumberOfShares, NumberOfShares').each((_, el) => {
    const cat = categoryByContext.get($(el).attr('contextRef'));
    if (!cat || sharesByCat[cat] !== undefined) return;
    const num = Number($(el).text().trim());
    if (Number.isFinite(num)) sharesByCat[cat] = num;
  });

  const ratioScale = (pctByCat.total ?? 1) <= 1.5 ? 100 : 1;
  const promoters = round2((pctByCat.promoters ?? 0) * ratioScale);
  const fiis = round2((pctByCat.fiis ?? 0) * ratioScale);
  const diis = round2((pctByCat.diis ?? 0) * ratioScale);
  const public_holding = round2((pctByCat.public_holding ?? 0) * ratioScale);
  const others = round2((pctByCat.others ?? 0) * ratioScale);

  const sumPct = round2(promoters + fiis + diis + public_holding + others);
  if (sumPct < 99 || sumPct > 101) {
    throw new Error(`${quarter} Reg 31 shareholding sum ${sumPct}% outside 99–101%`);
  }

  const totalShares = sharesByCat.total ?? null;
  if (totalShares && totalShares > 0) {
    const catShares = (sharesByCat.promoters ?? 0) + (sharesByCat.fiis ?? 0) + (sharesByCat.diis ?? 0) +
      (sharesByCat.public_holding ?? 0) + (sharesByCat.others ?? 0);
    if (Math.abs(catShares - totalShares) / totalShares > 0.005) {
      throw new Error(`${quarter} Reg 31 shareholding denominator mismatch: categories=${catShares}, total=${totalShares}`);
    }
  }

  return {
    symbol: symbol || expectedSymbol,
    periodEnd,
    quarter,
    promoters,
    fiis,
    diis,
    public_holding,
    others,
    totalShares,
    sourceSha256: createHash('sha256').update(xml).digest('hex'),
  };
}

export async function discoverNseShareholdingXbrl(symbol, { fetcher = fetch } = {}) {
  if (!/^[A-Z0-9&.-]+$/i.test(symbol || '')) throw new Error(`Invalid NSE symbol: ${symbol}`);
  const url = `${SHP_API_URL}?index=equities&symbol=${encodeURIComponent(symbol.toUpperCase())}`;
  const res = await fetchWithTimeout(fetcher, url, { headers: { ...HEADERS, Accept: 'application/json' } });
  if (!res.ok) throw new Error(`NSE SHP master HTTP ${res.status}`);
  const data = await res.json();
  if (!Array.isArray(data)) throw new Error('NSE SHP master returned non-array payload');

  const byQuarter = new Map();
  for (const row of data) {
    if (String(row?.symbol || '').toUpperCase() !== symbol.toUpperCase()) continue;
    const xbrlUrl = officialXbrlUrl(row.xbrl);
    const periodEnd = parseNseDate(row.date);
    const quarter = quarterLabelFromPeriodEnd(periodEnd);
    if (!xbrlUrl || !periodEnd || !quarter) continue;
    const candidate = {
      symbol: symbol.toUpperCase(),
      periodEnd,
      quarter,
      broadcastDate: row.broadcastDate || null,
      xbrlUrl,
    };
    const prev = byQuarter.get(periodEnd);
    if (!prev || String(candidate.broadcastDate || '').localeCompare(String(prev.broadcastDate || '')) > 0) {
      byQuarter.set(periodEnd, candidate);
    }
  }
  return [...byQuarter.values()].sort((a, b) => b.periodEnd.localeCompare(a.periodEnd));
}

export async function fetchNseReg31Shareholding(symbol, { fetcher = fetch, limit = 6 } = {}) {
  const discovered = await discoverNseShareholdingXbrl(symbol, { fetcher });
  const rows = [];
  for (const item of discovered.slice(0, limit)) {
    const res = await fetchWithTimeout(fetcher, item.xbrlUrl, { headers: HEADERS });
    if (!res.ok) throw new Error(`NSE SHP XBRL HTTP ${res.status} (${item.xbrlUrl})`);
    const xml = await res.text();
    const parsed = parseReg31ShareholdingXbrl(xml, { expectedSymbol: symbol });
    rows.push({
      ...parsed,
      sourceUrl: item.xbrlUrl,
      broadcastDate: item.broadcastDate,
    });
  }
  return { rows, source: 'OFFICIAL_EXCHANGE_REG31' };
}
