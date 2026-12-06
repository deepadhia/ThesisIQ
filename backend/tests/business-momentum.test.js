import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { evaluateBusinessMomentum } from '../services/business-momentum.service.js';
import { buildGuidanceFulfilment } from '../services/guidance-fulfilment.service.js';
import { buildShareTrajectory } from '../services/guidance-trajectory.service.js';

const AS_OF = '2026-12-06T12:00:00Z';
const FRESH_VALUATION = { peRatio: 19.6, rocePct: 16.5, asOf: '2026-12-05T12:00:00Z' };

describe('business momentum and inflection attribution', () => {
  it('flags sustained multi-quarter revenue and PAT acceleration with institutional buying as COMPOUNDING_STRONG', () => {
    const resultHistory = [
      { periodEnd: '2026-09-30', revenueYoYPct: 32.0, patYoYPct: 26.6, ebitdaMarginPct: 13.19, ebitdaMarginBpsDelta: -155 },
      { periodEnd: '2026-06-30', revenueYoYPct: 25.1, patYoYPct: 22.2, ebitdaMarginPct: 13.25 },
      { periodEnd: '2026-03-31', revenueYoYPct: 14.2, patYoYPct: 20.4, ebitdaMarginPct: 14.37 },
      { periodEnd: '2025-12-31', revenueYoYPct: 12.8, patYoYPct: 25.5, ebitdaMarginPct: 15.07 }
    ];
    const ownership = {
      status: 'COMPARABLE',
      history: [
        { quarter: 'Sep 2026', periodEnd: '2026-09-30', promoters: 47.48, fiis: 9.16, diis: 17.85, valid: true },
        { quarter: 'Jun 2026', periodEnd: '2026-06-30', promoters: 47.57, fiis: 8.54, diis: 17.56, valid: true },
        { quarter: 'Mar 2026', periodEnd: '2026-03-31', promoters: 47.57, fiis: 10.88, diis: 17.37, valid: true }
      ]
    };
    const m = evaluateBusinessMomentum({
      resultHistory,
      ownership,
      thesisStatus: 'TEMPORARY_FRICTION',
      market: { m6ReturnPct: 22.5, m1ReturnPct: 20.0, latestReturnPct: 18.2 },
      valuation: FRESH_VALUATION,
      asOf: AS_OF
    });
    expect(m.quartersCadence).toBe('ACCELERATING');
    expect(m.regime).toBe('COMPOUNDING_STRONG');
    expect(m.proofPoints.some((p) => p.includes('+12.8%') && p.includes('+32.0%'))).toBe(true);
    expect(m.proofPoints.some((p) => p.includes('6M +22.5%'))).toBe(true);
    expect(m.cautions.some((c) => c.includes('-155 bps'))).toBe(true);
  });

  it('keeps delivered growth, guidance, and reverse-DCF implied growth separate on high-multiple stocks without a blanket 65x P/E penalty', () => {
    const m = evaluateBusinessMomentum({
      resultHistory: [
        { periodEnd: '2026-09-30', revenueYoYPct: 27.4, patYoYPct: 9.4, ebitdaMarginBpsDelta: -229 },
        { periodEnd: '2026-06-30', revenueYoYPct: 9.2, patYoYPct: -5.0 },
        { periodEnd: '2026-03-31', revenueYoYPct: 24.7, patYoYPct: 14.8 }
      ],
      thesisStatus: 'TEMPORARY_FRICTION',
      guidanceFulfilment: { verdict: 'FULFILLING', fulfilment: 'ON_TRACK', revisions: [], growthGuides: [{ fy: 'FY27', subject: 'REVENUE', lo: 18, hi: 20, text: '18–20%' }] },
      delivery: { label: 'DELIVERS_ON_GUIDANCE', met: 2, judged: 2 },
      market: { m6ReturnPct: 38.7, m1ReturnPct: 19.3 },
      valuation: { peRatio: 80.5, rocePct: 33.5, asOf: '2026-12-05T12:00:00Z' },
      asOf: AS_OF
    });
    expect(m.quartersCadence).toBe('INFLECTING_UP');
    expect(m.regime).toBe('INFLECTING_WATCH');
    expect(m.proofPoints.some((p) => p.includes('2/2 original guides met'))).toBe(true);
    expect(m.cautions.some((c) => /Rich multiple/i.test(c))).toBe(false);
    expect(m.expectations.valuationFresh).toBe(true);
    expect(m.expectations.impliedGrowthPct).toBeGreaterThan(20);
    expect(m.expectations.deliveredRevYoYPct).toBe(27.4);
    expect(m.expectations.deliveredPatYoYPct).toBe(9.4);
  });

  it('flags top-line deceleration and promoter trim / guidance cuts honestly as MIXED_OR_DIGESTING', () => {
    const decel = evaluateBusinessMomentum({
      resultHistory: [
        { periodEnd: '2026-09-30', revenueYoYPct: 7.5, patYoYPct: 29.0 },
        { periodEnd: '2026-06-30', revenueYoYPct: 13.7, patYoYPct: 61.3 },
        { periodEnd: '2026-03-31', revenueYoYPct: 46.5, patYoYPct: 12.4 }
      ],
      thesisStatus: 'GROWING_BUT_THESIS_UNCONFIRMED',
      market: { m6ReturnPct: -16.3 }
    });
    expect(decel.quartersCadence).toBe('DECELERATING');
    expect(decel.regime).toBe('MIXED_OR_DIGESTING');

    const trim = evaluateBusinessMomentum({
      resultHistory: [{ periodEnd: '2026-09-30', revenueYoYPct: 9.7, patYoYPct: 56.8 }],
      ownership: {
        status: 'COMPARABLE',
        history: [
          { quarter: 'Sep 2026', periodEnd: '2026-09-30', promoters: 61.48, fiis: 10.31, diis: 2.41, valid: true },
          { quarter: 'Jun 2026', periodEnd: '2026-06-30', promoters: 66.5, fiis: 4.11, diis: 1.92, valid: true }
        ]
      },
      guidanceFulfilment: { verdict: 'PARTLY_FULFILLING', fulfilment: 'MIXED', revisions: [{ direction: 'CUT', text: '20% -> 15%' }] },
      thesisStatus: 'THESIS_CONFIRMED_BEAT',
      asOf: AS_OF
    });
    expect(trim.regime).toBe('MIXED_OR_DIGESTING');
    expect(trim.cautions.some((c) => c.includes('-5.02 pp'))).toBe(true);
  });

  it('flags THESIS_DEVIATION or profit lag + multi-quarter institutional exit as LAGGING_OR_DEVIATING', () => {
    const m = evaluateBusinessMomentum({
      resultHistory: [
        { periodEnd: '2026-09-30', revenueYoYPct: 37.8, patYoYPct: 6.3 },
        { periodEnd: '2026-03-31', revenueYoYPct: 13.1, patYoYPct: 10.0 }
      ],
      ownership: {
        status: 'COMPARABLE',
        history: [
          { quarter: 'Sep 2026', periodEnd: '2026-09-30', promoters: 55.88, fiis: 11.78, diis: 4.9, valid: true },
          { quarter: 'Jun 2026', periodEnd: '2026-06-30', promoters: 55.88, fiis: 12.86, diis: 5.52, valid: true },
          { quarter: 'Mar 2026', periodEnd: '2026-03-31', promoters: 55.88, fiis: 13.94, diis: 5.15, valid: true },
          { quarter: 'Dec 2025', periodEnd: '2025-12-31', promoters: 55.88, fiis: 15.75, diis: 4.71, valid: true }
        ]
      },
      thesisStatus: 'THESIS_DEVIATION',
      market: { m6ReturnPct: -4.1 },
      asOf: AS_OF
    });
    expect(m.quartersCadence).toBe('PROFIT_LAGGING');
    expect(m.regime).toBe('LAGGING_OR_DEVIATING');
    expect(m.cautions.some((c) => c.includes('-3.97 pp'))).toBe(true);
  });

  it('does not misclassify FII-to-DII rotation, FII turnaround on accelerating earnings, or minor margin gaps as LAGGING', () => {
    const fiiToDii = evaluateBusinessMomentum({
      resultHistory: [
        { periodEnd: '2026-09-30', revenueYoYPct: 35.0, patYoYPct: 42.7 },
        { periodEnd: '2026-06-30', revenueYoYPct: 40.1, patYoYPct: 92.6 },
        { periodEnd: '2026-03-31', revenueYoYPct: 36.7, patYoYPct: 53.0 },
      ],
      ownership: {
        status: 'COMPARABLE',
        history: [
          { quarter: 'Sep 2026', periodEnd: '2026-09-30', fiis: 30.0, diis: 45.31, valid: true },
          { quarter: 'Dec 2025', periodEnd: '2025-12-31', fiis: 43.65, diis: 30.0, valid: true },
        ]
      },
      guidanceFulfilment: { verdict: 'FULFILLING', fulfilment: 'AHEAD', revisions: [] },
      market: { m6ReturnPct: -20.2, m1ReturnPct: 25.1 },
      asOf: AS_OF
    });
    expect(fiiToDii.regime).toBe('COMPOUNDING_STRONG');

    const timetechno4Q = evaluateBusinessMomentum({
      resultHistory: [
        { periodEnd: '2026-09-30', revenueYoYPct: 32.0, patYoYPct: 26.6, ebitdaMarginBpsDelta: -155 },
        { periodEnd: '2026-06-30', revenueYoYPct: 25.1, patYoYPct: 22.2 },
        { periodEnd: '2026-03-31', revenueYoYPct: 14.2, patYoYPct: 20.4 },
        { periodEnd: '2025-12-31', revenueYoYPct: 12.8, patYoYPct: 25.5 },
      ],
      ownership: {
        status: 'COMPARABLE',
        history: [
          { quarter: 'Sep 2026', periodEnd: '2026-09-30', promoters: 47.48, fiis: 9.16, diis: 17.85, valid: true },
          { quarter: 'Jun 2026', periodEnd: '2026-06-30', promoters: 47.57, fiis: 8.54, diis: 17.56, valid: true },
          { quarter: 'Mar 2026', periodEnd: '2026-03-31', promoters: 47.57, fiis: 10.88, diis: 17.37, valid: true },
          { quarter: 'Dec 2025', periodEnd: '2025-12-31', promoters: 47.51, fiis: 11.66, diis: 16.70, valid: true },
        ]
      },
      thesisStatus: 'TEMPORARY_FRICTION',
      market: { m6ReturnPct: 23.5, m1ReturnPct: 20.0 },
      asOf: AS_OF
    });
    expect(timetechno4Q.quartersCadence).toBe('ACCELERATING');
    expect(timetechno4Q.regime).toBe('COMPOUNDING_STRONG');
    expect(timetechno4Q.proofPoints.some((p) => /\+0\.62 pp/.test(p) && !/reversal.*\+/.test(p))).toBe(true);

    const raisedButMarginGap = evaluateBusinessMomentum({
      resultHistory: [
        { periodEnd: '2026-09-30', revenueYoYPct: 34.5, patYoYPct: 57.8 },
        { periodEnd: '2026-06-30', revenueYoYPct: 32.9, patYoYPct: 109.2 },
        { periodEnd: '2026-03-31', revenueYoYPct: 25.1, patYoYPct: 50.9 },
      ],
      guidanceFulfilment: { verdict: 'PARTLY_FULFILLING', fulfilment: 'MIXED', outlook: 'RAISED', items: [{ kind: 'REVENUE_GROWTH', status: 'AHEAD' }], revisions: [] },
      thesisStatus: 'THESIS_CONFIRMED_BEAT',
      asOf: AS_OF
    });
    expect(raisedButMarginGap.regime).toBe('INFLECTING_WATCH');

    const strongBusinessHeavyDiiExit = evaluateBusinessMomentum({
      resultHistory: [
        { periodEnd: '2026-09-30', revenueYoYPct: 44.0, patYoYPct: 39.8 },
        { periodEnd: '2026-06-30', revenueYoYPct: 33.4, patYoYPct: 44.9 },
        { periodEnd: '2026-03-31', revenueYoYPct: 22.8, patYoYPct: 23.7 },
      ],
      ownership: {
        status: 'COMPARABLE',
        history: [
          { quarter: 'Sep 2026', periodEnd: '2026-09-30', promoters: 59.0, fiis: 3.82, diis: 11.16, valid: true },
          { quarter: 'Dec 2025', periodEnd: '2025-12-31', promoters: 58.57, fiis: 3.0, diis: 20.0, valid: true },
        ]
      },
      thesisStatus: 'THESIS_CONFIRMED_BEAT',
      asOf: AS_OF
    });
    expect(strongBusinessHeavyDiiExit.regime).toBe('MIXED_OR_DIGESTING');
  });

  it('Phase 1 regressions: missing current PAT never inherits an older quarter or passes healthyProfit, missing DII blocks FII+DII, stale valuation withholds multiple checks, and overlapping vs successive revisions are handled accurately', () => {
    // 1. Missing current PAT must never inherit older positive or negative PAT or satisfy healthyProfit
    const missingPatPositiveOld = evaluateBusinessMomentum({
      resultHistory: [
        { periodEnd: '2026-09-30', revenueYoYPct: 32.0, patYoYPct: null, patBasis: 'OWNERS' },
        { periodEnd: '2026-06-30', revenueYoYPct: 25.0, patYoYPct: 45.0, patBasis: 'OWNERS' },
        { periodEnd: '2026-03-31', revenueYoYPct: 14.0, patYoYPct: 30.0, patBasis: 'OWNERS' }
      ],
      asOf: AS_OF
    });
    expect(missingPatPositiveOld.expectations.deliveredPatYoYPct).toBeNull();
    expect(missingPatPositiveOld.regime).not.toBe('COMPOUNDING_STRONG');
    expect(missingPatPositiveOld.cautions.some((c) => /PAT.*unavailable/i.test(c))).toBe(true);

    // 2. Changed PAT attribution and missing intervening quarter
    const basisChangedAndGap = evaluateBusinessMomentum({
      resultHistory: [
        { periodEnd: '2026-09-30', revenueYoYPct: 25.0, patYoYPct: 30.0, patBasis: 'OWNERS' },
        { periodEnd: '2026-03-31', revenueYoYPct: 12.0, patYoYPct: 20.0, patBasis: 'GROUP' }
      ],
      asOf: AS_OF
    });
    expect(basisChangedAndGap.cautions.some((c) => /attribution changed|basis/i.test(c))).toBe(true);
    expect(basisChangedAndGap.cautions.some((c) => /intervening quarter/i.test(c))).toBe(true);

    // 3. Missing DII blocks combined FII+DII instSpan; stale ownership warns
    const missingDiiStale = evaluateBusinessMomentum({
      resultHistory: [{ periodEnd: '2026-09-30', revenueYoYPct: 15.0, patYoYPct: 16.0 }],
      ownership: {
        status: 'STALE',
        history: [
          { quarter: 'Jun 2026', periodEnd: '2026-06-30', promoters: 50, fiis: 12, diis: null, valid: true },
          { quarter: 'Mar 2026', periodEnd: '2026-03-31', promoters: 50, fiis: 10, diis: null, valid: true }
        ]
      },
      asOf: AS_OF
    });
    expect(missingDiiStale.ownershipFlow.instSpan).toBeNull();
    expect(missingDiiStale.ownershipFlow.stale).toBe(true);
    expect(missingDiiStale.cautions.some((c) => /stale/i.test(c))).toBe(true);

    // 4. Stale valuation timestamp withholds implied growth & P/E check
    const staleVal = evaluateBusinessMomentum({
      resultHistory: [{ periodEnd: '2026-09-30', revenueYoYPct: 28.0, patYoYPct: 30.0 }],
      valuation: { peRatio: 80.5, rocePct: 33.5, asOf: '2026-11-20T00:00:00Z' },
      asOf: AS_OF
    });
    expect(staleVal.expectations.valuationFresh).toBe(false);
    expect(staleVal.expectations.impliedGrowthPct).toBeNull();
    expect(staleVal.cautions.some((c) => /valuation.*stale/i.test(c))).toBe(true);

    // 5. Revision deduplication across stores + successive raises (10->12 and 12->15 = 2, duplicate = 1)
    const revisionsCheck = evaluateBusinessMomentum({
      resultHistory: [{ periodEnd: '2026-09-30', revenueYoYPct: 22.0, patYoYPct: 24.0 }],
      guidanceFulfilment: {
        verdict: 'FULFILLING',
        revisions: [
          { direction: 'RAISED', text: 'FY27 Revenue growth: 12% -> 15%', metric: 'REVENUE_GROWTH', fy: 'FY27', lo: 15, hi: 15, source: { url: 'https://x/call2.pdf' } },
          { direction: 'CUT', text: 'FY27 EBITDA margin: 22% -> 20%', metric: 'EBITDA_MARGIN', fy: 'FY27', lo: 20, hi: 20, source: { url: 'https://x/call2.pdf' } }
        ]
      },
      trajectoryTracks: [
        {
          kind: 'REVENUE_GROWTH', fy: 'FY27',
          versions: [
            { date: '2026-05-01', lo: 10, hi: 10, change: 'INITIAL', url: 'https://x/call0.pdf' },
            { date: '2026-08-01', lo: 12, hi: 12, change: 'RAISED', url: 'https://x/call1.pdf' },
            { date: '2026-11-01', lo: 15, hi: 15, change: 'RAISED', url: 'https://x/call2.pdf' }
          ]
        },
        {
          kind: 'EBITDA_MARGIN', fy: 'FY27',
          versions: [
            { date: '2026-05-01', lo: 22, hi: 22, change: 'INITIAL', url: 'https://x/call0.pdf' },
            { date: '2026-11-01', lo: 20, hi: 20, change: 'CUT', url: 'https://x/call2.pdf' }
          ]
        }
      ],
      delivery: { raises: 2, cuts: 1 },
      asOf: AS_OF
    });
    expect(revisionsCheck.revisionSummary).toEqual({ raises: 2, cuts: 1, mixed: true });
    expect(revisionsCheck.cautions.some((c) => /1 guidance cut/.test(c))).toBe(true);
    expect(revisionsCheck.cautions.some((c) => /2 guidance cut/.test(c))).toBe(false);
  });

  it('prevents cross-store double counts on real builder outputs, gap-bridging cadence, wrong 1Q promoter span labels, INVALID_TOTAL ownership, and age typos', () => {
    // 1. Real buildGuidanceFulfilment() + buildShareTrajectory() + press/concall echo in same cycle
    const concallUrl = 'https://nsearchives.nseindia.com/corporate/AAA_10112026_Concall.pdf';
    const pressUrl = 'https://nsearchives.nseindia.com/corporate/AAA_04112026_PressRelease.pdf';
    const realFulfilment = buildGuidanceFulfilment({
      ticker: 'AAA',
      asOf: AS_OF,
      fin: null,
      filings: [
        {
          id: '11111111-1111-4111-8111-111111111111',
          kind: 'CONCALL',
          filingDate: '2026-11-10T09:00:00Z',
          url: concallUrl,
          annualGuidance: ['EBITDA margin guidance: 27%-28% -> 29%-30% (raised), mix and cost'],
          guidanceChanges: ['FY 2027 revenue growth outlook: 1.5x -> 1.2x (cut), macro']
        },
        {
          id: '22222222-2222-4222-8222-222222222222',
          kind: 'PRESS',
          filingDate: '2026-11-04T09:00:00Z',
          url: pressUrl,
          annualGuidance: [],
          guidanceChanges: ['FY27 EBITDA margin guidance: 27–28% -> 29–30% (raised), cost efficiencies']
        }
      ]
    });
    const realTrajectory = buildShareTrajectory({
      ticker: 'AAA',
      asOf: AS_OF,
      documents: [
        { doc_kind: 'CALL', filing_date: '2026-05-10', statement_scope: 'CONSOLIDATED', status: 'COMPLETE', source_url: 'https://nsearchives.nseindia.com/corporate/AAA_10052026.pdf' },
        { doc_kind: 'CALL', filing_date: '2026-11-10', statement_scope: 'CONSOLIDATED', status: 'COMPLETE', source_url: concallUrl }
      ],
      claims: [
        {
          id: 'c1', metric_key: 'EBITDA_MARGIN_PCT', target_period: 'FY27', accounting_scope: 'CONSOLIDATED',
          business_scope: 'COMPANY', modality: 'FIRM', review_status: 'REVIEWED', target_low: 27, target_high: 28,
          source_quote: 'EBITDA margin guidance of 27-28% for FY27.', source_url: 'https://nsearchives.nseindia.com/corporate/AAA_10052026.pdf',
          filing_date: '2026-05-10'
        },
        {
          id: 'c2', metric_key: 'EBITDA_MARGIN_PCT', target_period: 'FY27', accounting_scope: 'CONSOLIDATED',
          business_scope: 'COMPANY', modality: 'FIRM', review_status: 'REVIEWED', target_low: 29, target_high: 30,
          source_quote: 'EBITDA margin guidance raised to 29-30% for FY27.', source_url: concallUrl,
          filing_date: '2026-11-10'
        }
      ]
    });
    const dedupReal = evaluateBusinessMomentum({
      resultHistory: [{ periodEnd: '2026-09-30', revenueYoYPct: 22.0, patYoYPct: 24.0, scope: 'CONSOLIDATED' }],
      guidanceFulfilment: realFulfilment,
      trajectoryTracks: realTrajectory.tracks,
      asOf: AS_OF
    });
    expect(dedupReal.revisionSummary).toEqual({ raises: 1, cuts: 1, mixed: true });

    // 2. Missing latest rev / interior null gap / patBasis switch across null / mixed scopes
    const latestRevNull = evaluateBusinessMomentum({
      resultHistory: [
        { periodEnd: '2026-03-31', revenueYoYPct: 21.0, patYoYPct: 22.0, patBasis: 'OWNERS', scope: 'CONSOLIDATED' },
        { periodEnd: '2026-06-30', revenueYoYPct: 24.0, patYoYPct: 25.0, patBasis: 'OWNERS', scope: 'CONSOLIDATED' },
        { periodEnd: '2026-09-30', revenueYoYPct: null, patYoYPct: 25.0, patBasis: 'OWNERS', scope: 'CONSOLIDATED' }
      ],
      asOf: AS_OF
    });
    expect(latestRevNull.quartersCadence).toBe('UNAVAILABLE');
    expect(latestRevNull.regime).not.toBe('COMPOUNDING_STRONG');

    const interiorNull = evaluateBusinessMomentum({
      resultHistory: [
        { periodEnd: '2025-12-31', revenueYoYPct: 3.8, patYoYPct: 5.0, patBasis: 'OWNERS', scope: 'CONSOLIDATED' },
        { periodEnd: '2026-03-31', revenueYoYPct: 13.5, patYoYPct: 10.0, patBasis: 'OWNERS', scope: 'CONSOLIDATED' },
        { periodEnd: '2026-06-30', revenueYoYPct: null, patYoYPct: null, patBasis: null, scope: 'CONSOLIDATED' },
        { periodEnd: '2026-09-30', revenueYoYPct: 57.9, patYoYPct: 31.5, patBasis: 'GROUP', scope: 'CONSOLIDATED' },
        // Competing standalone row that must not overwrite consolidated
        { periodEnd: '2026-09-30', revenueYoYPct: -40.0, patYoYPct: -50.0, patBasis: 'GROUP', scope: 'STANDALONE' }
      ],
      asOf: AS_OF
    });
    expect(interiorNull.expectations.deliveredRevYoYPct).toBe(57.9);
    expect(interiorNull.quartersCadence).toBe('STEADY');
    expect(interiorNull.proofPoints.some((p) => p.includes('Latest Q Rev YoY: +57.9%'))).toBe(true);
    expect(interiorNull.proofPoints.some((p) => p.includes('+3.8%'))).toBe(false);
    expect(interiorNull.cautions.some((c) => /PAT attribution basis changed/i.test(c))).toBe(true);

    // 3. Promoter 1Q trim must cite latestQuarterLabel, and INVALID_TOTAL ownership is treated as stale
    const promoterAndInvalid = evaluateBusinessMomentum({
      resultHistory: [{ periodEnd: '2026-09-30', revenueYoYPct: 22.0, patYoYPct: 20.0 }],
      ownership: {
        status: 'COMPARABLE',
        history: [
          { quarter: 'Sep 2026', periodEnd: '2026-09-30', promoters: 55.0, fiis: 10.0, diis: 10.0, valid: true },
          { quarter: 'Jun 2026', periodEnd: '2026-06-30', promoters: 57.0, fiis: 10.0, diis: 10.0, valid: true },
          { quarter: 'Mar 2026', periodEnd: '2026-03-31', promoters: 56.0, fiis: 10.0, diis: 10.0, valid: true },
          { quarter: 'Dec 2025', periodEnd: '2025-12-31', promoters: 53.0, fiis: 10.0, diis: 10.0, valid: true }
        ]
      },
      valuation: { peRatio: 25, rocePct: 20, asOf: null },
      asOf: AS_OF
    });
    expect(promoterAndInvalid.cautions).toContain('Promoters -2.00 pp (Sep 2026)');
    expect(promoterAndInvalid.cautions.some((c) => /Promoters -2\.00 pp.*Dec 2025/.test(c))).toBe(false);
    expect(promoterAndInvalid.cautions.some((c) => c.includes('(unknown age)'))).toBe(true);
    expect(promoterAndInvalid.cautions.some((c) => c.includes('unknownd old'))).toBe(false);

    const invalidTotal = evaluateBusinessMomentum({
      resultHistory: [{ periodEnd: '2026-09-30', revenueYoYPct: 22.0, patYoYPct: 20.0 }],
      ownership: {
        status: 'INVALID_TOTAL',
        history: [
          { quarter: 'Sep 2026', periodEnd: '2026-09-30', promoters: 50, fiis: 10, diis: 10, valid: false },
          { quarter: 'Jun 2026', periodEnd: '2026-06-30', promoters: 50, fiis: 12, diis: 12, valid: true },
          { quarter: 'Mar 2026', periodEnd: '2026-03-31', promoters: 50, fiis: 10, diis: 10, valid: true }
        ]
      },
      asOf: AS_OF
    });
    expect(invalidTotal.ownershipFlow.stale).toBe(true);
    expect(invalidTotal.cautions.some((c) => /stale/i.test(c))).toBe(true);

    // 4a. False collapse check (isolated so missed dups cannot mask false collapses)
    const noFalseCollapse = evaluateBusinessMomentum({
      resultHistory: [{ periodEnd: '2026-09-30', revenueYoYPct: 22.0, patYoYPct: 20.0, scope: 'CONSOLIDATED' }],
      guidanceFulfilment: {
        verdict: 'FULFILLING',
        revisions: [
          { direction: 'RAISED', text: 'EBITDA margin guidance: 18% -> 20% (raised)', source: { url: 'https://x/a.pdf', filingDate: '2026-11-10T09:00:00Z' } },
          { direction: 'RAISED', text: 'ROCE target: 18% -> 20% (raised)', source: { url: 'https://x/a.pdf', filingDate: '2026-11-10T09:00:00Z' } },
          { direction: 'RAISED', text: 'Capex guidance: 100 -> 150 (raised)', source: { url: 'https://x/b.pdf', filingDate: '2026-11-10T09:00:00Z' } },
          { direction: 'RAISED', text: 'Order inflow guidance: 100 -> 150 (raised)', source: { url: 'https://x/b.pdf', filingDate: '2026-11-10T09:00:00Z' } },
          { direction: 'RAISED', text: 'FY26 EBITDA margin: 18% -> 20% (raised)', source: { url: 'https://x/c.pdf', filingDate: '2026-11-10T09:00:00Z' } }
        ]
      },
      asOf: AS_OF
    });
    expect(noFalseCollapse.revisionSummary).toEqual({ raises: 5, cuts: 0, mixed: false });

    // 4b. Cross-store dedup check (EBITDA_GROWTH, comma REVENUE_ABS, FY2026-27) + future valuation age label
    const crossStoreDedup = evaluateBusinessMomentum({
      resultHistory: [{ periodEnd: '2026-09-30', revenueYoYPct: 22.0, patYoYPct: 20.0, scope: 'CONSOLIDATED' }],
      guidanceFulfilment: {
        verdict: 'FULFILLING',
        revisions: [
          { direction: 'RAISED', text: 'FY27 EBITDA growth guidance: 20% -> 25% (raised)', source: { url: 'https://x/d.pdf', filingDate: '2026-11-10T09:00:00Z' } },
          { direction: 'RAISED', text: 'FY27 Revenue: ₹1,200 Cr -> ₹1,500 Cr (raised)', source: { url: 'https://x/e.pdf', filingDate: '2026-11-10T09:00:00Z' } },
          { direction: 'RAISED', text: 'FY2026-27 PAT margin guidance: 10% -> 12% (raised)', source: { url: 'https://x/f.pdf', filingDate: '2026-11-10T09:00:00Z' } }
        ]
      },
      trajectoryTracks: [
        {
          kind: 'EBITDA_GROWTH', fy: 'FY27',
          versions: [
            { date: '2026-05-10', lo: 20, hi: 20, change: 'INITIAL', accountingScope: 'CONSOLIDATED', url: 'https://x/old.pdf' },
            { date: '2026-11-10', lo: 25, hi: 25, change: 'RAISED', accountingScope: 'CONSOLIDATED', url: 'https://x/d.pdf' }
          ]
        },
        {
          kind: 'REVENUE_ABS', fy: 'FY27',
          versions: [
            { date: '2026-05-10', lo: 1200, hi: 1200, change: 'INITIAL', accountingScope: 'CONSOLIDATED', url: 'https://x/old2.pdf' },
            { date: '2026-11-10', lo: 1500, hi: 1500, change: 'RAISED', accountingScope: 'CONSOLIDATED', url: 'https://x/e.pdf' }
          ]
        },
        {
          kind: 'PAT_MARGIN', fy: 'FY27',
          versions: [
            { date: '2026-05-10', lo: 10, hi: 10, change: 'INITIAL', accountingScope: 'CONSOLIDATED', url: 'https://x/old3.pdf' },
            { date: '2026-11-10', lo: 12, hi: 12, change: 'RAISED', accountingScope: 'CONSOLIDATED', url: 'https://x/f.pdf' }
          ]
        }
      ],
      valuation: { peRatio: 25, rocePct: 20, asOf: '2026-12-10T00:00:00Z' },
      asOf: AS_OF
    });
    expect(crossStoreDedup.revisionSummary).toEqual({ raises: 3, cuts: 0, mixed: false });
    expect(crossStoreDedup.cautions.some((c) => c.includes('-4d old'))).toBe(false);
  });

  it('handles arrow-less revisions, FY2026-2027, Q2 prefixes, gross vs EBITDA margins, volume/order growth, % revenue guidance, and filingDate order', () => {
    const dedupArrowsAndFormats = evaluateBusinessMomentum({
      resultHistory: [
        { periodEnd: '2026-09-30', revenueYoYPct: 30, patYoYPct: 20, scope: 'CONSOLIDATED', filingDate: '2026-11-01T00:00:00Z' },
        { periodEnd: '2026-09-30', revenueYoYPct: 32, patYoYPct: 24, scope: 'CONSOLIDATED', filingDate: '2026-11-10T00:00:00Z' }
      ],
      guidanceFulfilment: {
        verdict: 'FULFILLING',
        revisions: [
          { direction: 'RAISED', text: 'EBITDA margin guidance: raised to 29-30% (raised)', source: { url: 'https://x/m.pdf', filingDate: '2026-11-10T09:00:00Z' } },
          { direction: 'RAISED', text: 'FY2026-2027 PAT margin guidance: 10% -> 12% (raised)', source: { url: 'https://x/p.pdf', filingDate: '2026-11-10T09:00:00Z' } },
          { direction: 'RAISED', text: 'Q2 FY27 EBITDA margin: 18% -> 20% (raised)', source: { url: 'https://x/q.pdf', filingDate: '2026-11-10T09:00:00Z' } },
          { direction: 'RAISED', text: 'FY27 Revenue guidance: 20% -> 25% (raised)', source: { url: 'https://x/r.pdf', filingDate: '2026-11-10T09:00:00Z' } }
        ]
      },
      trajectoryTracks: [
        {
          kind: 'EBITDA_MARGIN', fy: 'FY27',
          versions: [
            { date: '2026-05-10', lo: 27, hi: 28, change: 'INITIAL', accountingScope: 'CONSOLIDATED', url: 'https://x/oldm.pdf' },
            { date: '2026-11-10', lo: 29, hi: 30, change: 'RAISED', accountingScope: 'CONSOLIDATED', url: 'https://x/m.pdf' }
          ]
        },
        {
          kind: 'PAT_MARGIN', fy: 'FY27',
          versions: [
            { date: '2026-05-10', lo: 10, hi: 10, change: 'INITIAL', accountingScope: 'CONSOLIDATED', url: 'https://x/oldp.pdf' },
            { date: '2026-11-10', lo: 12, hi: 12, change: 'RAISED', accountingScope: 'CONSOLIDATED', url: 'https://x/p.pdf' }
          ]
        },
        {
          kind: 'EBITDA_MARGIN', fy: 'FY27',
          versions: [
            { date: '2026-05-10', lo: 18, hi: 18, change: 'INITIAL', accountingScope: 'CONSOLIDATED', url: 'https://x/oldq.pdf' },
            { date: '2026-11-10', lo: 20, hi: 20, change: 'RAISED', accountingScope: 'CONSOLIDATED', url: 'https://x/q.pdf' }
          ]
        },
        {
          kind: 'REVENUE_GROWTH', fy: 'FY27',
          versions: [
            { date: '2026-05-10', lo: 20, hi: 20, change: 'INITIAL', accountingScope: 'CONSOLIDATED', url: 'https://x/oldr.pdf' },
            { date: '2026-11-10', lo: 25, hi: 25, change: 'RAISED', accountingScope: 'CONSOLIDATED', url: 'https://x/r.pdf' }
          ]
        }
      ],
      asOf: AS_OF
    });
    expect(dedupArrowsAndFormats.expectations.deliveredRevYoYPct).toBe(32);
    expect(dedupArrowsAndFormats.revisionSummary).toEqual({ raises: 4, cuts: 0, mixed: false });

    const nonCollapsingDistinct = evaluateBusinessMomentum({
      resultHistory: [{ periodEnd: '2026-09-30', revenueYoYPct: 20, patYoYPct: 20 }],
      guidanceFulfilment: {
        verdict: 'FULFILLING',
        revisions: [
          { direction: 'RAISED', text: 'FY27 Gross margin: 40% -> 42% (raised)', source: { url: 'https://x/g1.pdf', filingDate: '2026-11-10T09:00:00Z' } },
          { direction: 'RAISED', text: 'FY27 EBITDA margin: 40% -> 42% (raised)', source: { url: 'https://x/g2.pdf', filingDate: '2026-11-10T09:00:00Z' } },
          { direction: 'RAISED', text: 'FY27 Volume growth: 20% -> 25% (raised)', source: { url: 'https://x/v1.pdf', filingDate: '2026-11-10T09:00:00Z' } },
          { direction: 'RAISED', text: 'FY27 Order book growth: 20% -> 25% (raised)', source: { url: 'https://x/v2.pdf', filingDate: '2026-11-10T09:00:00Z' } }
        ]
      },
      asOf: AS_OF
    });
    expect(nonCollapsingDistinct.revisionSummary).toEqual({ raises: 4, cuts: 0, mixed: false });
  });

  it('contains no ticker-specific logic', () => {
    const src = fs.readFileSync(path.resolve(process.cwd(), 'backend/services/business-momentum.service.js'), 'utf8');
    for (const t of ['INOXINDIA', 'QPOWER', 'LUMAX', 'GRAVITA', 'CCL', 'SKIPPER', 'TRANSRAILL', 'TIMETECHNO']) {
      expect(src).not.toContain(t);
    }
  });

  it('marks MISSING_PRIOR_QUARTER ownership status as stale=true', () => {
    const out = evaluateBusinessMomentum({
      resultHistory: [],
      ownership: {
        status: 'MISSING_PRIOR_QUARTER',
        history: [
          { periodEnd: '2026-09-30', quarter: 'Sep 2026', promoters: 55, fiis: 12, diis: 10, valid: true },
          { periodEnd: '2026-03-31', quarter: 'Mar 2026', promoters: 60, fiis: 12, diis: 10, valid: true }
        ]
      }
    });
    expect(out.ownershipFlow.stale).toBe(true);
    expect(out.ownershipFlow.skippedQuarter).toBe(true);
  });
});
