/**
 * Guidance fulfilment and outlook board. Statement figures are the hand-checked SHAKTIPUMP Q2 FY27 statement already used in
 * guidance-pacing.test.js: H1 revenue 1,604.70 vs 1,288.85 (+24.51%), FY26 revenue 2,697.61 (H2 FY26 1,408.76),
 * H1 EBITDA margin 9.15%. Guide sentences are synthetic but phrased like the stored call/deck bullets that exposed each rule.
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { auditLegacyPacingRow, bulletToGuide, bulletToGuides, buildGuidanceFulfilment, claimGrowthGuides, forwardGrowthGuides, ledgerClaimToGuide,
  loadGuidanceFulfilmentInputs, normaliseGuidanceText, sortByVerdict, xbrlRecordsToYtdFin } from '../services/guidance-fulfilment.service.js';
import { computeGuidancePacing, paceStructuredGuide } from '../services/guidance-pacing.service.js';

const fin = {
  quarterEnded: '2026-09-30', ytdMonths: 6, statementScope: 'CONSOLIDATED',
  ytdRevenue: 1604.7, ytdRevenuePrior: 1288.85, fyPriorRevenue: 2697.61, ytdRevenueYoYGrowthPct: 24.51,
  ytdEbitda: 146.89, ytdEbitdaPrior: 279.52, fyPriorEbitda: 421.7, ytdEbitdaMarginPct: 9.15, ytdEbitdaMarginPriorPct: 21.69, ebitdaMarginPct: 7.5,
  ytdPat: 90.1, ytdPatPrior: 187.54, fyPriorPat: 257.58, ytdPatYoYGrowthPct: -51.96
};
const AS_OF = '2026-12-01T00:00:00.000Z';
const call = (annualGuidance = [], guidanceChanges = [], extra = {}) => ({ id: '11111111-1111-4111-8111-111111111111', filingDate: '2026-11-05T10:00:00.000Z',
  url: 'https://example.test/call.pdf', kind: 'CONCALL', annualGuidance, guidanceChanges, ...extra });
const claim = (extra = {}) => ({ id: '22222222-2222-4222-8222-222222222222', source_announcement_id: '33333333-3333-4333-8333-333333333333',
  source_url: 'https://example.test/deck.pdf', source_quote: 'we expect revenue growth of 20% to 25% for the company', metric_key: 'REVENUE_GROWTH', business_scope: 'COMPANY',
  accounting_scope: 'CONSOLIDATED', target_period: 'FY27', unit: 'PCT', target_low: 20, target_high: 25, modality: 'FIRM', review_status: 'REVIEWED', ...extra });

describe('a grounded call bullet becomes a paceable full-year guide only when its period is stated', () => {
  it('paces "Full-year revenue growth: 20-25% for FY 27" against H1 (+24.5%): AHEAD, sourced to the filing', () => {
    const r = buildGuidanceFulfilment({ ticker: 'AAA', fin, filings: [call(['Full-year revenue growth: 20-25% for FY 27'])], asOf: AS_OF });
    expect(r.items).toHaveLength(1);
    expect(r.items[0]).toMatchObject({ kind: 'REVENUE_GROWTH', status: 'AHEAD', fy: 'FY27' });
    expect(r.items[0].source).toMatchObject({ tier: 'FILING_HIGHLIGHT', url: 'https://example.test/call.pdf' });
    expect(r.items[0].requiredLowPct).toBeCloseTo(15.88, 1);
    expect(r.fulfilment).toBe('AHEAD');
  });

  it('a revision "12-14% -> 20-25% (raised)" contributes the guide in force and the RAISED direction', () => {
    const filing = call([], ['Full-year revenue growth: 12-14% -> 20-25% (raised), due to H1 performance']);
    const g = bulletToGuide(filing.guidanceChanges[0], { filing, index: 0, list: 'guidance_changes' });
    expect(g).toMatchObject({ statement: 'Full year revenue growth: 20-25%', direction: 'RAISED' });
    const r = buildGuidanceFulfilment({ ticker: 'AAA', fin, filings: [filing], asOf: AS_OF });
    expect(r.items[0].guidedText).toMatch(/20.25% growth/);
    expect(r.outlook).toBe('RAISED');
    expect(r.verdict).toBe('FULFILLING_AND_PROMISING');
  });

  it('typographic dashes and a spaced "top line" are normalised before the shared patterns run', () => {
    expect(normaliseGuidanceText('FY27 top line growth 29–30%')).toBe('FY27 topline growth 29-30%');
    const r = buildGuidanceFulfilment({ ticker: 'AAA', fin, filings: [call(['FY27 EBITDA margin: 8–9% for the full year'])], asOf: AS_OF });
    expect(r.items[0]).toMatchObject({ kind: 'EBITDA_MARGIN', status: 'AHEAD' });
  });

  it('is not paced: an unstated period, a quarter figure, a blended two-year figure, volume growth', () => {
    const r = buildGuidanceFulfilment({ ticker: 'AAA', fin, asOf: AS_OF, filings: [call([
      'Revenue growth: 15% (at worst 13% to 14%)',
      'Q3 FY27 revenue: INR 700 crore',
      'company: FY27-FY28 blended EBITDA margin expected around 20-21%',
      'Volume growth for the year: around 15%'
    ])] });
    expect(r.items).toEqual([]);
    expect(r.fulfilment).toBe('NO_SOURCE_LINKED_GUIDE');
    expect(r.growthGuides).toEqual([]);
    expect(r.verdict).toBe('NO_TRACKABLE_GUIDANCE');
  });

  it('a filing older than the look-back window is not the guide in force', () => {
    const old = call(['Full-year revenue growth: 35-40% for FY 27'], [], { filingDate: '2026-03-01T10:00:00.000Z' });
    expect(buildGuidanceFulfilment({ ticker: 'AAA', fin, filings: [old], asOf: AS_OF }).items).toEqual([]);
  });
});

describe('compound bullets found on the live board', () => {
  it('"FY27 growth guidance: 20%-25% growth and EBITDA margin between 10%-11%" paces the MARGIN at 10-11%, never at 20%', () => {
    // live shape: the first figure (20%) was read as the margin guide and showed AHEAD against a 35-40% guided margin
    const r = buildGuidanceFulfilment({ ticker: 'AAA', fin, asOf: AS_OF,
      filings: [call(['FY27 growth guidance: 20%-25% growth and EBITDA margin between 10%-11%.'])] });
    expect(r.items).toHaveLength(1);
    expect(r.items[0]).toMatchObject({ kind: 'EBITDA_MARGIN', status: 'STRETCH' });
    expect(r.items[0].guidedText).toMatch(/^10.11%$/);
    // growth with no metric named is outlook context only, never paced as revenue
    expect(r.growthGuides).toEqual([expect.objectContaining({ fy: 'FY27', lo: 20, hi: 25, subject: 'UNSPECIFIED' })]);
  });

  it('a single range, or "at worst" wording, is not split into two clauses', () => {
    const filing = call();
    expect(bulletToGuides('Revenue growth: 15% (at worst 13% to 14%)', { filing, index: 0, list: 'annual_guidance' })).toHaveLength(1);
    expect(bulletToGuides('FY27 revenue growth: 20-25%', { filing, index: 0, list: 'annual_guidance' })).toHaveLength(1);
  });

  it('the same growth guide repeated in a change bullet and a guidance bullet is listed once', () => {
    const r = buildGuidanceFulfilment({ ticker: 'AAA', fin: null, asOf: AS_OF, filings: [call(['Full-year revenue growth: 20-25% for FY 27'],
      ['Full-year revenue growth: 12-14% -> 20-25% (raised), due to H1 performance'])] });
    expect(r.growthGuides).toHaveLength(1);
  });

  it('a legacy row is re-checked with its guided value, so a real guide is not flagged as rejected', () => {
    const flags = auditLegacyPacingRow({ kind: 'REVENUE_GROWTH', status: 'BEHIND', fiscal_year: 'FY27', guided_text: '15% growth',
      statement: 'Mid double-digit consolidated revenue growth (~15%) for FY27' }, { fin });
    expect(flags).not.toContain('REJECTED_BY_CURRENT_GUARDS');
    const r = buildGuidanceFulfilment({ ticker: 'AAA', fin, asOf: AS_OF, legacyPacing: [{ kind: 'REVENUE_GROWTH', fiscal_year: 'FY27', as_of: '2026-09-30',
      status: 'BEHIND', guided_text: '15% growth', statement: 'Mid double-digit consolidated revenue growth (~15%) for FY27' }] });
    expect(r.legacy[0].usableAsLead).toBe(true);
    expect(r.verdict).toBe('NO_TRACKABLE_GUIDANCE');
  });
});

describe('EBITDA growth guidance', () => {
  it('"EBITDA growth for the year: around 15%" is paced on H1 EBITDA (146.89 vs 279.52 = -47.4%): BEHIND, with the basis and period inference named', () => {
    const r = buildGuidanceFulfilment({ ticker: 'AAA', fin, asOf: AS_OF, filings: [call(['EBITDA growth for the year: a similar growth to volume growth around 15%'])] });
    expect(r.items).toHaveLength(1);
    expect(r.items[0]).toMatchObject({ kind: 'EBITDA_GROWTH', status: 'BEHIND', flags: ['PERIOD_FROM_RELATIVE_WORDING'] });
    expect(r.items[0].ytdGrowthPct).toBeCloseTo(-47.45, 1);
    expect(r.items[0].line).toMatch(/EBITDA excl\. other income/);
  });

  it('an EBITDA margin bullet or a segment EBITDA growth is not EBITDA growth guidance', () => {
    const r = buildGuidanceFulfilment({ ticker: 'AAA', fin, asOf: AS_OF, filings: [call(['EBITDA growth guidance: margin of 12% for the year', 'Subsidiary EBITDA growth of 30% for the year'])] });
    expect(r.items.filter(i => i.kind === 'EBITDA_GROWTH')).toEqual([]);
  });

  it('never paces EBITDA growth on contradictory columns (live: prior-year H1 EBITDA 946 Cr above the full prior year 733 Cr)', () => {
    const misread = { ...fin, ytdRevenue: 2411.21, ytdRevenuePrior: 2182.37, fyPriorRevenue: 4457.37, ytdEbitda: 350.99, ytdEbitdaPrior: 946.16, fyPriorEbitda: 732.94 };
    expect(paceStructuredGuide({ kind: 'EBITDA_GROWTH', lo: 15, fy: 'FY27', fin: misread })).toBeNull();
    // a half-year margin far from the same year's full-year margin is also a misread (43% vs 16%), even below the full year
    expect(paceStructuredGuide({ kind: 'EBITDA_GROWTH', lo: 15, fy: 'FY27', fin: { ...misread, ytdEbitdaPrior: 700 } })).toBeNull();
  });

  it('paceStructuredGuide refuses EBITDA growth for another fiscal year', () => {
    expect(paceStructuredGuide({ kind: 'EBITDA_GROWTH', lo: 15, fy: 'FY28', fin })).toBeNull();
  });
});

describe('fulfilment and outlook verdicts', () => {
  it('revenue ahead but margin far below the guided band is PARTLY_FULFILLING, never simply fulfilling', () => {
    const r = buildGuidanceFulfilment({ ticker: 'AAA', fin, asOf: AS_OF,
      filings: [call(['Full-year revenue growth: 20-25% for FY 27', 'EBITDA margin for FY27: 12-13%'])] });
    expect(r.items.map(i => `${i.kind}:${i.status}`).sort()).toEqual(['EBITDA_MARGIN:BEHIND', 'REVENUE_GROWTH:AHEAD']);
    expect(r.fulfilment).toBe('MIXED');
    expect(r.verdict).toBe('PARTLY_FULFILLING');
  });

  it('a guidance cut makes the share AT_RISK even when the year to date is on track', () => {
    const r = buildGuidanceFulfilment({ ticker: 'AAA', fin, asOf: AS_OF, filings: [call(['Full-year revenue growth: 20-25% for FY 27'],
      ['FY27 EBITDA margin guidance: 12-13% -> 10-11% (cut), weaker mix'])] });
    expect(r.outlook).toBe('CUT');
    expect(r.verdict).toBe('AT_RISK');
  });

  it('a raise and a cut in the same period are a MIXED_REVISION; the same sentence repeated in the deck counts once', () => {
    const changes = ['Revenue outlook for FY27: 1.5x -> 1.2x (cut), macro', 'EBITDA margin guidance: 27-28% -> 29-30% (raised), mix'];
    const r = buildGuidanceFulfilment({ ticker: 'AAA', fin: null, asOf: AS_OF,
      filings: [call([], changes), call([], changes, { id: '44444444-4444-4444-8444-444444444444', kind: 'DECK' })] });
    expect(r.revisions).toHaveLength(2);
    expect(r.outlook).toBe('MIXED_REVISION');
    expect(r.verdict).toBe('PROMISING_NOT_YET_PROVEN');
  });

  it('a strong company-wide growth guide without a year-to-date statement is promising but not yet proven', () => {
    const r = buildGuidanceFulfilment({ ticker: 'AAA', fin: null, asOf: AS_OF, filings: [call(['FY27 growth guidance: 20%-25% revenue growth and EBITDA margin between 35%-40%.'])] });
    expect(r.growthGuides[0]).toMatchObject({ fy: 'FY27', lo: 20, hi: 25, subject: 'REVENUE' });
    expect(r.outlook).toBe('STRONG_GROWTH_GUIDE');
    expect(r.verdict).toBe('PROMISING_NOT_YET_PROVEN');
  });

  it('segment, subsidiary, industry and multi-year figures are not company growth guidance', () => {
    const filing = call(['Packaging segment growth: 11% to 13% for the full year', 'Subsidiary revenue growth of 40% in FY27',
      'Expected growth in FY27 for the industry: 12% - 13%', 'Revenue CAGR of 20% over the next three years']);
    const guides = filing.annualGuidance.map((t, i) => bulletToGuide(t, { filing, index: i, list: 'annual_guidance' }));
    expect(forwardGrowthGuides(guides, { currentFy: 'FY27' })).toEqual([]);
  });

  it('"next year" growth resolves to the following fiscal year and still counts as forward guidance', () => {
    const filing = call(['Next year: 25%-30% revenue growth and maintain an EBITDA of 35%-40%.']);
    const guides = [bulletToGuide(filing.annualGuidance[0], { filing, index: 0, list: 'annual_guidance' })];
    expect(forwardGrowthGuides(guides, { currentFy: 'FY27' })[0]).toMatchObject({ fy: 'FY28', lo: 25, hi: 30 });
  });

  it('orders the board: fulfilling-and-promising first, no trackable guidance last', () => {
    const rows = sortByVerdict([{ ticker: 'C', verdict: 'NO_TRACKABLE_GUIDANCE' }, { ticker: 'B', verdict: 'AT_RISK' }, { ticker: 'A', verdict: 'FULFILLING_AND_PROMISING' }]);
    expect(rows.map(r => r.ticker)).toEqual(['A', 'B', 'C']);
  });
});

describe('source-linked ledger claims', () => {
  it('a reviewed firm company-wide claim outranks a call bullet of the same metric', () => {
    const r = buildGuidanceFulfilment({ ticker: 'AAA', fin, asOf: AS_OF, claims: [claim({ target_low: 35, target_high: 40 })],
      filings: [call(['Full-year revenue growth: 20-25% for FY 27'])] });
    expect(r.items).toHaveLength(1);
    expect(r.items[0]).toMatchObject({ status: 'BEHIND', source: { tier: 'REVIEWED_LEDGER' } });
  });

  it('aspirational, segment, undated, volume and rejected claims are skipped with a reason', () => {
    expect(ledgerClaimToGuide(claim({ modality: 'ASPIRATIONAL' }))).toEqual({ skip: 'NOT_FIRM' });
    expect(ledgerClaimToGuide(claim({ accounting_scope: 'SEGMENT' }))).toEqual({ skip: 'SCOPE_NOT_COMPANY' });
    expect(ledgerClaimToGuide(claim({ business_scope: 'PE_PIPES' }))).toEqual({ skip: 'BUSINESS_SCOPE_NOT_COMPANY_WIDE' });
    expect(ledgerClaimToGuide(claim({ target_period: 'UNRESOLVED' }))).toEqual({ skip: 'PERIOD_NOT_A_SINGLE_FISCAL_YEAR' });
    expect(ledgerClaimToGuide(claim({ metric_key: 'COMPOSITES_VOLUME_GROWTH' }))).toEqual({ skip: 'METRIC_NOT_PACEABLE' });
    expect(ledgerClaimToGuide(claim({ review_status: 'REJECTED' }))).toEqual({ skip: 'REJECTED_IN_REVIEW' });
  });

  it('an unimported discovery claim is paced as DISCOVERED_CANDIDATE: above a call bullet, below any ledger claim', () => {
    const discovered = [{ ...claim({ review_status: undefined, target_low: 35, target_high: 40 }) }];
    const overBullet = buildGuidanceFulfilment({ ticker: 'AAA', fin, asOf: AS_OF, discovered, filings: [call(['Full-year revenue growth: 20-25% for FY 27'])] });
    expect(overBullet.items[0]).toMatchObject({ status: 'BEHIND', source: { tier: 'DISCOVERED_CANDIDATE' } });
    const underLedger = buildGuidanceFulfilment({ ticker: 'AAA', fin, asOf: AS_OF, discovered, claims: [claim({ review_status: 'CANDIDATE' })] });
    expect(underLedger.items[0].source.tier).toBe('LEDGER_CANDIDATE');
  });

  it('an unreviewed claim may infer company scope and the current year, with flags; a reviewed claim may not', () => {
    // live shape: extractor output for a company-wide full-year revenue growth answer
    const live = { metricKey: 'revenueGrowth', businessScope: 'overall', accountingScope: 'UNRESOLVED', targetPeriod: 'FY27', unit: 'percent',
      targetLow: 20, targetHigh: 25, modality: 'FIRM', sourceQuote: 'for the full year, we should be anywhere between a 20-25% growth on a full-year basis on the revenue', tier: 'DISCOVERED_CANDIDATE' };
    expect(ledgerClaimToGuide(live, { currentFy: 'FY27' })).toMatchObject({ kind: 'REVENUE_GROWTH', fy: 'FY27', lo: 20, hi: 25, flags: ['SCOPE_INFERRED'] });
    const yearEnd = { ...live, metricKey: 'Revenue', unit: 'INR Crores', targetLow: 1300, targetHigh: 1350, businessScope: 'UNRESOLVED', targetPeriod: 'Year end',
      sourceQuote: 'we are going to be INR1,300-INR1,350 the year end' };
    expect(ledgerClaimToGuide(yearEnd, { currentFy: 'FY27' })).toMatchObject({ kind: 'REVENUE_ABS', fy: 'FY27', flags: ['SCOPE_INFERRED', 'PERIOD_FROM_RELATIVE_WORDING'] });
    expect(ledgerClaimToGuide({ ...live, sourceQuote: 'the JV revenue growth for the full year should be 20-25%' }, { currentFy: 'FY27' })).toEqual({ skip: 'SCOPE_NOT_COMPANY' });
    const { tier, ...reviewed } = live;
    expect(tier).toBe('DISCOVERED_CANDIDATE');
    expect(ledgerClaimToGuide({ ...reviewed, review_status: 'REVIEWED' }, { currentFy: 'FY27' })).toEqual({ skip: 'SCOPE_NOT_COMPANY' });
    expect(ledgerClaimToGuide({ ...reviewed, review_status: 'REVIEWED', accountingScope: 'CONSOLIDATED', businessScope: 'COMPANY', targetPeriod: 'Year end' }, { currentFy: 'FY27' }))
      .toEqual({ skip: 'PERIOD_NOT_A_SINGLE_FISCAL_YEAR' });
  });

  it('an unreviewed claim counts only when the quote itself names the metric (live: "EBITDA guidance ... 15% to 20%" labelled a margin)', () => {
    const live = { metricKey: 'EBITDA_margin', businessScope: 'overall', accountingScope: 'UNRESOLVED', targetPeriod: 'FY26', unit: 'percent',
      targetLow: 15, targetHigh: 20, modality: 'FIRM', tier: 'DISCOVERED_CANDIDATE', sourceQuote: 'but EBITDA guidance is like between 15% to 20% for the full year.' };
    expect(ledgerClaimToGuide(live, { currentFy: 'FY26' })).toEqual({ skip: 'QUOTE_DOES_NOT_STATE_THE_METRIC' });
    expect(ledgerClaimToGuide({ ...live, metricConfirmedInContext: true }, { currentFy: 'FY26' })).toMatchObject({ kind: 'EBITDA_MARGIN' });
    expect(ledgerClaimToGuide({ ...live, sourceQuote: 'we will keep the EBITDA margin between 15% to 20% for the full year.' }, { currentFy: 'FY26' }))
      .toMatchObject({ kind: 'EBITDA_MARGIN' });
  });

  it('resolves single-year Indian FY notation (FY 2024-25, FY2026-27, FY 25-26), CURRENT_FY, and unreviewed next year while still rejecting multi-year ranges', () => {
    const unreviewed = {
      metricKey: 'REVENUE_GROWTH', businessScope: 'CONSOLIDATED', accountingScope: 'CONSOLIDATED',
      unit: 'PERCENT', targetLow: 20, targetHigh: 22, modality: 'FIRM', tier: 'DISCOVERED_CANDIDATE',
      sourceQuote: 'We expect consolidated revenue growth of 20% to 22% for the year.'
    };
    expect(ledgerClaimToGuide({ ...unreviewed, targetPeriod: 'FY 2024-25' })).toMatchObject({ fy: 'FY25' });
    expect(ledgerClaimToGuide({ ...unreviewed, targetPeriod: 'FY2026-27' })).toMatchObject({ fy: 'FY27' });
    expect(ledgerClaimToGuide({ ...unreviewed, targetPeriod: "FY '25-'26" })).toMatchObject({ fy: 'FY26' });
    expect(ledgerClaimToGuide({ ...unreviewed, targetPeriod: 'CURRENT_FY' }, { currentFy: 'FY27' })).toMatchObject({
      fy: 'FY27', flags: ['PERIOD_FROM_RELATIVE_WORDING']
    });
    expect(ledgerClaimToGuide({ ...unreviewed, targetPeriod: 'NEXT_YEAR' }, { currentFy: 'FY26' })).toMatchObject({
      fy: 'FY27', flags: ['PERIOD_FROM_RELATIVE_WORDING']
    });

    // Multi-year spans and reviewed relative wording remain rejected
    expect(ledgerClaimToGuide({ ...unreviewed, targetPeriod: 'FY26-FY28' })).toEqual({ skip: 'PERIOD_NOT_A_SINGLE_FISCAL_YEAR' });
    expect(ledgerClaimToGuide({ ...unreviewed, targetPeriod: 'FY26-28' })).toEqual({ skip: 'PERIOD_NOT_A_SINGLE_FISCAL_YEAR' });
    expect(ledgerClaimToGuide(claim({ target_period: 'NEXT_YEAR' }), { currentFy: 'FY26' })).toEqual({ skip: 'PERIOD_NOT_A_SINGLE_FISCAL_YEAR' });
  });

  it('accepts listed parent legal name in unreviewed businessScope when matching companyName, while rejecting subsidiaries', () => {
    const parentClaim = {
      metricKey: 'PAT', businessScope: 'PB Fintech Limited', accountingScope: 'UNRESOLVED',
      targetPeriod: 'FY27', unit: 'INR_CR', targetLow: 1000, targetHigh: 1000, modality: 'FIRM',
      tier: 'DISCOVERED_CANDIDATE', sourceQuote: 'On track for ₹1,000 Cr PAT in FY27.'
    };
    expect(ledgerClaimToGuide(parentClaim, { currentFy: 'FY27', companyName: 'PB Fintech Ltd share price' })).toMatchObject({
      kind: 'PAT_ABS', fy: 'FY27', lo: 1000, hi: 1000, flags: ['SCOPE_INFERRED']
    });
    expect(ledgerClaimToGuide({ ...parentClaim, businessScope: 'Birla Tyres Ltd' }, { currentFy: 'FY27', companyName: 'Himadri Speciality Chemical' }))
      .toEqual({ skip: 'SCOPE_NOT_COMPANY' });
  });

  it('rejects relative margin delta quotes from entering as fake low absolute EBITDA margins', () => {
    const marginDelta = {
      metricKey: 'EBITDA_margin', businessScope: 'total company', accountingScope: 'CONSOLIDATED',
      targetPeriod: 'FY28', unit: 'PERCENT', targetLow: 1.5, targetHigh: 2.5, modality: 'FIRM',
      tier: 'DISCOVERED_CANDIDATE', sourceQuote: 'our margin comes down maybe by 2 or maybe 1.5% to 2.5%, somewhere in those range.'
    };
    expect(ledgerClaimToGuide(marginDelta, { currentFy: 'FY27' })).toEqual({ skip: 'RELATIVE_DELTA_NOT_ABSOLUTE_TARGET' });
  });

  it('paces PAT_ABS on both full-year fyPat and in-year ytdPat', () => {
    const fyFin = { quarterEnded: '2027-03-31', fyEnded: '2027-03-31', statementScope: 'CONSOLIDATED',
      fyRevenue: 3100, fyRevenuePrior: 2600, fyPat: 420, fyPatPrior: 257.58 };
    expect(paceStructuredGuide({ kind: 'PAT_ABS', lo: 400, hi: 400, fy: 'FY27', fin: fyFin })).toMatchObject({
      kind: 'PAT_ABS', status: 'MET'
    });
    expect(paceStructuredGuide({ kind: 'PAT_ABS', lo: 500, hi: 500, fy: 'FY27', fin: fyFin })).toMatchObject({
      kind: 'PAT_ABS', status: 'MISSED'
    });
    const h1Behind = paceStructuredGuide({ kind: 'PAT_ABS', lo: 300, hi: 300, fy: 'FY27', fin });
    expect(h1Behind).toMatchObject({ kind: 'PAT_ABS', status: 'BEHIND' });
  });

  it('firm company-wide growth claims feed the outlook; segment, volume and aspirational claims do not', () => {
    const growth = claimGrowthGuides([claim({ target_period: 'FY28', target_low: 25, target_high: 30 }),
      claim({ metric_key: 'COMPOSITES_VOLUME_GROWTH' }), claim({ business_scope: 'PE_PIPES' }), claim({ modality: 'ASPIRATIONAL' })], { currentFy: 'FY27' });
    expect(growth).toEqual([expect.objectContaining({ fy: 'FY28', lo: 25, hi: 30, subject: 'REVENUE' })]);
  });

  it('a consolidated claim is not paced on a standalone-only statement', () => {
    const r = buildGuidanceFulfilment({ ticker: 'AAA', fin: { ...fin, statementScope: 'STANDALONE' }, claims: [claim()], asOf: AS_OF });
    expect(r.items).toEqual([]);
    expect(r.skipped[0]).toMatchObject({ reason: 'STATEMENT_SCOPE_DIFFERS' });
  });

  it('forwards companyName through buildGuidanceFulfilment so listed-parent claims pace cleanly', () => {
    const parentClaim = claim({
      review_status: 'CANDIDATE', metric_key: 'PAT', business_scope: 'Acme Holdings Limited', accounting_scope: 'UNRESOLVED',
      target_period: 'FY27', unit: 'INR_CR', target_low: 450, target_high: 450,
      source_quote: 'On track for ₹450 Cr PAT in FY27.'
    });
    const r = buildGuidanceFulfilment({
      ticker: 'AAA', companyName: 'Acme Holdings Ltd share price',
      fin: { ...fin, ytdPat: 350, ytdPatPrior: 200, fyPriorPat: 400, ytdPatYoYGrowthPct: 75 },
      claims: [parentClaim], asOf: AS_OF
    });
    expect(r.items).toEqual([expect.objectContaining({ kind: 'PAT_ABS', status: 'AHEAD' })]);
  });

  it('builds a paceable consolidated H1 statement from integrated XBRL when PDF statements lack YTD columns', () => {
    const xbrl = [
      { period_end: '2026-09-30', published_at: '2026-10-16T13:55:00Z', first_verified_at: '2026-10-16T14:00:00Z', content_sha256: 'a'.repeat(64),
        statement: { basis: 'consolidated', periodEnd: '2026-09-30', ixbrlUrl: 'https://example.test/h1_27.html', ytd: { start: '2026-04-01', end: '2026-09-30', revenueCr: 3123.31, ownersPatCr: 461.84, groupPatCr: 459.75 } } },
      { period_end: '2026-03-31', published_at: '2026-04-23T15:30:00Z', first_verified_at: '2026-04-23T15:35:00Z', content_sha256: 'b'.repeat(64),
        statement: { basis: 'consolidated', periodEnd: '2026-03-31', ixbrlUrl: 'https://example.test/fy26.html', ytd: { start: '2025-04-01', end: '2026-03-31', revenueCr: 4660.7, ownersPatCr: 751.34, groupPatCr: 755.07 } } },
      { period_end: '2025-09-30', published_at: '2025-10-17T15:00:00Z', first_verified_at: '2025-10-17T15:05:00Z', content_sha256: 'c'.repeat(64),
        statement: { basis: 'consolidated', periodEnd: '2025-09-30', ixbrlUrl: 'https://example.test/h1_26.html', ytd: { start: '2025-04-01', end: '2025-09-30', revenueCr: 2189.32, ownersPatCr: 358.35, groupPatCr: 355.5 } } }
    ];
    const built = xbrlRecordsToYtdFin(xbrl, { asOf: '2026-12-06T00:00:00Z' });
    expect(built?.fin).toMatchObject({
      quarterEnded: '2026-09-30', ytdMonths: 6, statementScope: 'CONSOLIDATED', isVerified: true,
      ytdRevenue: 3123.31, ytdRevenuePrior: 2189.32, fyPriorRevenue: 4660.7,
      ytdPat: 461.84, ytdPatPrior: 358.35, fyPriorPat: 751.34
    });
    expect(built?.finFiling?.url).toBe('https://example.test/h1_27.html');
    const r = buildGuidanceFulfilment({
      ticker: 'AAA', fin: built.fin, finFiling: built.finFiling, asOf: AS_OF,
      claims: [claim({ review_status: 'CANDIDATE', metric_key: 'PAT', unit: 'INR_CR', target_low: 800, target_high: 800, source_quote: 'Target PAT of ₹800 Cr in FY27.' })]
    });
    expect(r.items[0]).toMatchObject({ kind: 'PAT_ABS', status: 'AHEAD' });
  });

  it('paceStructuredGuide uses the same arithmetic as text pacing and refuses another fiscal year', () => {
    const text = computeGuidancePacing({ commitments: [{ statement: 'We guide for FY27 full year revenue growth of 20-25%.', metric: 'Revenue growth FY27', target_value: '20-25%', timeline: 'FY27' }], fin }).items[0];
    const structured = paceStructuredGuide({ kind: 'REVENUE_GROWTH', lo: 20, hi: 25, fy: 'FY27', fin });
    expect(structured.requiredLowPct).toBeCloseTo(text.requiredLowPct, 6);
    expect(structured.status).toBe(text.status);
    expect(paceStructuredGuide({ kind: 'REVENUE_GROWTH', lo: 20, hi: 25, fy: 'FY28', fin })).toBeNull();
  });
});

describe('legacy pacing rows (from management_commitments) are audited, never used for the verdict', () => {
  it('flags a past result filed as a guide, a volume guide, an unstated period and a standalone statement', () => {
    const flags = auditLegacyPacingRow({ kind: 'PAT_GROWTH', status: 'AHEAD', guided_text: '39% growth', fiscal_year: 'FY27',
      statement: 'Consolidated revenue grew by approximately 39%, while EBITDA increased 48%, and profit after tax rose 40%.' }, { fin });
    expect(flags).toContain('NOT_A_FORWARD_GUIDE');
    expect(flags).toContain('PERIOD_NOT_STATED');
    expect(auditLegacyPacingRow({ kind: 'REVENUE_GROWTH', status: 'AHEAD', fiscal_year: 'FY27', statement: 'Projecting volume growth and revenue growth between 13% to 15% for FY27' }, { fin }))
      .toContain('VOLUME_NOT_REVENUE');
    expect(auditLegacyPacingRow({ kind: 'REVENUE_GROWTH', status: 'BEHIND', fiscal_year: 'FY27', statement: 'FY27 revenue growth of 15%' }, { fin: { ...fin, statementScope: 'STANDALONE' } }))
      .toContain('STATEMENT_SCOPE_STANDALONE');
  });

  it('flags a margin verdict where the company quotes its own margin inside the guided band', () => {
    const flags = auditLegacyPacingRow({ kind: 'EBITDA_MARGIN', status: 'BEHIND', fiscal_year: 'FY27',
      statement: 'Our margins are still 23.5%, which is within the range from 21% to 24% guidance what we have provided.' }, { fin });
    expect(flags).toContain('MARGIN_BASIS_DIFFERS_FROM_COMPANY_REPORTED');
  });

  it('flags a legacy guide that differs from the source-linked guide, and keeps legacy rows out of the verdict', () => {
    const r = buildGuidanceFulfilment({ ticker: 'AAA', fin, asOf: AS_OF, filings: [call(['Full-year revenue growth: 20-25% for FY 27'])],
      legacyPacing: [{ kind: 'REVENUE_GROWTH', fiscal_year: 'FY27', as_of: '2026-09-30', status: 'BEHIND', guided_text: '35% growth', statement: 'Targeting revenue growth of 35% for FY27' }] });
    expect(r.legacy[0].flags).toContain('DIFFERS_FROM_SOURCE_LINKED_GUIDE');
    expect(r.fulfilment).toBe('AHEAD');
  });

  it('prefers consolidated XBRL H1 statement over a same-period standalone PDF statement in loadGuidanceFulfilmentInputs', async () => {
    const fakePool = {
      query: async (sql) => {
        if (sql.includes('FROM stocks')) return { rows: [{ id: 's1', ticker: 'AAA', company_name: 'Alpha' }] };
        if (sql.includes('verified_financials')) {
          return { rows: [{ id: 'ca1', ticker: 'AAA', filing_date: '2026-11-12T00:00:00Z', attachment_url: 'https://ex/standalone.pdf',
            fin: { quarterEnded: '2026-09-30', ytdMonths: 6, statementScope: 'STANDALONE', ytdRevenue: 400, ytdRevenuePrior: 380 } }] };
        }
        if (sql.includes('to_regclass')) return { rows: [{ claims: null, pacing: null, xbrl: 'integrated_result_evidence' }] };
        if (sql.includes('FROM integrated_result_evidence')) {
          return { rows: [
            { stock_id: 's1', period_end: '2026-09-30', published_at: '2026-11-12T12:00:00Z', first_verified_at: '2026-11-12T12:05:00Z', content_sha256: 'c'.repeat(64),
              statement: { basis: 'consolidated', periodEnd: '2026-09-30', ixbrlUrl: 'https://ex/consol.html', ytd: { start: '2026-04-01', end: '2026-09-30', revenueCr: 439.47, groupPatCr: 63.43, ownersPatCr: 63.43 } } },
            { stock_id: 's1', period_end: '2025-09-30', published_at: '2025-11-12T12:00:00Z', first_verified_at: '2025-11-12T12:05:00Z', content_sha256: 'd'.repeat(64),
              statement: { basis: 'consolidated', periodEnd: '2025-09-30', ixbrlUrl: 'https://ex/prior.html', ytd: { start: '2025-04-01', end: '2025-09-30', revenueCr: 414.31, groupPatCr: 23.90 } } },
          ] };
        }
        return { rows: [] };
      }
    };
    const inputs = await loadGuidanceFulfilmentInputs(fakePool, { asOf: '2026-12-06T00:00:00Z' });
    expect(inputs.byTicker.AAA.fin.statementScope).toBe('CONSOLIDATED');
    expect(inputs.byTicker.AAA.fin.ytdRevenue).toBeCloseTo(439.47, 2);
    expect(typeof xbrlRecordsToYtdFin).toBe('function');
  });
});

describe('generic code', () => {
  it('the fulfilment service names no ticker', () => {
    const source = fs.readFileSync(path.resolve(process.cwd(), 'backend/services/guidance-fulfilment.service.js'), 'utf8');
    for (const t of ['LUMAX', 'SJS', 'TIMETECHNO', 'JSLL', 'SKIPPER', 'ASTRAMICRO', 'MOREPEN', 'SBCL', 'INOXINDIA', 'CCL', 'ELECON', 'QPOWER']) expect(source).not.toContain(t);
  });
});
