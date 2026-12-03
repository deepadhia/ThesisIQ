import { guidanceMeasureMatchesUnit } from './management-guidance-ledger.service.js';

const PERIOD = '(?:Q[1-4]|H[12])\\s*FY\\s*\\d{2,4}';
const number = '(\\d+(?:,\\d+)*(?:\\.\\d+)?)';
const tableHeader = new RegExp('^(' + PERIOD + ')\\s+(' + PERIOD + ')\\s+YoY$', 'i');
const highlights = new RegExp('^(' + PERIOD + ')\\s+Highlights\\s*\\(YoY\\)$', 'i');
const volumeRow = new RegExp(
  '^[-–]?\\s*([^\\d].*?)\\s+' + number + '\\s+' + number + '\\s+(-?[\\d.]+)%\\s+' +
  '(M\\.?\\s*T\\.?|Nos?\\.?|Units)\\s+' + number + '\\s+' + number + '\\s+(-?[\\d.]+)%$', 'i');
const highlightRow = new RegExp(
  '^[•●-]\\s*([^:]+):\\s*(?:(Rs\\.?|INR|₹)\\s*)?' + number + '\\s*(Cr\\.?|crores?|kL|M\\.?T\\.?|tonnes|units|Nos\\.?)$', 'i');
const pageEnd = /^--\s+(\d+)\s+of\s+\d+\s+--$/;
const orderBookPrefix = '^\\s*(?:[•▪●-]\\s*|o\\s+)?((?:Healthy\\s+|Record\\s+|Closing\\s+|Unexecuted\\s+|Consolidated\\s+|Standalone\\s+)*Order\\s*book)';
const orderBookAmount = '(?:approx\\.?\\s+)?(?:Rs\\.?|INR|₹)\\s*' + number + '\\s*(Cr\\.?|crores?|mn|million)\\b';
const datedOrderBook = new RegExp(orderBookPrefix + '\\s+(?:of|stood\\s+at)\\s+' + orderBookAmount +
  '\\s+as\\s+(?:of|on)\\s+(?:(\\d{1,2})(?:st|nd|rd|th)?\\s+([a-z]+)\\s+(\\d{4})|(date)|([a-z]+)\\s+(\\d{1,2}),?\\s+(\\d{4}))\\b', 'i');
const monthlyOrderBook = new RegExp(orderBookPrefix + '\\s*\\(([a-z]+)\\s*[-–]\\s*(\\d{2}|\\d{4})\\)\\s*[-–—:]\\s*' + orderBookAmount, 'i');
const orderBookTable = /^Order Book as (?:on|of) (\d{1,2})(?:st|nd|rd|th)? ([a-z]+) (\d{4}) \(Inclusive of GST\) Order Value \(₹\s*(Mn|Cr)\)$/i;
const orderBookTotal = new RegExp('^Total Outstanding Order Book\\s+' + number + '$', 'i');
const numeric = value => Number(value.replaceAll(',', ''));
const periodLabel = value => value.replace(/\s+/g, '').replace(/FY/i, ' FY').toUpperCase();
const unitFor = value => ({
  MT: 'TONNES', TONNES: 'TONNES', NO: 'COUNT', NOS: 'COUNT', UNITS: 'COUNT',
  CR: 'INR_CRORE', CRORE: 'INR_CRORE', CRORES: 'INR_CRORE', KL: 'KILOLITRES',
})[value.replace(/[.\s]/g, '').toUpperCase()];

function documentPages(text) {
  const pages = [];
  let lines = [];
  for (const line of text.split(/\r?\n/).map(line => line.trim()).filter(Boolean)) {
    const marker = pageEnd.exec(line);
    if (!marker) { lines.push(line); continue; }
    pages.push({ lines, page: Number(marker[1]) });
    lines = [];
  }
  if (lines.length) pages.push({ lines, page: null });
  return pages;
}

function valueVolumeObservations(lines) {
  const title = lines.findIndex(line => /^Product Segment Wise Value and Volume Numbers$/i.test(line));
  if (title < 0) return [];
  const headers = lines.slice(title + 1, title + 10);
  const header = headers.map(line => tableHeader.exec(line)).find(Boolean);
  if (!header || !headers.some(line => /Growth Unit/i.test(line)) ||
      !headers.some(line => /^\(₹\s*Mn\)\s+\(₹\s*Mn\)/i.test(line))) return [];
  const [, current, prior] = header;
  const period = periodLabel(current);
  const priorPeriod = periodLabel(prior);
  const output = [];
  for (const quote of lines.slice(title + 1)) {
    const row = volumeRow.exec(quote);
    if (!row) continue;
    const [, metric, sales, priorSales, salesPct, rawUnit, volume, priorVolume, volumePct] = row;
    output.push({ kind: 'SALES_VALUE', metric, period, priorPeriod, value: numeric(sales),
      priorValue: numeric(priorSales), yoyPct: Number(salesPct), unit: 'INR_MILLION', quote });
    output.push({ kind: 'PHYSICAL_VOLUME', metric, period, priorPeriod, value: numeric(volume),
      priorValue: numeric(priorVolume), yoyPct: Number(volumePct), unit: unitFor(rawUnit), quote });
  }
  return output;
}

function highlightObservations(lines) {
  const output = [];
  let period = null;
  for (const quote of lines) {
    const heading = highlights.exec(quote);
    if (heading) { period = periodLabel(heading[1]); continue; }
    if (!/^[•●-]\s/.test(quote)) period = null;
    if (!period) continue;
    const row = highlightRow.exec(quote);
    if (!row) continue;
    const [, metric, currency, rawValue, rawUnit] = row;
    if (/\b(?:expected|target|forecast|guidance|projected|planning|planned|potential|order|backlog|pipeline|additional)\b/i.test(metric)) continue;
    const unit = unitFor(rawUnit);
    const kind = unit === 'INR_CRORE' && currency && /^.+\s(?:Revenue|Sales|Exports)$/i.test(metric)
      ? 'OPERATING_REVENUE'
      : !currency && unit !== 'INR_CRORE' && /\bCapacity$/i.test(metric) ? 'CAPACITY'
        : !currency && unit !== 'INR_CRORE' && /\bVolume$/i.test(metric) ? 'PHYSICAL_VOLUME' : null;
    if (kind) output.push({ metric, kind, period, value: numeric(rawValue), unit, quote });
  }
  return output;
}

function calendarPeriod(day, month, year) {
  const monthNumber = month && ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']
    .indexOf(month.slice(0, 3).toLowerCase()) + 1;
  if (!monthNumber) return null;
  const monthPeriod = (year.length === 2 ? '20' + year : year) + '-' + String(monthNumber).padStart(2, '0');
  if (!day) return monthPeriod;
  const isoDay = monthPeriod + '-' + day.padStart(2, '0');
  const parsedDay = new Date(isoDay);
  return Number.isFinite(parsedDay.getTime()) && parsedDay.toISOString().startsWith(isoDay) ? isoDay : null;
}

function orderBookObservations(lines, filingDate) {
  const output = [];
  for (const quote of lines) {
    const dated = datedOrderBook.exec(quote);
    const monthly = monthlyOrderBook.exec(quote);
    if (!dated && !monthly) continue;
    const [, label, value, currencyUnit, dayFirst, monthSecond, yearLast, asDisclosed, monthFirst, daySecond, monthFirstYear] = dated ||
      [null, monthly[1], monthly[4], monthly[5], null, monthly[2], monthly[3]];
    const day = dayFirst ?? daySecond;
    const month = monthSecond ?? monthFirst;
    const year = yearLast ?? monthFirstYear;
    const disclosedAt = filingDate ? new Date(filingDate) : null;
    const period = asDisclosed ? (Number.isFinite(disclosedAt?.getTime()) ?
      'As disclosed ' + disclosedAt.toLocaleDateString('sv-SE', { timeZone: 'Asia/Kolkata' }) : null) :
      calendarPeriod(day, month, year);
    if (!period) continue;
    const unit = /^(?:mn|million)$/i.test(currencyUnit) ? 'INR_MILLION' : 'INR_CRORE';
    const scope = /\b(Consolidated|Standalone)\b/i.exec(label)?.[1].toLowerCase();
    const metric = scope ? scope[0].toUpperCase() + scope.slice(1) + ' order book' : 'Order book';
    output.push({ kind: 'ORDER_BOOK', metric, period, value: numeric(value), unit, quote });
  }
  const headers = lines.map((line, index) => ({ match: orderBookTable.exec(line), index })).filter(row => row.match);
  if (headers.length === 1) {
    const [{ match: [, day, month, year, rawUnit], index }] = headers;
    const totals = lines.slice(index + 1, index + 24).filter(line => orderBookTotal.test(line));
    const period = calendarPeriod(day, month, year);
    if (period && totals.length === 1) {
      const value = numeric(orderBookTotal.exec(totals[0])[1]);
      output.push({ kind: 'ORDER_BOOK', metric: 'Outstanding order book', period, value,
        unit: /^mn$/i.test(rawUnit) ? 'INR_MILLION' : 'INR_CRORE', taxBasis: 'GST_INCLUSIVE',
        quote: lines[index] + '\n' + totals[0] });
    }
  }
  return output;
}

/** Extract supported, explicit layouts. Unsupported and ambiguous text is left for review. */
export function extractOperatingObservations(text, { filingDate } = {}) {
  return documentPages(text).flatMap(({ lines, page }) =>
    [...valueVolumeObservations(lines), ...highlightObservations(lines), ...orderBookObservations(lines, filingDate)]
      .map(row => ({ ...row, page })));
}

/** Keep explicit commercial stages and the issuer's wording. A pipeline exclusion does not say there are no orders. */
export function extractCommercialDevelopments(text) {
  const rows = [];
  for (const { lines, page } of documentPages(text)) {
    const passage = lines.join(' ');
    for (const match of passage.matchAll(/\b(?:execution|fulfilment|fulfillment) of\b[^!?;]{0,165}?\b(?:mandate|contract|order|agreement)\b[^!?;]{0,48}?\b(?:is now in (?:regular )?commercial supply|is underway|has commenced)\b\.?|\b(?:but )?we do not (?:treat|count|include) (?:the )?(?:entire |whole )?pipeline (?:as|in|in the) (?:an? |our )?order book\b\.?/gi)) {
      const quote = match[0].trim();
      if (!quote.endsWith('.') && /^\s*\?/.test(passage.slice(match.index + match[0].length))) continue;
      const stage = /\bwe do not\b/i.test(quote) ? 'PIPELINE_DISCLOSURE' : 'IN_EXECUTION';
      if (!rows.some(row => row.stage === stage && row.quote.toLowerCase() === quote.toLowerCase())) rows.push({ stage, quote, page });
      if (rows.length >= 4) return rows;
    }
  }
  return rows;
}

export const commercialStageLabel = stage => stage === 'IN_EXECUTION' ? 'In execution' : 'Pipeline disclosure';

function deduplicateObservations(observations) {
  const groups = new Map();
  for (const row of observations) {
    const key = [row.metric.toLowerCase(), row.kind, row.period, row.unit, row.taxBasis].join('|');
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  const clean = [];
  let conflicts = 0;
  for (const rows of groups.values()) {
    if (new Set(rows.map(row => row.value)).size > 1 ||
        new Set(rows.map(row => row.yoyPct).filter(Number.isFinite)).size > 1) { conflicts++; continue; }
    clean.push(rows.find(row => Number.isFinite(row.yoyPct)) || rows[0]);
  }
  return { observations: clean, conflicts };
}

/** These quotes were grounded during discovery. Their interpretation and comparability still need review. */
function guidanceLeads(documents) {
  const leads = new Map();
  for (const doc of documents) {
    if (!['CALL', 'DECK'].includes(doc.doc_kind) || !['COMPLETE', 'INCOMPLETE'].includes(doc.status) ||
        !/^https:\/\//i.test(doc.source_url || '') || !Array.isArray(doc.claims)) continue;
    for (const claim of doc.claims) {
      if (!['MANAGEMENT', 'ISSUER'].includes(claim.speakerRole) || !claim.sourceQuote ||
          ![claim.targetLow, claim.targetHigh].some(Number.isFinite) ||
          !guidanceMeasureMatchesUnit(claim.metricKey, claim.unit)) continue;
      if (!isOperatingGuidanceMetric(claim.metricKey, claim.accountingScope, claim.businessScope)) continue;
      const key = [claim.metricKey, claim.businessScope, claim.accountingScope, claim.targetPeriod, claim.unit,
        claim.targetLow, claim.targetHigh, claim.comparison, claim.modality].join('|').toLowerCase();
      leads.set(key, { ...claim, sourceUrl: doc.source_url, filingDate: doc.filing_date,
        sourceReadStatus: doc.status, status: 'NEEDS_REVIEW' });
    }
  }
  return [...leads.values()].reverse();
}

export function isOperatingGuidanceMetric(metric, scope, businessScope) {
  const namedBusiness = scope === 'SEGMENT' || (scope === 'UNRESOLVED' && typeof businessScope === 'string' &&
    !/^(?:all|unknown|unresolved|company(?:[-_ ]wide)?|group|overall|consolidated)?$/i.test(businessScope.trim()));
  return /volume|mix|order|capacity|backlog|capex|utili[sz]ation|roce/i.test(metric || '') ||
    (namedBusiness && /revenue|sales|profit|ebitda|margin|eps/i.test(metric || ''));
}

export function operatingInsightRows(tickers, observations, history) {
  return tickers.map(ticker => ({
    ticker,
    ...deduplicateObservations(observations.filter(row => row.ticker === ticker)),
    leads: guidanceLeads(history.filter(doc => doc.ticker === ticker)),
  }));
}
