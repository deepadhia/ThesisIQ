import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { evaluateBusinessMomentum } from '../services/business-momentum.service.js';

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
      valuation: { peRatio: 19.6, rocePct: 16.5 }
    });
    expect(m.quartersCadence).toBe('ACCELERATING');
    expect(m.regime).toBe('COMPOUNDING_STRONG');
    expect(m.proofPoints.some((p) => p.includes('+12.8%') && p.includes('+32.0%'))).toBe(true);
    expect(m.proofPoints.some((p) => p.includes('6M +22.5%'))).toBe(true);
    expect(m.cautions.some((c) => c.includes('-155 bps'))).toBe(true);
  });

  it('flags Q2 step-up with margin lag as INFLECTING_WATCH when delivery is strong but PAT/margin lags', () => {
    const m = evaluateBusinessMomentum({
      resultHistory: [
        { periodEnd: '2026-09-30', revenueYoYPct: 27.4, patYoYPct: 9.4, ebitdaMarginBpsDelta: -229 },
        { periodEnd: '2026-06-30', revenueYoYPct: 9.2, patYoYPct: -5.0 },
        { periodEnd: '2026-03-31', revenueYoYPct: 24.7, patYoYPct: 14.8 }
      ],
      thesisStatus: 'TEMPORARY_FRICTION',
      guidanceFulfilment: { verdict: 'FULFILLING', fulfilment: 'ON_TRACK', revisions: [] },
      delivery: { label: 'DELIVERS_ON_GUIDANCE', met: 2, judged: 2 },
      market: { m6ReturnPct: 38.7, m1ReturnPct: 19.3 },
      valuation: { peRatio: 80.5, rocePct: 33.5 }
    });
    expect(m.quartersCadence).toBe('INFLECTING_UP');
    expect(m.regime).toBe('INFLECTING_WATCH');
    expect(m.proofPoints.some((p) => p.includes('2/2 original guides met'))).toBe(true);
    expect(m.cautions.some((c) => c.includes('80.5x'))).toBe(true);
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
          { quarter: 'Sep 2026', promoters: 61.48, fiis: 10.31, diis: 2.41, valid: true },
          { quarter: 'Jun 2026', promoters: 66.5, fiis: 4.11, diis: 1.92, valid: true }
        ]
      },
      guidanceFulfilment: { verdict: 'PARTLY_FULFILLING', fulfilment: 'MIXED', revisions: [{ direction: 'CUT', text: '20% -> 15%' }] },
      thesisStatus: 'THESIS_CONFIRMED_BEAT'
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
          { quarter: 'Sep 2026', promoters: 55.88, fiis: 11.78, diis: 4.9, valid: true },
          { quarter: 'Jun 2026', promoters: 55.88, fiis: 12.86, diis: 5.52, valid: true },
          { quarter: 'Mar 2026', promoters: 55.88, fiis: 13.94, diis: 5.15, valid: true },
          { quarter: 'Dec 2025', promoters: 55.88, fiis: 15.75, diis: 4.71, valid: true }
        ]
      },
      thesisStatus: 'THESIS_DEVIATION',
      market: { m6ReturnPct: -4.1 }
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
          { quarter: 'Sep 2026', fiis: 30.0, diis: 45.31, valid: true },
          { quarter: 'Dec 2025', fiis: 43.65, diis: 30.0, valid: true },
        ]
      },
      guidanceFulfilment: { verdict: 'FULFILLING', fulfilment: 'AHEAD', revisions: [] },
      market: { m6ReturnPct: -20.2, m1ReturnPct: 25.1 }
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
          { quarter: 'Sep 2026', promoters: 47.48, fiis: 9.16, diis: 17.85, valid: true },
          { quarter: 'Jun 2026', promoters: 47.57, fiis: 8.54, diis: 17.56, valid: true },
          { quarter: 'Mar 2026', promoters: 47.57, fiis: 10.88, diis: 17.37, valid: true },
          { quarter: 'Dec 2025', promoters: 47.51, fiis: 11.66, diis: 16.70, valid: true },
        ]
      },
      thesisStatus: 'TEMPORARY_FRICTION',
      market: { m6ReturnPct: 23.5, m1ReturnPct: 20.0 }
    });
    expect(timetechno4Q.quartersCadence).toBe('ACCELERATING');
    expect(timetechno4Q.regime).toBe('COMPOUNDING_STRONG');

    const raisedButMarginGap = evaluateBusinessMomentum({
      resultHistory: [
        { periodEnd: '2026-09-30', revenueYoYPct: 34.5, patYoYPct: 57.8 },
        { periodEnd: '2026-06-30', revenueYoYPct: 32.9, patYoYPct: 109.2 },
        { periodEnd: '2026-03-31', revenueYoYPct: 25.1, patYoYPct: 50.9 },
      ],
      guidanceFulfilment: { verdict: 'PARTLY_FULFILLING', fulfilment: 'MIXED', outlook: 'RAISED', items: [{ kind: 'REVENUE_GROWTH', status: 'AHEAD' }], revisions: [] },
      thesisStatus: 'THESIS_CONFIRMED_BEAT',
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
          { quarter: 'Sep 2026', promoters: 59.0, fiis: 3.82, diis: 11.16, valid: true },
          { quarter: 'Dec 2025', promoters: 58.57, fiis: 3.0, diis: 20.0, valid: true },
        ]
      },
      thesisStatus: 'THESIS_CONFIRMED_BEAT',
    });
    expect(strongBusinessHeavyDiiExit.regime).toBe('MIXED_OR_DIGESTING');
  });

  it('contains no ticker-specific logic', () => {
    const src = fs.readFileSync(path.resolve(process.cwd(), 'backend/services/business-momentum.service.js'), 'utf8');
    for (const t of ['INOXINDIA', 'QPOWER', 'LUMAX', 'GRAVITA', 'CCL', 'SKIPPER', 'TRANSRAILL', 'TIMETECHNO']) {
      expect(src).not.toContain(t);
    }
  });
});
