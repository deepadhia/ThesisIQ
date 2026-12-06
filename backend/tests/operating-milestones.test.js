import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { evaluateOperatingMilestones, evaluateWeaknessWatchlist } from '../services/operating-milestones.service.js';
import { assessThesisHealth } from '../services/thesis-health-tracker.service.js';
import { buildManagementOutlookBoard } from '../services/management-outlook-board.service.js';
import { evaluateBusinessMomentum } from '../services/business-momentum.service.js';

describe('Phase 2B operating milestone chains, multi-horizon guidance, and display-only weakness watchlist', () => {
  it('chains PROPOSED_MOU -> COMMISSIONING -> ORDER -> REVENUE without double-counting repeated filings', () => {
    const out = evaluateOperatingMilestones({
      commercialDevelopments: [
        { stage: 'IN_EXECUTION', quote: 'Execution of the Savli Cryogenic Expansion phase is now in regular commercial supply.', filingDate: '2026-10-15', url: 'https://x/exec1.pdf' },
        { stage: 'IN_EXECUTION', quote: 'Commercial supply from Savli Cryogenic Expansion phase commenced in Q2.', filingDate: '2026-10-28', url: 'https://x/exec2.pdf' }
      ],
      initiatives: [
        { text: 'Signed proposed MoU with Gujarat Industrial Corp for green hydrogen skid capex.', filingDate: '2026-08-01', url: 'https://x/mou1.pdf' },
        { text: 'Board approved proposed green hydrogen skid MoU capex plan with Gujarat Industrial Corp.', filingDate: '2026-08-18', url: 'https://x/app1.pdf' },
        { text: 'Savli Cryogenic Expansion plant commissioned with full trial run completed.', filingDate: '2026-09-20', url: 'https://x/comm1.pdf' },
        { text: 'Commercial production commenced at Savli Cryogenic Expansion facility.', filingDate: '2026-09-25', url: 'https://x/comm2.pdf' },
        { text: 'Won ₹450 Cr LNG cryogenic tank order from European energy client.', filingDate: '2026-11-05', url: 'https://x/ord1.pdf' },
        { text: 'Repeat disclosure: bagged ₹450 Cr European energy LNG cryogenic tank order.', filingDate: '2026-11-12', url: 'https://x/ord2.pdf' }
      ],
      operatingHighlights: [],
      guidanceFulfilment: {
        verdict: 'FULFILLING',
        items: [{ kind: 'REVENUE_GROWTH', fy: 'FY27', status: 'ON_TRACK', guidedText: '18-22%', line: '20% YoY H1' }]
      },
      operatingOutlook: [],
      result: { periodEnd: '2026-09-30', revenueYoYPct: 27.4, patYoYPct: 9.4, ebitdaMarginBpsDelta: 30 }
    });

    // Repeated filings on same commissioning and same order collapse cleanly rather than counting 2x each
    expect(out.stagesObserved).toContain('COMMISSIONING');
    expect(out.stagesObserved).toContain('ORDER');
    expect(out.stagesObserved).toContain('REVENUE');
    const orderMilestones = out.milestones.filter((m) => m.stage === 'ORDER');
    expect(orderMilestones).toHaveLength(1);
    expect(orderMilestones[0].corroborations).toBeGreaterThanOrEqual(2);
    const commMilestones = out.milestones.filter((m) => m.stage === 'COMMISSIONING');
    expect(commMilestones).toHaveLength(1);
    expect(commMilestones[0].corroborations).toBe(2);

    expect(out.latestChanged).toBeTruthy();
    expect(out.latestChanged.stage).toBe('ORDER');
    expect(out.provesNext).toMatch(/execution.*revenue|utilization|delivery/i);
  });

  it('keeps multi-horizon (FY27 vs FY29) and physical volume vs rupee revenue commitments visibly distinct', () => {
    const out = evaluateOperatingMilestones({
      commercialDevelopments: [],
      initiatives: [],
      operatingHighlights: [
        { text: 'Composite cylinders commercial supply ramped up to 65,000 units in H1', filingDate: '2026-11-02', url: 'https://x/hl1.pdf' }
      ],
      guidanceFulfilment: {
        verdict: 'FULFILLING_AND_PROMISING',
        items: [{ kind: 'EBITDA_MARGIN', fy: 'FY27', status: 'AHEAD', guidedText: '14.5-15%', line: '15.2% H1' }]
      },
      operatingOutlook: [
        { metric: 'COMPOSITE_CYLINDER_VOLUME', unit: 'COUNT', businessScope: 'TYPE_IV_CYLINDERS', targetPeriod: 'FY27', quote: 'Targeting 40,000 Type-IV composite cylinders in FY27', url: 'https://x/g1.pdf', filingDate: '2026-11-02' },
        { metric: 'REVENUE_ABS', unit: 'INR_CRORE', businessScope: 'CONSOLIDATED', targetPeriod: 'FY29', quote: 'Targeting ₹6,500 Cr consolidated revenue by FY29', url: 'https://x/g2.pdf', filingDate: '2026-11-02' }
      ],
      targets: [
        { text: 'FY27 consolidated revenue growth 18-20%', filingDate: '2026-11-02', url: 'https://x/g1.pdf' }
      ],
      result: { periodEnd: '2026-09-30', revenueYoYPct: 31.9, patYoYPct: 26.6, ebitdaMarginBpsDelta: 45 }
    });

    expect(out.multiHorizonTargets.length).toBeGreaterThanOrEqual(2);
    expect(out.multiHorizonTargets.some((t) => t.horizon === 'FY27' && t.measure === 'VOLUME')).toBe(true);
    expect(out.multiHorizonTargets.some((t) => t.horizon === 'FY29' && t.measure === 'REVENUE')).toBe(true);
    expect(out.nextExpected).toMatch(/FY27/);
    expect(out.nextExpected).toMatch(/FY29/);
  });

  it('requires source-backed operating improvement, 2Q positive non-null PAT, valid stable holdings, and zero material deterioration for the display-only weakness watchlist flag', () => {
    const momentumStrong = evaluateBusinessMomentum({
      resultHistory: [
        { periodEnd: '2026-06-30', revenueYoYPct: 22.0, patYoYPct: 18.0, patBasis: 'OWNERS', ebitdaMarginBpsDelta: 10 },
        { periodEnd: '2026-09-30', revenueYoYPct: 28.0, patYoYPct: 24.0, patBasis: 'OWNERS', ebitdaMarginBpsDelta: 35 }
      ],
      ownership: {
        status: 'COMPARABLE',
        history: [
          { quarter: 'Sep 2026', periodEnd: '2026-09-30', promoters: 55.0, fiis: 12.5, diis: 14.2, valid: true },
          { quarter: 'Jun 2026', periodEnd: '2026-06-30', promoters: 55.0, fiis: 12.1, diis: 13.8, valid: true }
        ]
      },
      guidanceFulfilment: { verdict: 'FULFILLING', items: [{ kind: 'REVENUE_GROWTH', fy: 'FY27', status: 'ON_TRACK', guidedText: '20%', line: '25%' }] },
      market: { m6ReturnPct: -12.4, m6ExcessReturnPp: -18.5 },
      asOf: '2026-12-06T12:00:00Z'
    });
    const milestonesOk = evaluateOperatingMilestones({
      commercialDevelopments: [{ stage: 'IN_EXECUTION', quote: 'New facility commenced commercial supply.', filingDate: '2026-10-10', url: 'https://x/c.pdf' }],
      guidanceFulfilment: { verdict: 'FULFILLING', items: [{ kind: 'REVENUE_GROWTH', fy: 'FY27', status: 'ON_TRACK' }] },
      result: { periodEnd: '2026-09-30', revenueYoYPct: 28.0, patYoYPct: 24.0, ebitdaMarginBpsDelta: 35 }
    });

    const eligible = evaluateWeaknessWatchlist({
      momentum: momentumStrong,
      milestones: milestonesOk,
      market: { m6ReturnPct: -12.4, m6ExcessReturnPp: -18.5 },
      thesisStatus: 'INTACT',
      guidanceFulfilment: { verdict: 'FULFILLING' },
      result: { periodEnd: '2026-09-30', revenueYoYPct: 28.0, patYoYPct: 24.0, ebitdaMarginBpsDelta: 35 }
    });
    expect(eligible.eligible).toBe(true);
    expect(eligible.disqualifiers).toEqual([]);
    expect(eligible.context).toMatch(/FII\+DII|vs Nifty/i);

    // Margin pressure (-180 bps) with 2Q positive PAT MUST be disqualified
    const marginPressure = evaluateWeaknessWatchlist({
      momentum: momentumStrong,
      milestones: milestonesOk,
      market: { m6ReturnPct: -12.4, m6ExcessReturnPp: -18.5 },
      thesisStatus: 'INTACT',
      guidanceFulfilment: { verdict: 'FULFILLING' },
      result: { periodEnd: '2026-09-30', revenueYoYPct: 28.0, patYoYPct: 24.0, ebitdaMarginBpsDelta: -180 }
    });
    expect(marginPressure.eligible).toBe(false);
    expect(marginPressure.disqualifiers).toContain('MARGIN_COMPRESSION');

    // Missing Q1 PAT (only 1 non-null quarter) MUST be disqualified
    const missingPriorPat = evaluateBusinessMomentum({
      resultHistory: [
        { periodEnd: '2026-06-30', revenueYoYPct: 22.0, patYoYPct: null, patBasis: null },
        { periodEnd: '2026-09-30', revenueYoYPct: 28.0, patYoYPct: 24.0, patBasis: 'OWNERS' }
      ],
      ownership: {
        status: 'COMPARABLE',
        history: [
          { quarter: 'Sep 2026', periodEnd: '2026-09-30', promoters: 55.0, fiis: 12.5, diis: 14.2, valid: true },
          { quarter: 'Jun 2026', periodEnd: '2026-06-30', promoters: 55.0, fiis: 12.1, diis: 13.8, valid: true }
        ]
      },
      market: { m6ReturnPct: -12.4, m6ExcessReturnPp: -18.5 },
      asOf: '2026-12-06T12:00:00Z'
    });
    const patDisqualified = evaluateWeaknessWatchlist({
      momentum: missingPriorPat,
      milestones: milestonesOk,
      market: { m6ReturnPct: -12.4, m6ExcessReturnPp: -18.5 },
      thesisStatus: 'INTACT',
      guidanceFulfilment: { verdict: 'FULFILLING' },
      result: { periodEnd: '2026-09-30', revenueYoYPct: 28.0, patYoYPct: 24.0, ebitdaMarginBpsDelta: 35 }
    });
    expect(patDisqualified.eligible).toBe(false);
    expect(patDisqualified.disqualifiers).toContain('INSUFFICIENT_PROFIT_HISTORY');

    // Guidance cut MUST disqualify
    const cutDisqualified = evaluateWeaknessWatchlist({
      momentum: { ...momentumStrong, revisionSummary: { raises: 0, cuts: 1, mixed: false } },
      milestones: milestonesOk,
      market: { m6ReturnPct: -12.4, m6ExcessReturnPp: -18.5 },
      thesisStatus: 'INTACT',
      guidanceFulfilment: { verdict: 'AT_RISK' },
      result: { periodEnd: '2026-09-30', revenueYoYPct: 28.0, patYoYPct: 24.0, ebitdaMarginBpsDelta: 35 }
    });
    expect(cutDisqualified.eligible).toBe(false);
    expect(cutDisqualified.disqualifiers).toContain('GUIDANCE_AT_RISK_OR_CUT');
  });

  it('carries INTRADAY_RELEASE_MIXED_DAILY_BAR flag into board market metadata', () => {
    const h = assessThesisHealth({
      stock: { ticker: 'INTRADAYCO', company_name: 'Intraday Co' },
      snapshots: [],
      filings: [],
      reaction: {
        reaction: {
          status: 'OBSERVED',
          baseline: { date: '2026-11-10' },
          latest: { date: '2026-11-11', returnPct: 4.5 },
          windows: { D5: { excessReturnPp: 2.1 } },
          horizonReturns: { M6: { returnPct: 12.0, excessReturnPp: 5.0 } },
          flags: ['OBSERVED_ASSOCIATION_NOT_CAUSATION', 'INTRADAY_RELEASE_MIXED_DAILY_BAR']
        }
      }
    });
    expect(h.market.intradayRelease).toBe(true);
    const board = buildManagementOutlookBoard({
      evidence: { stocks: [{ ticker: 'INTRADAYCO', companyName: 'Intraday Co', guidance: {}, commentary: {} }] },
      health: { stocks: [h] },
      fulfilment: []
    });
    expect(board.stocks[0].market.intradayRelease).toBe(true);
  });

  it('recognizes regulatory approvals, colon-formatted order wins, capacity utilization, and normalizes horizon tokens cleanly', () => {
    const out = evaluateOperatingMilestones({
      initiatives: [
        { text: 'Hydrogen segment: PESO approval for 250-litre Type 4 composite hydrogen cylinders', filingDate: '2026-10-05', url: 'https://x/a.pdf' }
      ],
      operatingHighlights: [
        { text: 'PSE order: 73 crore for Type 4 composite CNG mobile storage cascades', filingDate: '2026-11-05', url: 'https://x/b.pdf' },
        { text: 'Copper segment operated at 50% capacity utilization with sales increasing by 12%', filingDate: '2026-11-10', url: 'https://x/c.pdf' }
      ],
      operatingOutlook: [
        { metric: 'REVENUE_GROWTH_PCT', targetPeriod: 'FY2026-27', quote: 'Revenue growth target for FY2026-27 is 20%', url: 'https://x/b.pdf' },
        { metric: 'REVENUE_GROWTH_PCT', targetPeriod: 'UNRESOLVED', quote: 'Steady growth over time', url: 'https://x/b.pdf' }
      ]
    });
    expect(out.stagesObserved).toEqual(['APPROVAL', 'ORDER', 'REVENUE']);
    expect(out.multiHorizonTargets.map((t) => t.horizon)).toEqual(['FY27']);
  });

  it('prevents live MoU/currency/paraphrase duplicates, keeps Phase 1 vs Phase 2 distinct, preserves multi-year N_YEARS_FROM_FYxx horizons and PAT/ROCE/tons/margin measures, and closes skipped-quarter/patBasis/null weakness holes', () => {
    // 1. Live Gujarat MoU paraphrase + mixed currency format + concise subset + >90d repeat + distinct Phase 1 vs Phase 2 + received order
    const dedup = evaluateOperatingMilestones({
      initiatives: [
        { text: 'Signing of a ₹500 crore MoU with Gujarat Government to invest in Savli and Kandla facilities for space-sector and advanced cryogenic manufacturing', filingDate: '2026-12-03T10:46:53Z', url: 'https://x/m1.pdf' },
        { text: 'MoU with Gujarat Government for ₹500 crore investment to strengthen advanced engineering and manufacturing capabilities at Savli (Vadodara) and Kandla (Kutch)', filingDate: '2026-12-03T10:49:50Z', url: 'https://x/m2.pdf' },
        { text: 'Won ₹450 Cr LNG cryogenic tank order from European energy client for Q4 delivery.', filingDate: '2026-07-01', url: 'https://x/o1.pdf' },
        { text: 'Bagged INR 450 crore LNG cryogenic tank order from European energy client.', filingDate: '2026-10-15', url: 'https://x/o2.pdf' },
        { text: 'Bagged European LNG tank order.', filingDate: '2026-10-20', url: 'https://x/o3.pdf' },
        { text: 'Received another export order for cryogenic tanks worth INR 210 crores.', filingDate: '2026-11-01', url: 'https://x/o4.pdf' },
        { text: 'Commissioned 500 MW NTPC solar facility Phase 1.', filingDate: '2026-09-01', url: 'https://x/p1.pdf' },
        { text: 'Commissioned 500 MW NTPC solar facility Phase 2.', filingDate: '2026-10-01', url: 'https://x/p2.pdf' }
      ]
    });
    expect(dedup.milestones.filter((m) => m.stage === 'PROPOSED_MOU')).toHaveLength(1);
    expect(dedup.milestones.filter((m) => m.stage === 'PROPOSED_MOU')[0].corroborations).toBe(2);
    expect(dedup.milestones.filter((m) => m.stage === 'ORDER')).toHaveLength(2); // 450 Cr (3 filings) + 210 Cr received export order
    expect(dedup.milestones.filter((m) => m.stage === 'COMMISSIONING')).toHaveLength(2); // Phase 1 & Phase 2 stay separate

    // 2. THREE_YEARS_FROM_FY27 / FIVE_YEARS_FROM_FY27 / "account" substring / PAT / ROCE / tons / FY 2026 to FY 2028 / GROWTH vs ABS
    const multi = evaluateOperatingMilestones({
      operatingOutlook: [
        { metric: 'REVENUE_ABS', unit: 'INR_CRORE', targetPeriod: 'FY27', quote: 'Targeting ₹800 Cr cylinder revenue in FY27', url: 'https://x/1.pdf' },
        { metric: 'REVENUE_GROWTH_PCT', unit: 'PERCENT', targetPeriod: 'FY27', quote: 'Targeting 22% revenue growth in FY27', url: 'https://x/1.pdf' },
        { metric: 'REVENUE_ABS', unit: 'INR_CRORE', targetPeriod: 'THREE_YEARS_FROM_FY27', quote: 'Targeting ₹2,500 crores composites revenue in 3 years from FY27', url: 'https://x/1.pdf' },
        { metric: 'REVENUE_ABS', unit: 'INR_CRORE', targetPeriod: 'FIVE_YEARS_FROM_FY27', quote: 'Targeting ₹4,000 crores composites revenue in 5 years from FY27', url: 'https://x/1.pdf' },
        { metric: 'ebitda_margin_improvement', unit: 'PERCENT', targetPeriod: '2027-28', quote: '1% EBITDA benefit on account of power savings in 2027-28', url: 'https://x/1.pdf' },
        { metric: 'ROCE_PCT', unit: 'PERCENT', targetPeriod: 'FY28', quote: 'Aiming for 20% ROCE in FY28', url: 'https://x/1.pdf' },
        { metric: 'PAT_ABS', unit: 'INR_CRORE', targetPeriod: 'FY28', quote: 'Targeting ₹800 Cr PAT in FY28', url: 'https://x/1.pdf' },
        { metric: 'CAPACITY', unit: 'TONS', targetPeriod: 'FY29', quote: 'Expanding capacity to 600,000 tons by FY29', url: 'https://x/1.pdf' }
      ],
      targets: [
        { text: 'Targeting doubling revenue from FY 2026 to FY 2028', url: 'https://x/2.pdf' }
      ]
    });
    expect(multi.multiHorizonTargets.some((t) => /3Y FROM FY27/i.test(t.horizon))).toBe(true);
    expect(multi.multiHorizonTargets.some((t) => /5Y FROM FY27/i.test(t.horizon))).toBe(true);
    expect(multi.multiHorizonTargets.some((t) => t.horizon === 'FY27' && t.measure === 'REVENUE_GROWTH')).toBe(true);
    expect(multi.multiHorizonTargets.some((t) => t.horizon === 'FY27' && t.measure === 'REVENUE')).toBe(true);
    expect(multi.multiHorizonTargets.some((t) => t.measure === 'MARGIN' && /account/i.test(t.text))).toBe(true);
    expect(multi.multiHorizonTargets.some((t) => t.measure === 'ROCE')).toBe(true);
    expect(multi.multiHorizonTargets.some((t) => t.measure === 'PAT')).toBe(true);
    expect(multi.multiHorizonTargets.some((t) => t.measure === 'VOLUME' && /tons/i.test(t.text))).toBe(true);
    expect(multi.multiHorizonTargets.some((t) => t.horizon === 'FY26–28')).toBe(true);

    // 3. Weakness check: skipped Q1 gap, GROUP->OWNERS patBasis flip, and null result.patYoYPct MUST all disqualify
    const baseOw = {
      status: 'COMPARABLE',
      history: [
        { quarter: 'Sep 2026', periodEnd: '2026-09-30', promoters: 55, fiis: 12.5, diis: 14.2, valid: true },
        { quarter: 'Jun 2026', periodEnd: '2026-06-30', promoters: 55, fiis: 12.0, diis: 13.8, valid: true }
      ]
    };
    const milestonesOk = evaluateOperatingMilestones({
      commercialDevelopments: [{ stage: 'IN_EXECUTION', quote: 'Regular commercial supply active.', url: 'https://x/r.pdf' }]
    });

    const skippedQ1 = evaluateWeaknessWatchlist({
      momentum: evaluateBusinessMomentum({
        resultHistory: [
          { periodEnd: '2026-03-31', revenueYoYPct: 22, patYoYPct: 20, patBasis: 'OWNERS' },
          { periodEnd: '2026-09-30', revenueYoYPct: 25, patYoYPct: 24, patBasis: 'OWNERS' }
        ],
        ownership: baseOw,
        guidanceFulfilment: { verdict: 'FULFILLING' },
        market: { m6ReturnPct: -12, m6ExcessReturnPp: -18 },
        asOf: '2026-12-06T12:00:00Z'
      }),
      milestones: milestonesOk,
      market: { m6ReturnPct: -12, m6ExcessReturnPp: -18 },
      thesisStatus: 'INTACT',
      guidanceFulfilment: { verdict: 'FULFILLING' },
      result: { periodEnd: '2026-09-30', revenueYoYPct: 25, patYoYPct: 24, ebitdaMarginBpsDelta: 10 }
    });
    expect(skippedQ1.eligible).toBe(false);
    expect(skippedQ1.disqualifiers).toContain('INSUFFICIENT_PROFIT_HISTORY');

    const patBasisFlip = evaluateWeaknessWatchlist({
      momentum: evaluateBusinessMomentum({
        resultHistory: [
          { periodEnd: '2026-06-30', revenueYoYPct: 22, patYoYPct: 20, patBasis: 'GROUP' },
          { periodEnd: '2026-09-30', revenueYoYPct: 25, patYoYPct: 24, patBasis: 'OWNERS' }
        ],
        ownership: baseOw,
        guidanceFulfilment: { verdict: 'FULFILLING' },
        market: { m6ReturnPct: -12, m6ExcessReturnPp: -18 },
        asOf: '2026-12-06T12:00:00Z'
      }),
      milestones: milestonesOk,
      market: { m6ReturnPct: -12, m6ExcessReturnPp: -18 },
      thesisStatus: 'INTACT',
      guidanceFulfilment: { verdict: 'FULFILLING' },
      result: { periodEnd: '2026-09-30', revenueYoYPct: 25, patYoYPct: 24, ebitdaMarginBpsDelta: 10 }
    });
    expect(patBasisFlip.eligible).toBe(false);
    expect(patBasisFlip.disqualifiers).toContain('INSUFFICIENT_PROFIT_HISTORY');

    const nullResultPat = evaluateWeaknessWatchlist({
      momentum: evaluateBusinessMomentum({
        resultHistory: [
          { periodEnd: '2026-06-30', revenueYoYPct: 22, patYoYPct: 20, patBasis: 'OWNERS' },
          { periodEnd: '2026-09-30', revenueYoYPct: 25, patYoYPct: 24, patBasis: 'OWNERS' }
        ],
        ownership: baseOw,
        guidanceFulfilment: { verdict: 'FULFILLING' },
        market: { m6ReturnPct: -12, m6ExcessReturnPp: -18 },
        asOf: '2026-12-06T12:00:00Z'
      }),
      milestones: milestonesOk,
      market: { m6ReturnPct: -12, m6ExcessReturnPp: -18 },
      thesisStatus: 'INTACT',
      guidanceFulfilment: { verdict: 'FULFILLING' },
      result: { periodEnd: '2026-09-30', revenueYoYPct: 25, patYoYPct: null, ebitdaMarginBpsDelta: 10 }
    });
    expect(nullResultPat.eligible).toBe(false);
    expect(nullResultPat.disqualifiers).toContain('EARNINGS_NOT_GROWING');
  });

  it('contains no ticker-specific logic', () => {
    const src = fs.readFileSync(path.resolve(process.cwd(), 'backend/services/operating-milestones.service.js'), 'utf8');
    for (const t of ['TIMETECHNO', 'INOXINDIA', 'JSLL', 'HBLENGINE', 'SKIPPER', 'GRAVITA', 'LUMAX']) {
      expect(src).not.toContain(t);
    }
  });

  it('classifies CYLINDER_BUSINESS_REVENUE INR_CR as REVENUE rather than VOLUME, and distinguishes EBITDA/PAT/CAPEX/VOLUME targets from text', () => {
    const out = evaluateOperatingMilestones({
      operatingOutlook: [
        {
          quote: 'Now, as far as business is concerned, I mentioned to you this year we are estimating business of around INR800 crores to INR900 crores of this testing.',
          url: 'https://nsearchives.nseindia.com/corporate/t1.pdf',
          metric: 'CYLINDER_BUSINESS_REVENUE',
          unit: 'INR_CR',
          targetPeriod: 'FY27'
        },
        {
          quote: 'Consolidated volume growth >15% in FY27 across composite & industrial segments',
          url: 'https://nsearchives.nseindia.com/corporate/t1.pdf',
          metric: 'CONSOLIDATED_VOLUME_GROWTH',
          unit: 'PERCENT',
          targetPeriod: 'FY27'
        }
      ],
      targets: [
        { text: 'INR 1,100 crores plus PAT by FY28', url: 'https://nsearchives.nseindia.com/corporate/t2.pdf' },
        { text: 'EBITDA: INR 1,000 crore for FY 28', url: 'https://nsearchives.nseindia.com/corporate/t2.pdf' },
        { text: 'Capacity road map: 600,000 tons by FY29', url: 'https://nsearchives.nseindia.com/corporate/t2.pdf' },
        { text: 'Maintenance and brownfield capex: maximum 250 crore per year from FY27 onwards', url: 'https://nsearchives.nseindia.com/corporate/t2.pdf' }
      ]
    });
    expect(out.multiHorizonTargets.find((t) => t.text.includes('INR800'))?.measure).toBe('REVENUE');
    expect(out.multiHorizonTargets.find((t) => t.text.includes('volume growth'))?.measure).toBe('VOLUME');
    expect(out.multiHorizonTargets.find((t) => t.text.includes('1,100 crores plus PAT'))?.measure).toBe('PAT');
    expect(out.multiHorizonTargets.find((t) => t.text.includes('EBITDA: INR 1,000'))?.measure).toBe('EBITDA');
    expect(out.multiHorizonTargets.find((t) => t.text.includes('600,000 tons'))?.measure).toBe('VOLUME');
    expect(out.multiHorizonTargets.find((t) => t.text.includes('brownfield capex'))?.measure).toBe('CAPEX');
  });

  it('rejects weakness eligibility on MISSING_PRIOR_QUARTER, null FII/DII instSpan, and explicit null result.revenueYoYPct', () => {
    const baseInput = {
      market: { m6ReturnPct: -12, m6ExcessReturnPp: -15 },
      milestones: { stagesObserved: ['COMMISSIONING'], latestChanged: { stage: 'COMMISSIONING' } },
      thesisStatus: 'INTACT',
      guidanceFulfilment: { verdict: 'FULFILLING' },
      result: { revenueYoYPct: 18, patYoYPct: 15, ebitdaMarginBpsDelta: 40 },
      momentum: {
        quarterSeries: [
          { periodEnd: '2026-06-30', patYoYPct: 12, patBasis: 'OWNERS' },
          { periodEnd: '2026-09-30', patYoYPct: 15, patBasis: 'OWNERS' }
        ],
        expectations: { deliveredRevYoYPct: 18, deliveredPatYoYPct: 15 },
        ownershipFlow: { stale: false, skippedQuarter: false, promoter1q: 0, instSpan: 0.4, fiiSpan: 0.2, fiiTurningUp: false },
        revisionSummary: { cuts: 0 },
        quartersCadence: 'ACCELERATING'
      }
    };

    const skippedRes = evaluateWeaknessWatchlist({
      ...baseInput,
      momentum: {
        ...baseInput.momentum,
        ownershipFlow: { ...baseInput.momentum.ownershipFlow, stale: true, skippedQuarter: true }
      }
    });
    expect(skippedRes.eligible).toBe(false);
    expect(skippedRes.disqualifiers).toContain('OWNERSHIP_UNAVAILABLE_OR_STALE');

    const nullInstRes = evaluateWeaknessWatchlist({
      ...baseInput,
      momentum: {
        ...baseInput.momentum,
        ownershipFlow: { ...baseInput.momentum.ownershipFlow, instSpan: null, fiiSpan: null }
      }
    });
    expect(nullInstRes.eligible).toBe(false);
    expect(nullInstRes.disqualifiers).toContain('OWNERSHIP_UNAVAILABLE_OR_STALE');

    const nullRevRes = evaluateWeaknessWatchlist({
      ...baseInput,
      result: { revenueYoYPct: null, patYoYPct: 15, ebitdaMarginBpsDelta: 40 }
    });
    expect(nullRevRes.eligible).toBe(false);
    expect(nullRevRes.disqualifiers).toContain('EARNINGS_NOT_GROWING');
  });

  it('does not promote proposed/expected facilities or generic customer exploring bullets to COMMISSIONING/PROPOSED_MOU/REVENUE, and fixes financial year March -> FY', () => {
    const out = evaluateOperatingMilestones({
      initiatives: [
        { text: 'Proposed 1,27,359 sq. ft. facility consolidation, commercial operations expected by May 2027', filingDate: '2026-11-10' },
        { text: 'Building mega accounts with existing customers and exploring cross-selling opportunities', filingDate: '2026-11-10' },
        { text: 'Capacity utilization expected with key OEMs over the next 2 years', filingDate: '2026-11-10' }
      ],
      operatingOutlook: [
        { quote: 'ISRO equipment delivery: by next financial year March 2028.', url: 'https://nsearchives.nseindia.com/corporate/i.pdf', metric: 'ORDER_DELIVERY' },
        { quote: 'Order execution in Phase I and Phase II', url: 'https://nsearchives.nseindia.com/corporate/s.pdf', metric: 'REVENUE', targetPeriod: 'PHASE I AND PHASE II' },
        { quote: 'Margin expansion post-capex', url: 'https://nsearchives.nseindia.com/corporate/q.pdf', metric: 'EBITDA_MARGIN', targetPeriod: 'POST-CAPEX' }
      ]
    });
    expect(out.stagesObserved).not.toContain('COMMISSIONING');
    expect(out.stagesObserved).not.toContain('REVENUE');
    expect(out.milestones.some((m) => /cross-selling/i.test(m.summary))).toBe(false);
    expect(out.multiHorizonTargets.find((t) => /March 2028/i.test(t.text))?.horizon).toBe('FY28');
    expect(out.multiHorizonTargets.some((t) => /PHASE I|POST-CAPEX/i.test(t.horizon))).toBe(false);
  });
});
