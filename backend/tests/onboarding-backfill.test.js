import { describe, expect, it, vi } from 'vitest';
import { createStockWithBackfill } from '../controllers/stocks.controller.js';
import { runShareOnboardingBootstrap, syncReg31ShareholdingForTickers } from '../services/onboarding-backfill.service.js';
import { syncHistoryClaimsToLedger } from '../services/guidance-history-claim-sync.service.js';
import { portfolioRows, resetBoardCache, systemStatus } from '../services/dashboard.service.js';

function makeTransactionalDb({ failOnJobInsert = false, stockId = '11111111-1111-4111-8111-111111111111' } = {}) {
  const queries = [];
  let inTx = false;
  let committed = false;
  let rolledBack = false;
  const client = {
    query: vi.fn(async (sql, params) => {
      const s = String(sql).trim();
      queries.push({ sql: s, params });
      if (/^BEGIN$/i.test(s)) { inTx = true; return { rows: [] }; }
      if (/^COMMIT$/i.test(s)) { committed = true; inTx = false; return { rows: [] }; }
      if (/^ROLLBACK$/i.test(s)) { rolledBack = true; inTx = false; return { rows: [] }; }
      if (/to_regclass\('public\.guidance_backfill_jobs'\)/i.test(s)) {
        return { rows: [{ t: 'guidance_backfill_jobs' }] };
      }
      if (/^INSERT INTO stocks\b/i.test(s)) {
        expect(inTx).toBe(true);
        return { rows: [{ id: stockId, ticker: params[1], company_name: params[0], category: params[3], sector: params[2] }] };
      }
      if (/^INSERT INTO guidance_backfill_jobs\b/i.test(s)) {
        expect(inTx).toBe(true);
        if (failOnJobInsert) throw new Error('simulated queue failure');
        return { rows: [{ stock_id: params[0], ticker: params[1], status: 'PENDING', window_days: params[2] }] };
      }
      return { rows: [] };
    }),
    release: vi.fn()
  };
  return {
    queries,
    state: () => ({ committed, rolledBack, inTx }),
    connect: vi.fn(async () => client)
  };
}

describe('Phase 2A durable new-share onboarding', () => {
  it('saves stock and enqueues PENDING backfill job inside the SAME SQL transaction with zero blocking network fetches', async () => {
    resetBoardCache();
    const db = makeTransactionalDb();
    const res = await createStockWithBackfill({
      database: db,
      payload: {
        company_name: 'New Compounding Co',
        ticker: 'newco',
        sector: 'Industrials',
        category: 'Watchlist',
        screener_slug: 'NEWCO',
        bse_scrip_code: '543210'
      },
      now: new Date('2026-12-06T12:00:00Z')
    });

    expect(db.state().committed).toBe(true);
    expect(db.state().rolledBack).toBe(false);
    expect(res.stock.ticker).toBe('NEWCO');
    expect(res.backfillJob).toMatchObject({ ticker: 'NEWCO', status: 'PENDING' });

    const failingDb = makeTransactionalDb({ failOnJobInsert: true });
    await expect(createStockWithBackfill({
      database: failingDb,
      payload: { company_name: 'Fail Co', ticker: 'FAILCO', category: 'Watchlist' },
      now: new Date('2026-12-06T12:00:00Z')
    })).rejects.toThrow(/simulated queue failure/);
    expect(failingDb.state().rolledBack).toBe(true);
    expect(failingDb.state().committed).toBe(false);
  });

  it('skips Reg 31 historical conflicts cleanly without aborting other quarters or shares', async () => {
    const inserted = [];
    const upgraded = [];
    const client = {
      query: vi.fn(async (sql, params) => {
        const s = String(sql).trim();
        if (/^(?:BEGIN|COMMIT|ROLLBACK)$/i.test(s)) return { rows: [] };
        if (/^INSERT INTO shareholding\b/i.test(s)) { inserted.push(params); return { rowCount: 1 }; }
        if (/^UPDATE shareholding\b/i.test(s)) { upgraded.push(params); return { rowCount: 1 }; }
        return { rows: [] };
      }),
      release: vi.fn()
    };
    const database = {
      query: vi.fn(async (sql) => {
        const s = String(sql).trim();
        if (/FROM stocks\b/i.test(s)) {
          return { rows: [{ id: 's1', ticker: 'SPARSECO', nse_symbol: 'SPARSECO', slug: 'SPARSECO' }] };
        }
        if (/FROM shareholding\b/i.test(s)) {
          return {
            rows: [
              { id: 'sh1', stock_id: 's1', quarter: 'Jun 2026', promoters: 50.0, fiis: 10.0, diis: 10.0, public_holding: 30.0, others: 0, source_url: 'https://screener.in/x' }
            ]
          };
        }
        return { rows: [] };
      }),
      connect: vi.fn(async () => client)
    };

    const result = await syncReg31ShareholdingForTickers({
      database,
      tickers: ['SPARSECO'],
      apply: true,
      skipConflicts: true,
      writeBackup: () => {},
      fetchReg31: async () => ({
        source: 'OFFICIAL_EXCHANGE_REG31',
        sourceUrl: 'https://nsearchives.nseindia.com/corporate/xbrl/SHP_SEP2026.xml',
        sourceSha256: 'abc123',
        rows: [
          { quarter: 'Sep 2026', promoters: 51.0, fiis: 11.0, diis: 10.0, public_holding: 28.0, others: 0, sourceUrl: 'https://nsearchives.nseindia.com/corporate/xbrl/SHP_SEP2026.xml', sourceSha256: 'sep123' },
          // Conflicting historical row (promoters 50.0 vs 54.0): skipped, NOT fatal!
          { quarter: 'Jun 2026', promoters: 54.0, fiis: 10.0, diis: 10.0, public_holding: 26.0, others: 0, sourceUrl: 'https://nsearchives.nseindia.com/corporate/xbrl/SHP_JUN2026.xml', sourceSha256: 'jun123' }
        ]
      })
    });

    expect(result.inserted).toBe(1);
    expect(result.skippedConflicts).toBe(1);
    expect(inserted).toHaveLength(1);
    expect(inserted[0][1]).toBe('Sep 2026');
  });

  it('runs resumable multi-stage onboarding (sparse and interrupted-then-resumed rich history) silently without Telegram', async () => {
    const jobState = {
      stock_id: 's1', ticker: 'RICHIE', status: 'PENDING',
      xbrl_synced_at: null, xbrl_quarters: 0,
      price_synced_at: null,
      ownership_synced_at: null, ownership_quarters: 0,
      candidates_synced_at: null, candidates_count: 0,
      stages: {}
    };
    let ownershipAttempts = 0;
    const xbrlCalls = [];
    const priceCalls = [];

    const db = {
      query: vi.fn(async (sql, params) => {
        const s = String(sql).trim();
        if (/to_regclass\('public\.guidance_backfill_jobs'\)/i.test(s)) return { rows: [{ t: 'guidance_backfill_jobs' }] };
        if (/information_schema\.columns/i.test(s)) {
          return {
            rows: [
              'xbrl_synced_at', 'xbrl_quarters', 'price_synced_at',
              'ownership_synced_at', 'ownership_quarters',
              'candidates_synced_at', 'candidates_count', 'thesis_provisional', 'stages'
            ].map((column_name) => ({ column_name }))
          };
        }
        if (/FROM guidance_backfill_jobs/i.test(s)) return { rows: [{ ...jobState }] };
        if (/FROM integrated_result_evidence/i.test(s)) return { rows: [{ period_end: '2026-09-30' }] };
        if (/^UPDATE guidance_backfill_jobs/i.test(s)) {
          if (params[1] && typeof params[1] === 'string' && params[1].startsWith('{')) {
            Object.assign(jobState, { stages: JSON.parse(params[1]) });
          }
          if (sql.includes('xbrl_synced_at')) { jobState.xbrl_synced_at = new Date().toISOString(); jobState.xbrl_quarters = params[1]; }
          if (sql.includes('price_synced_at')) { jobState.price_synced_at = new Date().toISOString(); }
          if (sql.includes('ownership_synced_at')) { jobState.ownership_synced_at = new Date().toISOString(); jobState.ownership_quarters = params[1]; }
          if (sql.includes('candidates_synced_at')) { jobState.candidates_synced_at = new Date().toISOString(); jobState.candidates_count = params[1]; }
          return { rowCount: 1 };
        }
        return { rows: [] };
      })
    };

    // Run 1: XBRL and Price succeed, Ownership transiently fails mid-onboarding (crash/interruption simulation)
    const run1 = await runShareOnboardingBootstrap({
      database: db,
      tickers: ['RICHIE'],
      apply: true,
      now: new Date('2026-12-06T12:00:00Z'),
      reconcileXbrl: async ({ periodEnd }) => {
        xbrlCalls.push(periodEnd);
        return { sourcesValidated: 1, added: 1, errors: 0 };
      },
      fetchPrice: async ({ ticker }) => {
        priceCalls.push(ticker);
        return { success: true, inserted: 260 };
      },
      syncOwnership: async () => {
        ownershipAttempts++;
        throw new Error('NSE SHP timeout');
      },
      syncCandidates: async () => ({ inserted: 0, accepted: 0 })
    });

    expect(xbrlCalls.length).toBe(7); // 8 coveragePeriods minus 1 already in integrated_result_evidence
    expect(priceCalls).toEqual(['RICHIE']);
    expect(run1[0].xbrl.ok).toBe(true);
    expect(run1[0].price.ok).toBe(true);
    expect(run1[0].ownership.ok).toBe(false);
    expect(jobState.xbrl_synced_at).toBeTruthy();
    expect(jobState.price_synced_at).toBeTruthy();
    expect(jobState.ownership_synced_at).toBeNull();

    // Run 2 (resume after interruption): MUST NOT redo XBRL or Price, finishes Ownership + Candidates cleanly!
    xbrlCalls.length = 0;
    priceCalls.length = 0;
    const run2 = await runShareOnboardingBootstrap({
      database: db,
      tickers: ['RICHIE'],
      apply: true,
      now: new Date('2026-12-06T12:05:00Z'),
      reconcileXbrl: async ({ periodEnd }) => { xbrlCalls.push(periodEnd); return { sourcesValidated: 1, added: 1, errors: 0 }; },
      fetchPrice: async ({ ticker }) => { priceCalls.push(ticker); return { success: true, inserted: 0 }; },
      syncOwnership: async () => { ownershipAttempts++; return { inserted: 5, skippedConflicts: 0 }; },
      syncCandidates: async () => ({ inserted: 3, accepted: 3 })
    });

    expect(xbrlCalls).toHaveLength(0);
    expect(priceCalls).toHaveLength(0);
    expect(ownershipAttempts).toBe(2);
    expect(run2[0].ownership.ok).toBe(true);
    expect(run2[0].candidates.inserted).toBe(3);
    expect(jobState.ownership_quarters).toBe(5);
    expect(jobState.candidates_count).toBe(3);
  });

  it('chunks large claim batches and leaves portfolioRows marked provisional until thesis & onboarding complete', async () => {
    // 105 distinct sources -> must batch in <=100 source chunks for importManagementGuidanceCandidates
    const fakeDocs = Array.from({ length: 105 }, (_, i) => ({
      stock_id: 's1',
      announcement_id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`,
      ticker: 'BIGCO',
      doc_kind: 'CALL',
      filing_date: '2026-11-10T09:00:00Z',
      source_url: `https://nsearchives.nseindia.com/corporate/doc_${i}.pdf`,
      company_name: 'Big Co',
      claims: [
        {
          metricKey: 'REVENUE_GROWTH_PCT',
          businessScope: 'COMPANY',
          accountingScope: 'CONSOLIDATED',
          targetPeriod: 'FY27',
          unit: 'PERCENT',
          targetLow: 20,
          targetHigh: 25,
          modality: 'FIRM',
          sourceQuote: 'We expect 20-25% consolidated revenue growth in FY27.'
        }
      ]
    }));

    const batchSizes = [];
    const db = {
      query: vi.fn(async () => ({ rows: fakeDocs }))
    };
    const res = await syncHistoryClaimsToLedger({
      database: db,
      tickers: ['BIGCO'],
      apply: true,
      extract: async () => 'We expect 20-25% consolidated revenue growth in FY27.',
      importer: async (input) => {
        batchSizes.push(input.sources.length);
        return { apply: true, accepted: input.sources.length, rejected: 0, inserted: input.sources.length, rejections: [] };
      }
    });
    expect(batchSizes).toEqual([95, 10]);
    expect(batchSizes.every((size) => size <= 100)).toBe(true);
    expect(res.inserted).toBe(105);

    const [noContractRow, reviewedReadingRow, badJsonRow] = portfolioRows({
      board: {
        generatedAt: '2026-12-06T12:00:00Z',
        stocks: [
          {
            ticker: 'NOCONTRACT_CO',
            companyName: 'No Contract Co',
            category: 'Watchlist',
            stockId: 's1',
            attention: 'QUIET',
            thesisStatus: 'NO_CONTRACTS',
            currentness: 'CURRENT',
            guidanceMovement: 'NONE',
            guidanceFulfilment: null,
            resultScore: { strict: null, sourceMatched: null, snapshot: null, tier: 'NONE', strongScreen: false },
            reviewedDelivery: null,
            market: {}
          },
          {
            ticker: 'TIMETECHNO',
            companyName: 'Time Technoplast Ltd',
            category: 'Core',
            stockId: 's2',
            attention: 'QUIET',
            thesisStatus: 'INTACT',
            currentness: 'CURRENT',
            guidanceMovement: 'NONE',
            guidanceFulfilment: null,
            resultScore: { strict: 8, sourceMatched: 8, snapshot: 8, tier: 'HIGH', strongScreen: true },
            reviewedDelivery: null,
            market: {}
          },
          {
            ticker: 'BADJSON',
            companyName: 'Bad Json Co',
            category: 'Watchlist',
            stockId: 's3',
            attention: 'QUIET',
            thesisStatus: 'INTACT',
            currentness: 'CURRENT',
            guidanceMovement: 'NONE',
            guidanceFulfilment: null,
            resultScore: { strict: null, sourceMatched: null, snapshot: null, tier: 'NONE', strongScreen: false },
            reviewedDelivery: null,
            market: {}
          }
        ],
        trajectory: [
          { ticker: 'TIMETECHNO', delivery: { label: 'DELIVERS', judged: 2, met: 2, partial: 0, missed: 0 }, job: { status: 'READING', documentsTotal: 100, documentsDone: 90 } }
        ]
      },
      evidence: { stocks: [] },
      health: { stocks: [] }
    }, [
      { ticker: 'NOCONTRACT_CO', investment_thesis: 'A long 140-character user thesis with zero driver contract in repo so the baseline must still be treated as provisional until drivers exist.' },
      { ticker: 'TIMETECHNO', investment_thesis: JSON.stringify({ primary_thesis: 'Global leader in composite cylinders and industrial packaging expanding high-margin value-added CNG cascades cleanly.' }) },
      { ticker: 'BADJSON', investment_thesis: '{broken json' }
    ]);
    expect(noContractRow.thesisProvisional).toBe(true);
    expect(reviewedReadingRow.thesisProvisional).toBe(false);
    expect(badJsonRow.thesisProvisional).toBe(true);

    // Reject whitespace-only company_name / ticker
    await expect(createStockWithBackfill({
      database: makeTransactionalDb(),
      payload: { company_name: '   ', ticker: '   ' }
    })).rejects.toThrow(/required/i);

    // systemStatus must agree identically on thesisProvisional (reviewed READING shares -> false, NO_CONTRACT -> true)
    const sysDb = {
      query: vi.fn(async (sql) => {
        const s = String(sql).trim();
        if (/to_regclass/i.test(s)) return { rows: [{ t: 'guidance_backfill_jobs' }] };
        if (/FROM guidance_backfill_jobs/i.test(s)) {
          return {
            rows: [
              { ticker: 'TIMETECHNO', status: 'READING', documents_total: 100, documents_done: 90, retrying: 0, investment_thesis: JSON.stringify({ primary_thesis: 'Global leader in composite cylinders and industrial packaging expanding high-margin value-added CNG cascades cleanly.' }) },
              { ticker: 'NOCONTRACT_CO', status: 'COMPLETE', documents_total: 10, documents_done: 10, retrying: 0, investment_thesis: 'Long manual thesis text over 120 chars with no repo contract at all so it must stay provisional until reviewed.' }
            ]
          };
        }
        return { rows: [] };
      })
    };
    const sys = await systemStatus(sysDb, { now: Date.parse('2026-12-06T12:00:00Z') });
    expect(sys.guidanceBackfill.find((j) => j.ticker === 'TIMETECHNO')?.thesisProvisional).toBe(false);
    expect(sys.guidanceBackfill.find((j) => j.ticker === 'NOCONTRACT_CO')?.thesisProvisional).toBe(true);
  });
});
