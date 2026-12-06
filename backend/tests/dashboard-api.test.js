/**
 * Admin dashboard API: login required, response shapes, alert states, edit validation and the stale-while-revalidate board
 * cache. Synthetic data only; no database access.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { alertState, getBoard, listReviewCandidates, listStatements, portfolioRows, resetBoardCache, shareDetail, BOARD_TTL_MS } from '../services/dashboard.service.js';
import { validatePatch } from '../routes/dashboard.routes.js';
import { listIssuerTranscripts, saveIssuerTranscript } from '../services/issuer-history-evidence.service.js';

it('does not show a stale comparative table as a newer revision of a filed result', async () => {
  const database = { query: vi.fn()
    .mockResolvedValueOnce({ rows: [{ t: 'guidance_history_documents' }] })
    .mockResolvedValueOnce({ rows: [
      { filing_date: '2026-05-29T09:00:00Z', source_url: 'https://x/wrong.pdf', statement: { quarterEnded: '2024-09-30', statementScope: 'CONSOLIDATED', revenue: 102.76 } },
      { filing_date: '2024-11-08T09:00:00Z', source_url: 'https://x/actual.pdf', statement: { quarterEnded: '2024-09-30', statementScope: 'CONSOLIDATED', revenue: 248.02 } },
    ] }) };
  const result = await listStatements(database, { ticker: 'AAA' });
  expect(result.statements).toHaveLength(1);
  expect(result.statements[0]).toMatchObject({ periodEnd: '2024-09-30', revenueCr: 248.02, url: 'https://x/actual.pdf' });
});

const bundle = {
  board: { generatedAt: '2026-12-02T00:00:00Z', note: 'n', stocks: [{
    ticker: 'AAA', companyName: 'Aaa Ltd', attention: 'TRACK_RECORDED_TARGETS', thesisStatus: 'THESIS_CONFIRMED_BEAT', verifiedConviction: null,
    resultLinkedConviction: 8, recordedSnapshotConviction: 8, fundamentalEvidenceTier: 'SOURCE_MATCHED_LEGACY', highFundamentalScreen: true,
    latestGuidanceMovement: 'RAISED', market: { latestReturnPct: 12 },
    result: { periodEnd: '2026-09-30', revenueCr: '1555.51', revenueYoYPct: 33.7, patCr: 105.51, patYoYPct: 20, url: 'https://x/r.pdf', filingId: 'f1', rawText: 'SHOULD NOT LEAK' },
    targets: [], guidanceChanges: [], ledgerClaims: [], challenges: [], initiatives: [],
    guidanceFulfilment: { verdict: 'FULFILLING_AND_PROMISING', verdictText: 'v', fulfilment: 'AHEAD', outlook: 'RAISED', fiscalYear: 'FY27', statement: null,
      items: [{ kind: 'REVENUE_GROWTH', fy: 'FY27', status: 'AHEAD', guidedText: '20–25% growth', ytdLabel: 'H1', ytdGrowthPct: 33.7, line: 'l', quote: 'q',
        source: { tier: 'FILING_HIGHLIGHT', url: 'https://x/c.pdf', filingDate: 'secret-ish internal' }, flags: [] }],
      growthGuides: [], revisions: [], legacy: [], caveat: 'c' } }],
    trajectory: [{ ticker: 'AAA', tracks: [{ kind: 'REVENUE_GROWTH', fy: 'FY26' }], delivery: { label: 'ONE_GUIDE_JUDGED_MET', judged: 1, met: 1, corroborated: 1 },
      coverage: { CALL: {}, DECK: {}, RESULTS: {} }, statementsRead: 3, job: { status: 'READING', documents_total: 10, documents_done: 4, last_run_at: null, last_error: null } }] },
  evidence: { stocks: [{ ticker: 'AAA', result: { periodEnd: '2026-09-30' }, resultHistory: [], ownership: { status: 'CURRENT' }, management: null }] },
  health: { stocks: [{ ticker: 'AAA', fundamental: { status: 'THESIS_CONFIRMED_BEAT', drivers: [{ name: 'd' }], statusQuarter: 'Q2_FY27' }, attribution: null }] }
};
const stocks = [{ id: '11111111-1111-4111-8111-111111111111', ticker: 'AAA', category: 'Core', next_results_date: null, investment_thesis: 'T', nse_symbol: 'AAA', bse_scrip_code: '500001' }];

describe('dashboard read model', () => {
  it('keeps issuer evidence separate and queries by first verified time, not the call date', async () => {
    const asOf = new Date('2026-06-01T00:00:00Z');
    const row = { callDate: '2026-05-29', firstVerifiedAt: '2026-12-02T10:12:43Z', firstPublishedAt: null };
    const database = { query: vi.fn().mockResolvedValueOnce({ rows: [{ t: 'issuer_history_transcripts' }] })
      .mockImplementationOnce(async (sql, params) => {
        expect(sql).toContain('a.first_verified_at <= $2');
        expect(params).toEqual(['AAA', asOf]);
        return { rows: Date.parse(row.firstVerifiedAt) <= +params[1] ? [row] : [] };
      }) };
    expect(await listIssuerTranscripts(database, { ticker: 'AAA', asOf })).toEqual({ transcripts: [] });
  });

  it('persists verified issuer evidence without overwriting the first verification on repeat', async () => {
    const database = { query: vi.fn().mockResolvedValueOnce({ rowCount: 1 }).mockResolvedValueOnce({ rowCount: 0 }) };
    const evidence = { sourceKind: 'ISSUER_ARCHIVE', status: 'SOURCE_VERIFIED', period: { endYear: 2026, quarter: 4 },
      callDate: '2026-05-29', archiveUrl: 'https://example.test/archive', sourceUrl: 'https://example.test/call.pdf',
      pdfSha256: 'a'.repeat(64), textHash: 'b'.repeat(64), pages: 18, retrievedAt: '2026-12-02T10:12:43Z' };
    expect(await saveIssuerTranscript(database, stocks[0].id, evidence)).toBe(true);
    expect(await saveIssuerTranscript(database, stocks[0].id, evidence)).toBe(false);
    const [sql, args] = database.query.mock.calls[0];
    expect(sql).toContain('ON CONFLICT (stock_id, fiscal_year, fiscal_quarter, pdf_sha256) DO NOTHING');
    expect(args).toContain(evidence.retrievedAt);
    await expect(saveIssuerTranscript(database, stocks[0].id, { ...evidence, status: 'UNREADABLE' })).rejects.toThrow(/verified/);
    expect(database.query).toHaveBeenCalledTimes(2);
  });

  it('portfolio rows carry separate axes with sources, and never pass raw text through', () => {
    const [row] = portfolioRows(bundle, stocks);
    expect(row).toMatchObject({ ticker: 'AAA', category: 'Core', thesisStatus: 'THESIS_CONFIRMED_BEAT', guidanceMovement: 'RAISED',
      result: { revenueCr: 1555.51, url: 'https://x/r.pdf' }, fulfilment: { verdict: 'FULFILLING_AND_PROMISING' },
      delivery: { label: 'ONE_GUIDE_JUDGED_MET', corroborated: 1, job: { documentsDone: 4 } } });
    expect(row.fulfilment.items[0].source).toEqual({ tier: 'FILING_HIGHLIGHT', url: 'https://x/c.pdf' });
    expect(JSON.stringify(row)).not.toContain('SHOULD NOT LEAK');
  });

  it('attaches multi-quarter business momentum, trailing 6M/3M/1M returns and valuation to portfolio rows', () => {
    const richBundle = {
      ...bundle,
      board: {
        ...bundle.board,
        stocks: [{
          ...bundle.board.stocks[0],
          market: { latestReturnPct: 18.2, m6ReturnPct: 22.5, m3ReturnPct: 11.5, m1ReturnPct: 20.0, m6ExcessReturnPp: 14.0 }
        }]
      },
      evidence: {
        stocks: [{
          ticker: 'AAA',
          result: { periodEnd: '2026-09-30', revenueYoYPct: 32.0, patYoYPct: 26.6 },
          resultHistory: [
            { periodEnd: '2026-09-30', revenueYoYPct: 32.0, patYoYPct: 26.6 },
            { periodEnd: '2026-06-30', revenueYoYPct: 25.1, patYoYPct: 22.2 },
            { periodEnd: '2026-03-31', revenueYoYPct: 14.2, patYoYPct: 20.4 }
          ],
          ownership: {
            status: 'COMPARABLE',
            history: [
              { quarter: 'Sep 2026', periodEnd: '2026-09-30', promoters: 47.48, fiis: 9.16, diis: 17.85, valid: true },
              { quarter: 'Jun 2026', periodEnd: '2026-06-30', promoters: 47.57, fiis: 8.54, diis: 17.56, valid: true }
            ]
          },
          management: null
        }]
      }
    };
    const richStocks = [{ ...stocks[0], share_price: '205.7', pe_ratio: '19.6', market_cap: '10169', roce_pct: '16.5', market_data_as_of: '2026-12-01T00:00:00Z' }];
    const [row] = portfolioRows(richBundle, richStocks);
    expect(row.valuation).toMatchObject({ sharePrice: 205.7, peRatio: 19.6, marketCapCr: 10169, rocePct: 16.5 });
    expect(row.market).toMatchObject({ m6ReturnPct: 22.5, m3ReturnPct: 11.5, m1ReturnPct: 20.0, m6ExcessReturnPp: 14.0 });
    expect(row.momentum).toMatchObject({ regime: 'COMPOUNDING_STRONG', quartersCadence: 'ACCELERATING' });
    expect(row.momentum.quarterSeries).toHaveLength(3);
  });

  it('dashboard portfolioRows prevents missing latest PAT, stale valuation timestamps, and double-counted revisions', () => {
    const buggyBundle = {
      board: {
        generatedAt: '2026-12-06T00:00:00Z',
        note: 'n',
        stocks: [{
          ...bundle.board.stocks[0],
          guidanceFulfilment: {
            ...bundle.board.stocks[0].guidanceFulfilment,
            revisions: [{ direction: 'CUT', text: 'FY27 Revenue growth: 20% -> 15%', metric: 'REVENUE_GROWTH', fy: 'FY27', lo: 15, hi: 15, source: { url: 'https://x/c.pdf' } }]
          }
        }],
        trajectory: [{
          ticker: 'AAA',
          tracks: [{
            kind: 'REVENUE_GROWTH', fy: 'FY27',
            versions: [
              { date: '2026-05-01', lo: 20, hi: 20, change: 'INITIAL', url: 'https://x/c0.pdf' },
              { date: '2026-11-01', lo: 15, hi: 15, change: 'CUT', url: 'https://x/c.pdf' }
            ]
          }],
          delivery: { label: 'ONE_GUIDE_JUDGED_MET', judged: 1, met: 1, corroborated: 1, cuts: 1 },
          coverage: { CALL: {}, DECK: {}, RESULTS: {} },
          statementsRead: 3,
          job: { status: 'COMPLETE', documents_total: 10, documents_done: 10 }
        }]
      },
      evidence: {
        stocks: [{
          ticker: 'AAA',
          result: { periodEnd: '2026-09-30', revenueYoYPct: 28, patYoYPct: null },
          resultHistory: [
            { periodEnd: '2026-09-30', revenueYoYPct: 28, patYoYPct: null, patBasis: 'OWNERS' },
            { periodEnd: '2026-06-30', revenueYoYPct: 22, patYoYPct: 40, patBasis: 'OWNERS' },
            { periodEnd: '2026-03-31', revenueYoYPct: 14, patYoYPct: 25, patBasis: 'OWNERS' }
          ],
          ownership: {
            status: 'COMPARABLE',
            history: [
              { quarter: 'Sep 2026', periodEnd: '2026-09-30', promoters: 50, fiis: 10, diis: null, valid: true },
              { quarter: 'Jun 2026', periodEnd: '2026-06-30', promoters: 50, fiis: 12, diis: null, valid: true }
            ]
          }
        }]
      },
      health: bundle.health
    };
    const staleStock = [{ ...stocks[0], share_price: 500, pe_ratio: 85, roce_pct: 30, market_data_as_of: '2026-11-10T00:00:00Z' }];
    const [row] = portfolioRows(buggyBundle, staleStock);
    expect(row.momentum.regime).not.toBe('COMPOUNDING_STRONG');
    expect(row.momentum.expectations.deliveredPatYoYPct).toBeNull();
    expect(row.momentum.ownershipFlow.instSpan).toBeNull();
    expect(row.momentum.expectations.valuationFresh).toBe(false);
    expect(row.momentum.cautions.some((c) => /1 guidance cut/.test(c))).toBe(true);
    expect(row.momentum.cautions.some((c) => /2 guidance cut/.test(c))).toBe(false);
  });

  it('share detail adds thesis, guidance trajectory, ownership; unknown ticker is null', () => {
    const d = shareDetail(bundle, 'AAA', stocks);
    expect(d).toMatchObject({ ticker: 'AAA', investmentThesis: 'T', codes: { nse: 'AAA', bse: '500001' }, thesis: { drivers: [{ name: 'd' }] },
      guidance: { trajectory: [{ kind: 'REVENUE_GROWTH' }] }, ownership: { status: 'CURRENT' } });
    expect(shareDetail(bundle, 'ZZZ', stocks)).toBeNull();
  });

  it('shows reviewed delivery as its own source-linked record alongside automated trajectories', () => {
    const pastPromises = [{ claimId: 'claim-1', fiscalYear: 'FY26', kind: 'ROCE', status: 'MISSED',
      originalGuide: 'ROCE target was 20%', statement: 'ROCE reached 18.9%', sourceUrl: 'https://x/g.pdf', resultSource: 'https://x/r.pdf' }];
    const input = { ...bundle, evidence: { stocks: [{ ticker: 'AAA', guidance: { pastPromises } }] } };
    expect(shareDetail(input, 'AAA', stocks).guidance).toMatchObject({ reviewedDelivery: pastPromises, trajectory: [{ kind: 'REVENUE_GROWTH' }] });
  });

  it('surfaces source-grounded operating targets that the automated trajectory does not grade', () => {
    const item = { quote: 'The composites business could reach INR4,000 crore in five years.', url: 'https://x/call.pdf',
      metric: 'COMPOSITES_REVENUE', accountingScope: 'UNRESOLVED', businessScope: 'COMPOSITES', modality: 'ASPIRATIONAL',
      targetPeriod: 'FIVE_YEARS', filingDate: '2026-11-07', sourceGrounded: true, reviewStatus: 'CANDIDATE' };
    const input = { ...bundle, board: { ...bundle.board, stocks: [{ ...bundle.board.stocks[0], ledgerClaims: [item,
      { ...item, quote: 'Unsupported forecast', reviewStatus: 'REJECTED' }] }] } };
    const targets = shareDetail(input, 'AAA', stocks).guidance.operatingOutlook;
    expect(targets).toEqual([expect.objectContaining({ quote: item.quote, modality: 'ASPIRATIONAL', reviewStatus: 'CANDIDATE' })]);
  });

  it('alert state is the most specific fact on the row', () => {
    expect(alertState({ foreign: 'true', sent_to_telegram: true })).toBe('FOREIGN_SET_ASIDE');
    expect(alertState({ alert_pending: 'true', sent_to_telegram: false })).toBe('PARKED_RETRYING');
    expect(alertState({ board_pending: 'true' })).toBe('ON_EVENING_BOARD');
    expect(alertState({ deep_dive_status: 'pending_stage1' })).toBe('PROCESSING');
    expect(alertState({ deep_dive_status: 'needs_review' })).toBe('NEEDS_REVIEW');
    expect(alertState({ deep_dive_status: 'completed', sent_to_telegram: true })).toBe('SENT');
    expect(alertState({ deep_dive_status: 'not_required', sent_to_telegram: false })).toBe('NO_ALERT');
  });

  it('serves a stale board at once and refreshes it in the background', async () => {
    resetBoardCache();
    let n = 0;
    const assemble = vi.fn(async () => ({ board: { n: ++n } }));
    const first = await getBoard({}, { assemble, now: Date.now() });
    expect(first.board.n).toBe(1);
    const cached = await getBoard({}, { assemble, now: Date.now() });
    expect(cached.board.n).toBe(1);
    expect(assemble).toHaveBeenCalledTimes(1);
    const stale = await getBoard({}, { assemble, now: Date.now() + BOARD_TTL_MS + 1000 });
    expect(stale.board.n).toBe(1);                 // stale copy served immediately
    await new Promise((r) => setTimeout(r, 0));
    expect(assemble).toHaveBeenCalledTimes(2);     // refreshed in the background
    resetBoardCache();
  });
});

describe('stock edits', () => {
  it('accepts only whitelisted, valid fields', () => {
    expect(validatePatch({ bse_scrip_code: '500001', next_results_date: '2027-01-20', category: 'Watchlist', investment_thesis: 'x' }).errors).toEqual([]);
    expect(validatePatch({ nse_symbol: 'abc' }).fields).toEqual({ nse_symbol: 'ABC' });
    expect(validatePatch({ ticker: 'X' }).errors).toEqual(['ticker is not editable']);
    expect(validatePatch({ 'category; DROP TABLE stocks': 'Core' }).errors[0]).toMatch(/not editable/);
    expect(validatePatch({ bse_scrip_code: '1234' }).errors).toEqual(['bse_scrip_code is invalid']);
    expect(validatePatch({ category: 'Archived' }).errors).toEqual(['category is invalid']);
    expect(validatePatch({ next_results_date: "2027-01-20'; --" }).errors).toEqual(['next_results_date is invalid']);
  });
});

describe('login is required', () => {
  let server, base;
  beforeAll(async () => {
    const { app } = await import('../app.js');
    server = app.listen(0);
    await new Promise((r) => server.once('listening', r));
    base = `http://127.0.0.1:${server.address().port}`;
  }, 60000);   // importing the whole app (PDF, AI and DB modules) can take >5 s on a cold run
  afterAll(() => new Promise((r) => server.close(r)));

  it.each(['/api/dashboard/portfolio', '/api/dashboard/stocks/AAA', '/api/dashboard/stocks/AAA/filings', '/api/dashboard/stocks/AAA/statements', '/api/dashboard/stocks/AAA/issuer-transcripts', '/api/dashboard/alerts',
    '/api/dashboard/system', '/api/dashboard/calendar', '/api/dashboard/guidance/review-queue'])('GET %s without a session is 401', async (route) => {
    const res = await fetch(`${base}${route}`);
    expect(res.status).toBe(401);
  });

  it('POST /api/dashboard/guidance/review without a session is 401', async () => {
    const res = await fetch(`${base}/api/dashboard/guidance/review`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"decisions":[]}' });
    expect(res.status).toBe(401);
  });

  it('lists guidance candidates cleanly via listReviewCandidates', async () => {
    const database = { query: vi.fn()
      .mockResolvedValueOnce({ rows: [{ t: 'management_guidance_claims' }] })
      .mockResolvedValueOnce({ rows: [{ id: 'c1', ticker: 'AAA', review_status: 'CANDIDATE', metric_key: 'REVENUE_GROWTH',
        business_scope: 'COMPANY', accounting_scope: 'CONSOLIDATED', target_period: 'FY27', target_period_end: '2027-03-31',
        unit: 'PCT', target_low: 20, target_high: 25, comparison: 'RANGE', modality: 'FIRM', speaker_role: 'MANAGEMENT',
        source_quote: 'We guide 20-25%', source_url: 'https://x/c.pdf', filing_date: '2026-11-05', claim_identity_sha256: 'a'.repeat(64) }] }) };
    const { candidates } = await listReviewCandidates(database, { ticker: 'AAA' });
    expect(candidates).toHaveLength(1);
    expect(candidates[0]).toMatchObject({ id: 'c1', ticker: 'AAA', targetPeriod: 'FY27', claimIdentitySha256: 'a'.repeat(64) });
  });

  it('only the configured frontend (and, if set, this project\'s own Vercel previews) may call with the session cookie', async () => {
    const { isAllowedOrigin } = await import('../app.js');
    const allowed = ['https://thesisiq.example.app'];
    expect(isAllowedOrigin('https://thesisiq.example.app', { allowed })).toBe(true);
    expect(isAllowedOrigin(undefined, { allowed })).toBe(true);                                   // no browser origin (curl, server)
    expect(isAllowedOrigin('https://evil-site.vercel.app', { allowed })).toBe(false);              // was allowed before: anyone can host there
    expect(isAllowedOrigin('https://thesisiq-git-main-me.vercel.app', { allowed, previewPrefix: 'thesisiq-' })).toBe(true);
    expect(isAllowedOrigin('https://evil-thesisiq-x.vercel.app', { allowed, previewPrefix: 'thesisiq-' })).toBe(false);
    expect(isAllowedOrigin('https://thesisiq-x.vercel.app.evil.com', { allowed, previewPrefix: 'thesisiq-' })).toBe(false);
    expect(isAllowedOrigin('http://thesisiq-x.vercel.app', { allowed, previewPrefix: 'thesisiq-' })).toBe(false);
    expect(isAllowedOrigin('https://a.vercel.app', { allowed, previewPrefix: '-' })).toBe(false);  // a too-short / odd prefix allows nothing
  });

  it('legacy endpoints are gone: the public Google Drive callback no longer answers, and no reset / AI-import route is mounted', async () => {
    const res = await fetch(`${base}/api/auth/drive/callback?code=x`, { redirect: 'manual' });
    expect(res.status).toBe(401);   // falls through to the login wall; it used to redirect and write a token file
    const { stocksRouter } = await import('../routes/stocks.routes.js');
    const paths = stocksRouter.stack.map((l) => l.route?.path).filter(Boolean);
    expect(paths).not.toEqual(expect.arrayContaining(['/api/stocks/:id/reset-insights']));
    expect(paths.some((p) => /reset|generate-syntheses/.test(p))).toBe(false);
    expect(paths).toEqual(expect.arrayContaining(['/api/stocks', '/api/stocks/scan-announcements']));
  });

  it('PATCH /api/stocks/:id without a session is 401', async () => {
    const res = await fetch(`${base}/api/stocks/11111111-1111-4111-8111-111111111111`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: '{"category":"Core"}' });
    expect(res.status).toBe(401);
  });
});
