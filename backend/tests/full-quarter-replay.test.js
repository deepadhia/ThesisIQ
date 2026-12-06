import { describe, expect, it, vi } from 'vitest';
import { evaluateBusinessMomentum } from '../services/business-momentum.service.js';
import { evaluateOperatingMilestones, evaluateWeaknessWatchlist } from '../services/operating-milestones.service.js';
import { auditQuarterAlerts } from '../services/quarter-alert-audit.service.js';
import { evaluateNarrowMilestoneTrigger, classifyDirectEvent } from '../services/allocation-relevance.service.js';
import { runFullQuarterShadowReplay } from '../services/full-quarter-replay.service.js';

describe('Phase 3 release-gate: 10 brief scenarios & read-only full-quarter shadow replay', () => {
  it('Scenario 1-4: preserves Time Technoplast multi-horizon/measure targets, INOX proposed MoU dedup, order->commissioning progression, and mixed guidance', () => {
    // 1. Time Technoplast multi-horizon + multi-measure separation
    const timeMilestones = evaluateOperatingMilestones({
      commercialDevelopments: [
        { quote: 'Board approved composite cylinders Phase 2 capex expansion for ₹250 Cr', filingDate: '2026-10-12T10:00:00Z', url: 'https://nsearchives.nseindia.com/corporate/t1.pdf' }
      ],
      operatingOutlook: [
        { metric: 'CYLINDER_BUSINESS_REVENUE', unit: 'INR_CR', businessScope: 'CONSOLIDATED', targetPeriod: 'FY27', quote: '₹800-900 Cr composites revenue in FY27', url: 'https://nsearchives.nseindia.com/corporate/t1.pdf' },
        { metric: 'COMPOSITES_VOLUME_GROWTH', unit: 'PERCENT', businessScope: 'SEGMENT:COMPOSITES', targetPeriod: 'FY27', quote: '25-30% composite volume growth in FY27', url: 'https://nsearchives.nseindia.com/corporate/t1.pdf' },
        { metric: 'CONSOLIDATED_REVENUE', unit: 'INR_CR', businessScope: 'CONSOLIDATED', targetPeriod: '3_YEARS_FROM_FY27', quote: 'Targeting ₹2,500 Cr in 3 years from FY27', url: 'https://nsearchives.nseindia.com/corporate/t1.pdf' },
        { metric: 'CONSOLIDATED_REVENUE', unit: 'INR_CR', businessScope: 'CONSOLIDATED', targetPeriod: '5_YEARS_FROM_FY27', quote: 'Longer-term ambition ₹4,000 Cr in 5 years from FY27', url: 'https://nsearchives.nseindia.com/corporate/t1.pdf' }
      ]
    });
    expect(timeMilestones.latestChanged?.stage).toBe('APPROVAL');
    expect(timeMilestones.multiHorizonTargets.map((g) => `${g.horizon}:${g.measure}`)).toEqual(
      expect.arrayContaining(['FY27:REVENUE', 'FY27:VOLUME', '3Y from FY27:REVENUE', '5Y from FY27:REVENUE'])
    );

    // 2. INOX-style proposed ₹500 Cr MoU deduplication across press release & earnings deck
    const inoxMilestones = evaluateOperatingMilestones({
      commercialDevelopments: [
        { quote: 'Signed non-binding MoU for ₹500 Cr cryogenic capex in Gujarat', filingDate: '2026-09-20T09:00:00Z', url: 'https://nsearchives.nseindia.com/corporate/i1.pdf' },
        { quote: 'Reiterated MoU for Rs 500 crore cryogenic expansion in Gujarat', filingDate: '2026-11-12T15:00:00Z', url: 'https://nsearchives.nseindia.com/corporate/i2.pdf' }
      ]
    });
    expect(inoxMilestones.latestChanged?.stage).toBe('PROPOSED_MOU');
    expect(inoxMilestones.latestChanged?.corroborations).toBe(2);
    expect(inoxMilestones.stagesObserved).toEqual(['PROPOSED_MOU']);

    // 3. Order followed by execution/commissioning keeps both lifecycle stages distinct
    const progression = evaluateOperatingMilestones({
      commercialDevelopments: [
        { quote: 'Received ₹180 Cr railway kavach order', filingDate: '2026-09-05T10:00:00Z', url: 'https://nsearchives.nseindia.com/corporate/p1.pdf' },
        { quote: 'Commissioned new manufacturing line for kavach deliveries', filingDate: '2026-11-18T10:00:00Z', url: 'https://nsearchives.nseindia.com/corporate/p2.pdf' }
      ]
    });
    expect(progression.stagesObserved).toEqual(expect.arrayContaining(['COMMISSIONING', 'ORDER']));

    // 4. Mixed guidance revision (raise on margin + cut on revenue) is never collapsed
    const mixedMomentum = evaluateBusinessMomentum({
      resultHistory: [],
      ownership: null,
      guidanceFulfilment: {
        verdict: 'PARTLY_FULFILLING',
        outlook: 'MIXED',
        items: [
          { kind: 'MARGIN', status: 'AHEAD', fy: 'FY27', guidedText: '28% vs 26% prior', line: 'EBITDA margin guide raised 26% -> 28%', source: { filingDate: '2026-11-12' } },
          { kind: 'REVENUE_GROWTH', status: 'BEHIND', fy: 'FY27', guidedText: '18% vs 25% prior', line: 'Revenue growth guide cut 25% -> 18%', source: { filingDate: '2026-11-12' } }
        ]
      },
      trajectoryTracks: [
        {
          kind: 'EBITDA_MARGIN',
          fy: 'FY27',
          accountingScope: 'CONSOLIDATED',
          versions: [
            { id: 'm1', lo: 26, hi: 26, date: '2026-08-10', url: 'https://nse.example/q1.pdf' },
            { id: 'm2', lo: 28, hi: 28, change: 'RAISED', date: '2026-11-12', url: 'https://nse.example/q2.pdf' }
          ]
        },
        {
          kind: 'REVENUE_GROWTH',
          fy: 'FY27',
          accountingScope: 'CONSOLIDATED',
          versions: [
            { id: 'r1', lo: 25, hi: 25, date: '2026-08-10', url: 'https://nse.example/q1.pdf' },
            { id: 'r2', lo: 18, hi: 18, change: 'CUT', date: '2026-11-12', url: 'https://nse.example/q2.pdf' }
          ]
        }
      ]
    });
    expect(mixedMomentum.revisionSummary.raises).toBe(1);
    expect(mixedMomentum.revisionSummary.cuts).toBe(1);
    expect(mixedMomentum.expectations.guidedGrowthSummary).toMatch(/18%|28%/);
  });

  it('Scenario 5-10: enforces JSLL standalone comparatives, HBL AGM!=concall, cover-letter separation, missing PAT, stale ownership & unseen layout generalization', () => {
    // 5. JSLL standalone comparatives remain distinct when consistent STANDALONE scope exists
    const jsll = evaluateBusinessMomentum({
      resultHistory: [
        { quarter: 'Q2 FY27', periodEnd: '2026-09-30', statementScope: 'STANDALONE', revenueCr: 180, revenueYoYPct: 28.6, patCr: 22, patYoYPct: 37.5, ebitdaMarginPct: 19.5, patBasis: 'OWNERS', sourceStatus: 'VERIFIED' },
        { quarter: 'Q1 FY27', periodEnd: '2026-06-30', statementScope: 'STANDALONE', revenueCr: 165, revenueYoYPct: 24.0, patCr: 20, patYoYPct: 25.0, ebitdaMarginPct: 19.0, patBasis: 'OWNERS', sourceStatus: 'VERIFIED' }
      ]
    });
    expect(jsll.quarterSeries).toHaveLength(2);
    expect(jsll.expectations.deliveredRevYoYPct).toBe(28.6);

    // 6 & 7. HBL AGM != concall coverage + cover letter pointing to results PDF is properly audited as RESULTS
    const agmVsCall = auditQuarterAlerts({
      expected: [
        { ticker: 'HBLENGINE', filedAt: '2026-09-25T10:00:00Z', title: 'Proceedings of 34th Annual General Meeting (AGM)', url: 'https://nsearchives.nseindia.com/corporate/HBL_AGM.pdf' },
        { ticker: 'UNSEENCO', filedAt: '2026-11-15T10:00:00Z', title: 'Cover Letter: Outcome & Unaudited Financial Results', url: 'https://nsearchives.nseindia.com/corporate/UNSEEN_results.pdf', text: 'Financial results for the quarter ended September 30, 2026' }
      ],
      stored: [],
      now: new Date('2026-12-06T12:00:00Z')
    });
    expect(agmVsCall.items.filter((i) => i.ticker === 'HBLENGINE')).toHaveLength(0);
    expect(agmVsCall.items.find((i) => i.ticker === 'UNSEENCO')?.kind).toBe('RESULTS');

    // 8 & 9. Missing PAT + missing DII withhold profit verdict, combined FII+DII & weakness eligibility
    const incomplete = evaluateBusinessMomentum({
      resultHistory: [
        { quarter: 'Q2 FY27', periodEnd: '2026-09-30', statementScope: 'CONSOLIDATED', revenueCr: 410, revenueYoYPct: 22.0, patCr: null, patYoYPct: null, ebitdaMarginPct: 18.2, patBasis: null, sourceStatus: 'VERIFIED' },
        { quarter: 'Q1 FY27', periodEnd: '2026-06-30', statementScope: 'CONSOLIDATED', revenueCr: 390, revenueYoYPct: 19.0, patCr: 38, patYoYPct: 14.0, ebitdaMarginPct: 18.0, patBasis: 'OWNERS', sourceStatus: 'VERIFIED' }
      ],
      ownership: {
        status: 'OK',
        history: [
          { periodEnd: '2026-09-30', quarter: 'Sep 2026', promoters: 60.0, fiis: 12.5, diis: null, valid: true },
          { periodEnd: '2026-06-30', quarter: 'Jun 2026', promoters: 60.0, fiis: 12.0, diis: 9.0, valid: true }
        ]
      }
    });
    expect(incomplete.expectations.deliveredRevYoYPct).toBe(22.0);
    expect(incomplete.expectations.deliveredPatYoYPct).toBeNull();
    expect(incomplete.ownershipFlow.instSpan).toBeNull();

    const weakness = evaluateWeaknessWatchlist({
      market: { m6ReturnPct: -18, m6ExcessReturnPp: -12 },
      momentum: incomplete,
      milestones: { stagesObserved: ['ORDER'], latestChanged: { stage: 'ORDER' } },
      thesisStatus: 'INTACT',
      result: { revenueYoYPct: 22, patYoYPct: null }
    });
    expect(weakness.eligible).toBe(false);
    expect(weakness.disqualifiers).toEqual(expect.arrayContaining(['INSUFFICIENT_PROFIT_HISTORY', 'OWNERSHIP_UNAVAILABLE_OR_STALE']));

    // 10. Unseen generic company generalizes with zero ticker branches
    const unseen = evaluateBusinessMomentum({
      resultHistory: [
        { quarter: 'Q2 FY27', periodEnd: '2026-09-30', statementScope: 'CONSOLIDATED', revenueCr: 300, revenueYoYPct: 25.0, patCr: 35, patYoYPct: 40.0, ebitdaMarginPct: 21.0, patBasis: 'OWNERS', sourceStatus: 'VERIFIED' },
        { quarter: 'Q1 FY27', periodEnd: '2026-06-30', statementScope: 'CONSOLIDATED', revenueCr: 280, revenueYoYPct: 20.0, patCr: 31, patYoYPct: 30.0, ebitdaMarginPct: 20.5, patBasis: 'OWNERS', sourceStatus: 'VERIFIED' }
      ],
      ownership: {
        status: 'OK',
        history: [
          { periodEnd: '2026-09-30', quarter: 'Sep 2026', promoters: 65.0, fiis: 10.2, diis: 8.4, valid: true },
          { periodEnd: '2026-06-30', quarter: 'Jun 2026', promoters: 65.0, fiis: 9.8, diis: 8.1, valid: true }
        ]
      }
    });
    expect(unseen.regime).toBe('COMPOUNDING_STRONG');
    expect(unseen.ownershipFlow.instSpan).toBeCloseTo(0.7, 2);
  });

  it('runFullQuarterShadowReplay runs read-only over >=95 days, checks all invariants & separates native vs OCR/audio latency', async () => {
    const mockDb = {
      query: vi.fn(async (sql) => {
        const s = String(sql);
        if (/^\s*(?:INSERT|UPDATE|DELETE|ALTER|DROP|TRUNCATE|CREATE)\b/i.test(s)) {
          throw new Error(`Read-only replay attempted mutation: ${s.slice(0, 80)}`);
        }
        if (/FROM corporate_announcements\b/i.test(s)) {
          return {
            rows: [
              {
                id: 'a1', ticker: 'TIMETECHNO', source_id: 'nse-1',
                title: 'Outcome of Board Meeting - Financial Results Q2 FY27',
                attachment_url: 'https://nsearchives.nseindia.com/corporate/TIME_Q2.pdf',
                filing_date: '2026-11-10T10:00:00.000Z', created_at: '2026-11-10T10:08:00.000Z',
                status: 'ignored', priority: 'HIGH', summary: 'Q2 consolidated results',
                deep_dive_status: 'completed', sent_to_telegram: true, filing_category: 'QUARTERLY_EARNINGS',
                event_analysis: {
                  alert_sent_at: '2026-11-10T10:25:00.000Z',
                  extraction_mode: 'native_pdf',
                  verdict: { action: 'BUY / ACCUMULATE' }
                }
              },
              {
                id: 'a2', ticker: 'INOXINDIA', source_id: 'nse-2',
                title: 'Transcript of Q2 FY27 Earnings Conference Call',
                attachment_url: 'https://nsearchives.nseindia.com/corporate/INOX_call.mp3',
                filing_date: '2026-11-14T11:00:00.000Z', created_at: '2026-11-14T11:12:00.000Z',
                status: 'ignored', priority: 'MEDIUM', summary: 'Q2 concall transcript & audio',
                deep_dive_status: 'completed', sent_to_telegram: true, filing_category: 'CONFERENCE_CALL',
                event_analysis: {
                  alert_sent_at: '2026-11-14T12:05:00.000Z',
                  extraction_mode: 'audio_whisper',
                  verdict: { action: 'HOLD / MONITOR' }
                }
              },
              {
                id: 'a3', ticker: 'TIMETECHNO', source_id: 'nse-3',
                title: 'Intimation of Commercial Production Commenced at Composites Facility',
                attachment_url: 'https://nsearchives.nseindia.com/corporate/TIME_comm.pdf',
                filing_date: '2026-11-22T09:00:00.000Z', created_at: '2026-11-22T09:06:00.000Z',
                status: 'ignored', priority: 'MEDIUM', summary: 'Commercial production commenced for Type-IV composite cylinders.',
                deep_dive_status: 'not_required', sent_to_telegram: false, filing_category: 'CAPEX_COMMISSIONING',
                event_analysis: {
                  board_pending: true,
                  board_item: { ticker: 'TIMETECHNO', kinds: ['CAPEX_COMMISSIONING'], gist: 'capex commissioning, size unknown.' }
                }
              }
            ]
          };
        }
        return { rows: [] };
      })
    };

    const mockBoard = {
      stocks: [
        { id: 's1', ticker: 'TIMETECHNO', company_name: 'Time Technoplast Ltd', category: 'Core' },
        { id: 's2', ticker: 'INOXINDIA', company_name: 'INOX India Ltd', category: 'Core' }
      ],
      portfolioRows: [
        {
          ticker: 'TIMETECHNO',
          result: { statementScope: 'CONSOLIDATED' },
          momentum: {
            quarterSeries: [
              { periodEnd: '2026-06-30', patYoYPct: 14, patBasis: 'OWNERS' },
              { periodEnd: '2026-09-30', patYoYPct: 18, patBasis: 'OWNERS' }
            ],
            revisionSummary: { details: [] },
            expectations: { valuationFresh: false, impliedGrowthStatus: 'STALE', peRatio: null, valuationAsOf: null, impliedGrowthPct: null }
          },
          milestones: { latestChanged: { stage: 'APPROVAL' }, milestones: [], multiHorizonTargets: [] },
          weaknessCheck: { eligible: false, disqualifiers: ['NOT_IN_WEAKNESS'] }
        }
      ],
      snapshotScopes: [
        { ticker: 'TIMETECHNO', periodEnd: '2026-09-30', accountingScope: 'CONSOLIDATED' }
      ]
    };

    const report = await runFullQuarterShadowReplay({
      database: mockDb,
      since: '2026-09-01',
      until: '2026-12-06',
      boardDataLoader: async () => mockBoard
    });

    expect(report.readOnlyVerified).toBe(true);
    expect(report.telegramSendsAttempted).toBe(0);
    expect(report.windowDays).toBeGreaterThanOrEqual(95);
    expect(report.gates.unsupportedNumericClaims).toEqual([]);
    expect(report.gates.duplicateCounts).toEqual([]);
    expect(report.gates.scopeSwaps).toEqual([]);
    expect(report.gates.missedCriticalEvents).toEqual([]);
    expect(report.latency.nativePdf.n).toBe(1);
    expect(report.latency.ocrOrAudio.n).toBe(1);
    expect(report.narrowTriggerCandidates.map((c) => c.sourceId)).toContain('nse-3');
  });

  it('narrow milestone trigger pushes confirmed commissioning / statutory approvals / first commercial order, keeps exploratory MoU boarded', () => {
    const mou = evaluateNarrowMilestoneTrigger({
      category: 'CAPEX_COMMISSIONING',
      title: 'Execution of Memorandum of Understanding (MoU) for proposed renewable expansion',
      summary: 'Company signed a non-binding MoU under evaluation for potential greenfield capex.'
    });
    expect(mou.match).toBe(false);

    // Future-planned commencement inside an exploratory MoU MUST NOT bypass the exploratory guard
    const futureMou = evaluateNarrowMilestoneTrigger({
      category: 'CAPEX_COMMISSIONING',
      title: 'Execution of MoU for greenfield project',
      summary: 'Non-binding MoU signed; commencement of commercial production expected by FY28.'
    });
    expect(futureMou.match).toBe(false);

    const comm = classifyDirectEvent({
      category: 'CAPEX_COMMISSIONING',
      priority: 'MEDIUM',
      impact: 'POSITIVE',
      title: 'Commissioning of Greenfield Composite Cylinder Plant',
      summary: 'Commercial production commenced at the expanded manufacturing facility.'
    });
    expect(comm.push).toBe(true);
    expect(comm.reason).toMatch(/commissioning|commercial production/i);

    const approval = classifyDirectEvent({
      category: 'GENERAL',
      priority: 'MEDIUM',
      impact: 'POSITIVE',
      title: 'Receipt of PESO Statutory Approval for Type-IV CNG Cascades',
      summary: 'PESO granted final manufacturing approval for new composite cascades.'
    });
    expect(approval.push).toBe(true);
    expect(approval.reason).toMatch(/statutory or regulatory approval milestone/i);

    // Trading window / SEBI LODR boilerplate does NOT trigger statutory approval
    const tradingWindow = evaluateNarrowMilestoneTrigger({
      category: 'GENERAL',
      title: 'Certificate under SEBI (Depositories and Participants) Regulations, 2018',
      summary: 'Quarterly compliance certificate submitted to SEBI and depositories.'
    });
    expect(tradingWindow.match).toBe(false);

    const firstOrder = classifyDirectEvent({
      category: 'ORDER_WIN',
      priority: 'MEDIUM',
      impact: 'POSITIVE',
      title: 'Receipt of first commercial order for hydrogen cascade containers',
      summary: 'First commercial order received from oil marketing company.'
    });
    expect(firstOrder.push).toBe(true);
    expect(firstOrder.reason).toMatch(/first.*commercial order|milestone/i);

    const routineOrder = classifyDirectEvent({
      category: 'ORDER_WIN',
      priority: 'MEDIUM',
      impact: 'POSITIVE',
      amountCr: null,
      marketCapCr: 7000,
      title: 'Bagging/Receiving of orders/contracts',
      summary: 'Order received. Execution over 18 months.'
    });
    expect(routineOrder.push).toBe(false);
  });

  it('replay verifier fails immediately when a portfolio row leaks null-PAT weakness eligibility, duplicate revision, or scope swap', async () => {
    const mockDb = { query: vi.fn(async () => ({ rows: [] })) };
    const brokenBoard = {
      stocks: [{ id: 's1', ticker: 'TESTCO', category: 'Core' }],
      portfolioRows: [
        {
          ticker: 'TESTCO',
          result: { statementScope: 'STANDALONE' },
          momentum: {
            quarterSeries: [
              { periodEnd: '2026-06-30', patYoYPct: null, patBasis: 'OWNERS' },
              { periodEnd: '2026-09-30', patYoYPct: 10, patBasis: 'OWNERS' }
            ],
            revisionSummary: {
              details: [
                { direction: 'CUT', metric: 'revenue', scope: 'CONSOLIDATED', period: 'FY27', fromValue: '20%', toValue: '15%' },
                { direction: 'CUT', metric: 'revenue', scope: 'CONSOLIDATED', period: 'FY27', fromValue: '20%', toValue: '15%' }
              ]
            },
            expectations: { valuationFresh: true, impliedGrowthStatus: 'OK', peRatio: 30, valuationAsOf: null, impliedGrowthPct: null }
          },
          milestones: { milestones: [] },
          weaknessCheck: { eligible: true, disqualifiers: [] }
        }
      ],
      snapshotScopes: [{ ticker: 'TESTCO', periodEnd: '2026-09-30', accountingScope: 'CONSOLIDATED' }]
    };
    const report = await runFullQuarterShadowReplay({
      database: mockDb,
      since: '2026-09-01',
      until: '2026-12-06',
      boardDataLoader: async () => brokenBoard
    });
    expect(report.pass).toBe(false);
    expect(report.gates.unsupportedNumericClaims.length).toBeGreaterThanOrEqual(2);
    expect(report.gates.duplicateCounts).toHaveLength(1);
    expect(report.gates.scopeSwaps).toHaveLength(1);
  });

  it('replay verifier detects HIGH-priority dropped critical filings and classifies real production ocr/audio_analysis latency', async () => {
    const mockDb = {
      query: vi.fn(async (sql) => {
        if (/FROM corporate_announcements\b/i.test(String(sql))) {
          return {
            rows: [
              {
                id: 'c1', ticker: 'TESTCO', source_id: 'crit-high-drop',
                title: 'Resignation of Managing Director',
                attachment_url: 'https://nsearchives.nseindia.com/corporate/MD_resign.pdf',
                filing_date: '2026-12-01T10:00:00.000Z', created_at: '2026-12-01T10:05:00.000Z',
                status: 'ignored', priority: 'HIGH', summary: 'Managing Director resigned effective immediately.',
                deep_dive_status: 'not_required', sent_to_telegram: false, filing_category: 'GOVERNANCE_RISK',
                event_analysis: {}
              },
              {
                id: 'o1', ticker: 'TESTCO', source_id: 'ocr-res',
                title: 'Financial Results Q2 FY27',
                attachment_url: 'https://nsearchives.nseindia.com/corporate/Q2.pdf',
                filing_date: '2026-11-20T10:00:00.000Z', created_at: '2026-11-20T10:05:00.000Z',
                status: 'ignored', priority: 'HIGH', summary: 'Results',
                deep_dive_status: 'completed', sent_to_telegram: true, filing_category: 'QUARTERLY_EARNINGS',
                event_analysis: {
                  alert_sent_at: '2026-11-20T10:45:00.000Z',
                  institutional_verdict: { source_filing: { ocr: true } }
                }
              },
              {
                id: 'a1', ticker: 'TESTCO', source_id: 'aud-call',
                title: 'Audio Recording Q2 FY27',
                attachment_url: 'https://company.example/q2.mp3',
                filing_date: '2026-11-21T10:00:00.000Z', created_at: '2026-11-21T10:05:00.000Z',
                status: 'ignored', priority: 'MEDIUM', summary: 'Call audio',
                deep_dive_status: 'completed', sent_to_telegram: true, filing_category: 'CONFERENCE_CALL',
                event_analysis: {
                  alert_sent_at: '2026-11-21T11:05:00.000Z',
                  audio_analysis: { source: 'whisper-transcript' }
                }
              }
            ]
          };
        }
        return { rows: [] };
      })
    };
    const report = await runFullQuarterShadowReplay({
      database: mockDb,
      since: '2026-09-01',
      until: '2026-12-06',
      boardDataLoader: async () => ({ stocks: [{ id: 's1', ticker: 'TESTCO', category: 'Core' }], portfolioRows: [], snapshotScopes: [] })
    });
    expect(report.pass).toBe(false);
    expect(report.gates.missedCriticalEvents).toEqual(expect.arrayContaining([
      expect.objectContaining({ sourceId: 'crit-high-drop', reason: 'IGNORED_CRITICAL_WITHOUT_REASON' })
    ]));
    expect(report.latency.ocrOrAudio.n).toBe(2);
  });
});
