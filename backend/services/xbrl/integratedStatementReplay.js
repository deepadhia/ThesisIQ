import * as cheerio from 'cheerio';
import { parseXbrlFactLedger } from '../xbrl-fact-ledger.service.js';
import { parseContexts } from './contextParser.js';

const CRORE = 10_000_000;
// 2: other income and total income read beside revenue.
// 3: operating EBITDA excluding other income read from PBT before exceptional items + finance costs + depreciation - other income.
export const REPLAY_VERSION = 3;
const fiscalStart = end => (Number(end.slice(5, 7)) < 4 ? Number(end.slice(0, 4)) - 1 : Number(end.slice(0, 4))) + '-04-01';

function hasInrUnit(xml) {
  const $ = cheerio.load(xml, { xmlMode: true });
  const units = $('*').filter((_, node) => node.name.split(':').at(-1) === 'unit' && node.attribs?.id === 'INR');
  if (units.length !== 1) return false;
  const parts = units.children();
  if (parts.length !== 1 || parts[0].name.split(':').at(-1) !== 'measure') return false;
  const match = /^([\w.-]+):INR$/.exec(parts.text().trim());
  if (!match) return false;
  for (let node = parts[0]; node; node = node.parent) {
    const namespace = node.attribs?.[`xmlns:${match[1]}`];
    if (namespace) return namespace === 'http://www.xbrl.org/2003/iso4217';
  }
  return false;
}

function readRevenueAndProfit(facts, contextRef) {
  const contextFacts = facts.filter(fact => fact.contextRef === contextRef && fact.unitRef === 'INR' &&
    /^[+-]?\d+(?:\.\d+)?$/.test(fact.rawValue) && Number.isFinite(fact.numericValue));
  const read = concept => {
    const matches = contextFacts.filter(fact => fact.concept.toLowerCase() === concept);
    if (new Set(matches.map(fact => fact.numericValue)).size > 1) throw new Error('Conflicting ' + concept + ' facts in ' + contextRef);
    return matches[0] || null;
  };
  const revenue = read('revenuefromoperations');
  const group = read('profitlossforperiod');
  const owners = read('profitorlossattributabletoownersofparent');
  const minority = read('profitorlossattributabletononcontrollinginterests');
  const inCrores = fact => fact ? fact.numericValue / CRORE : null;
  // Total income = revenue from operations + other income. A company may guide on either; both are kept, and only when the three
  // filed figures add up (rounding allowed for), so a target is judged on the measure management named.
  const otherIncome = read('otherincome');
  const totalIncome = read('income');
  const roundingOf = facts => facts.reduce((total, fact) => {
    const decimals = Number(fact?.decimals ?? 'INF');
    return total + (Number.isInteger(decimals) && decimals >= -7 && decimals <= 7 ? 0.5 * 10 ** -decimals : 0);
  }, 0);
  const incomeAddsUp = revenue && otherIncome && totalIncome &&
    Math.abs(revenue.numericValue + otherIncome.numericValue - totalIncome.numericValue) <= Math.max(1000, roundingOf([revenue, otherIncome, totalIncome]));
  const pbt = read('profitbeforeexceptionalitemsandtax') || read('profitbeforetax');
  const depreciation = read('depreciationdepletionandamortisationexpense');
  const financeCosts = read('financecosts');
  const ebitdaCr = incomeAddsUp && pbt && depreciation
    ? (pbt.numericValue + (financeCosts ? financeCosts.numericValue : 0) + depreciation.numericValue - otherIncome.numericValue) / CRORE
    : null;
  const income = { otherIncomeCr: incomeAddsUp ? inCrores(otherIncome) : null, totalIncomeCr: incomeAddsUp ? inCrores(totalIncome) : null, ebitdaCr };
  if (!owners) return { revenueCr: inCrores(revenue), ...income, groupPatCr: inCrores(group), ownersPatCr: null, ownersPatStatus: 'MISSING' };
  const tolerance = [group, owners, minority].reduce((total, fact) => {
    const decimals = Number(fact?.decimals ?? 'INF');
    return total + (Number.isInteger(decimals) && decimals >= -7 && decimals <= 7 ? 0.5 * 10 ** -decimals : 0);
  }, 0);
  const comparable = group && minority;
  const reconciles = comparable && Math.abs(group.numericValue - owners.numericValue - minority.numericValue) <= tolerance;
  return { revenueCr: inCrores(revenue), ...income, groupPatCr: inCrores(group), ownersPatCr: reconciles ? inCrores(owners) : null,
    reportedOwnersPatCr: inCrores(owners), ownersPatStatus: reconciles ? 'RECONCILED' : comparable ? 'ATTRIBUTION_MISMATCH' : 'UNVERIFIED' };
}

/** Provenance-first replay of NSE's discrete and cumulative financial contexts, without database writes. */
export function replayIntegratedStatement(xml, filing, { alias, bseCode } = {}) {
  const ledger = parseXbrlFactLedger(xml);
  const reportedSymbol = ledger?.entity.symbol;
  // Legacy index entries may show today's ticker while the original XML retains the archived ticker.
  const matchesLegacyAlias = filing.source === 'NSE corporate financial results archive' &&
    Boolean(alias) && reportedSymbol === alias && /^\d{6}$/.test(String(bseCode ?? '')) &&
    String(ledger.entity.scripCode) === String(bseCode);
  if (!ledger?.taxonomy.isValidIndianTaxonomy || (reportedSymbol !== filing.symbol && !matchesLegacyAlias) ||
      ledger.entity.periodEnd !== filing.periodEnd || ledger.entity.currency !== 'INR' ||
      ledger.entity.nature.toLowerCase() !== filing.basis) throw new Error('Filing identity, taxonomy, basis or currency did not match');
  if (!hasInrUnit(xml)) throw new Error('Absolute INR unit was not declared');
  const contexts = parseContexts(xml);
  const one = contexts.OneD;
  const four = contexts.FourD;
  const matchesBasis = context => !context?.hasOtherDimensions &&
    (filing.basis === 'consolidated' ? context?.isConsolidated === true : context?.isStandalone === true);
  const expectedQuarterStart = filing.periodEnd.slice(0, 5) + {
    '03-31': '01-01', '06-30': '04-01', '09-30': '07-01', '12-31': '10-01',
  }[filing.periodEnd.slice(5)];
  if (one?.startDate !== expectedQuarterStart || one.endDate !== filing.periodEnd || one.isSegment || !matchesBasis(one) ||
      ledger.entity.periodStart !== expectedQuarterStart) throw new Error('Discrete quarter context did not match');
  const quarter = readRevenueAndProfit(ledger.facts, 'OneD');
  if (quarter.revenueCr === null || quarter.groupPatCr === null) throw new Error('Quarter revenue or group PAT missing');
  const ytd = four?.startDate === fiscalStart(filing.periodEnd) && four.endDate === filing.periodEnd && !four.isSegment && matchesBasis(four)
    ? readRevenueAndProfit(ledger.facts, 'FourD') : null;
  const priorStart = (Number(one.startDate.slice(0, 4)) - 1) + one.startDate.slice(4);
  const priorEnd = (Number(one.endDate.slice(0, 4)) - 1) + one.endDate.slice(4);
  const priorContexts = Object.entries(contexts).filter(([, context]) => context.startDate === priorStart &&
    context.endDate === priorEnd && !context.isSegment && matchesBasis(context));
  const prior = priorContexts.length === 1 ? readRevenueAndProfit(ledger.facts, priorContexts[0][0]) : null;
  return { ...filing, ...(matchesLegacyAlias && reportedSymbol !== filing.symbol ? { reportedSymbol } : {}),
    contentSha256: ledger.sha256, replayVersion: REPLAY_VERSION, quarter: { start: one.startDate, end: one.endDate, ...quarter },
    priorQuarter: prior && { start: priorStart, end: priorEnd, ...prior },
    ytd: ytd && { start: four.startDate, end: four.endDate, ...ytd } };
}

/** Pick the latest known consolidated revision for each period. Hold ties with different content. */
export function latestConsolidatedRevisions(records, cutoff) {
  const latest = new Map();
  for (const record of records) {
    const { statement } = record;
    const publishedAt = Date.parse(record.published_at);
    const verifiedAt = Date.parse(record.first_verified_at);
    if (!Number.isFinite(cutoff) || !Number.isFinite(publishedAt) || !Number.isFinite(verifiedAt) ||
        publishedAt > cutoff || verifiedAt > cutoff || statement?.basis !== 'consolidated') continue;
    const previous = latest.get(statement.periodEnd);
    if (!previous || publishedAt > previous.publishedAt) {
      latest.set(statement.periodEnd, { record, publishedAt, conflict: false });
    } else if (publishedAt === previous.publishedAt && record.content_sha256 !== previous.record.content_sha256) {
      previous.conflict = true;
    }
  }
  return latest;
}
