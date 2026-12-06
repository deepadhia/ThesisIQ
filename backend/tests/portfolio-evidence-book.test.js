import { describe, expect, it } from 'vitest';
import { buildPortfolioEvidenceBook, loadPortfolioEvidenceInputs, portfolioEvidenceMarkdown } from '../services/portfolio-evidence-book.service.js';

const filing = (id, ticker, date, { result = null, changes = [], initiatives = [], challenges = [], tone = null, financial = [] } = {}) => ({
  id, ticker, filing_date: date, attachment_url: `https://exchange.example/${id}.pdf`, deep_dive_status: 'completed',
  event_analysis: { institutional_verdict: {
    source_document: { announcement_id: id, text_sha256: `hash-${id}` },
    source_filing: result ? { announcement_id: id } : undefined,
    verified_financials: result,
    highlight_extraction: { status: 'COMPLETE' },
    concall_highlights: { guidance_changes: changes, growth_initiatives: initiatives, key_challenges: challenges,
      management_tone: tone, financial_performance: financial }
  } }
});

describe('source-linked portfolio evidence book', () => {
  const stocks = [{ ticker: 'AAA', company_name: 'Alpha' }, { ticker: 'BBB', company_name: 'Beta' }, { ticker: 'CCC', company_name: 'Gamma' }];

  it('identifies a legacy group-profit fallback and preserves its separate comparison basis', () => {
    const report = buildPortfolioEvidenceBook({ stocks, filings: [filing('q2', 'AAA', '2026-11-05', {
      result: { isFinancialResult: true, statementScope: 'CONSOLIDATED', quarterEnded: '2026-09-30', revenue: 1994.19,
        patAttributable: 148.31, patConsolidated: 148.31, patTotalIncludingMinority: 148.31, patYoYGrowthPct: 26.51 }
    })] });
    expect(report.stocks[0].result).toMatchObject({ patBasis: 'GROUP', patCr: 148.31, patYoYPct: 26.51 });
    expect(report.stocks[0].result.patGrowthRank).toBeUndefined();
    expect(portfolioEvidenceMarkdown(report)).toContain('group PAT');
  });

  it('fills missing owners’ PAT from corroborating exchange evidence, without reusing group growth', () => {
    const sourceUrl = 'https://nsearchives.nseindia.in/corporate/ixbrl/example.html';
    const example = { stock_id: 'alpha', published_at: '2026-11-05T15:21:18Z', first_verified_at: '2026-12-03T08:00:00Z',
      content_sha256: 'a'.repeat(64), statement: { periodEnd: '2026-09-30', basis: 'consolidated', ixbrlUrl: sourceUrl,
        quarter: { revenueCr: 1994.19, groupPatCr: 148.31, ownersPatCr: 146.13, ownersPatStatus: 'RECONCILED' },
        priorQuarter: { ownersPatCr: 115.44 } } };
    const inputs = { stocks: [{ ...stocks[0], id: 'alpha' }], filings: [filing('q2', 'AAA', '2026-11-05', {
      result: { isFinancialResult: true, statementScope: 'CONSOLIDATED', quarterEnded: '2026-09-30', revenue: 1994.19,
        patAttributable: 148.31, patTotalIncludingMinority: 148.31, patYoYGrowthPct: 26.51 }
    })], integratedResults: [example] };
    const result = (generatedAt, integratedResults = [example]) => buildPortfolioEvidenceBook({ ...inputs, generatedAt, integratedResults }).stocks[0].result;
    expect(result('2026-12-04')).toMatchObject({ filingId: 'q2', patBasis: 'OWNERS', patCr: 146.13, patYoYPct: 26.59, patSourceUrl: sourceUrl });
    expect(result('2026-12-02')).toMatchObject({ patBasis: 'GROUP', patCr: 148.31 });
    expect(result('2026-12-04', [example, { ...example, content_sha256: 'b'.repeat(64) }])).toMatchObject({ patBasis: 'GROUP' });
  });

  it('uses exchange amounts and their own comparison when stored results disagree', () => {
    const result = { isFinancialResult: true, statementScope: 'CONSOLIDATED', quarterEnded: '2026-09-30',
      revenue: 2030.22, revenueYoYGrowthPct: 32.33, patAttributable: 103.94, patTotalIncludingMinority: 103.94,
      ebitdaMarginPct: 11.72, patBasis: 'GROUP' };
    const sourceUrl = 'https://exchange.example/current.xml';
    const priorUrl = 'https://exchange.example/prior.xml';
    const record = (periodEnd, publishedAt, xbrlUrl, quarter) => ({ stock_id: 'alpha', published_at: publishedAt,
      first_verified_at: '2026-12-03T08:00:00Z', content_sha256: xbrlUrl,
      statement: { periodEnd, basis: 'consolidated', xbrlUrl, quarter } });
    const latest = record('2026-09-30', '2026-11-05T15:21:18Z', sourceUrl, {
      revenueCr: 2056.27, groupPatCr: 104, ownersPatCr: 103.94, ownersPatStatus: 'RECONCILED' });
    const prior = record('2025-09-30', '2025-11-05T15:21:18Z', priorUrl, {
      revenueCr: 1600, groupPatCr: 100, ownersPatCr: 100, ownersPatStatus: 'RECONCILED' });
    const inputs = { stocks: [{ ...stocks[0], id: 'alpha' }],
      filings: [filing('q2', 'AAA', '2026-11-05', { result })], generatedAt: '2026-12-04' };
    const live = buildPortfolioEvidenceBook({ ...inputs, integratedResults: [latest, prior] }).stocks[0].result;
    expect(live).toMatchObject({ revenueCr: 2056.27, revenueYoYPct: 28.52, patBasis: 'OWNERS',
      patCr: 103.94, patYoYPct: 3.94, patComparisonSourceUrl: priorUrl, url: sourceUrl, filingId: null });
    expect(live.ebitdaMarginPct).toBeNull();
  });

  it('shows group profit when exchange owners attribution fails even if the legacy row claimed owners profit', () => {
    const result = { isFinancialResult: true, statementScope: 'CONSOLIDATED', quarterEnded: '2026-09-30',
      revenue: 272.53, patAttributable: 42.44, patTotalIncludingMinority: 63.33, patBasis: 'OWNERS', patYoYGrowthPct: 74.44 };
    const exchange = { stock_id: 'alpha', published_at: '2026-11-05T15:21:18Z', first_verified_at: '2026-12-03T08:00:00Z',
      content_sha256: 'a'.repeat(64), statement: { periodEnd: '2026-09-30', basis: 'consolidated', xbrlUrl: 'https://exchange.example/current.xml',
        quarter: { revenueCr: 272.53, groupPatCr: 63.33, ownersPatCr: null, ownersPatStatus: 'ATTRIBUTION_MISMATCH' } } };
    const report = buildPortfolioEvidenceBook({ stocks: [{ ...stocks[0], id: 'alpha' }],
      filings: [filing('q2', 'AAA', '2026-11-05', { result })], integratedResults: [exchange], generatedAt: '2026-12-04' });
    expect(report.stocks[0].result).toMatchObject({ revenueCr: 272.53, patCr: 63.33, patBasis: 'GROUP', patYoYPct: null });
  });

  it('keeps mixed guidance directions and new initiatives attached to their own filing', () => {
    const rows = [filing('a1', 'AAA', '2026-11-05', {
      changes: ['Revenue outlook 2x -> 1.5x (cut)', 'Margin outlook 25% -> 27% (raised)'],
      initiatives: ['New electronics facility commissioned'], challenges: ['Export demand softened']
    })];
    const report = buildPortfolioEvidenceBook({ stocks, filings: rows });
    const alpha = report.stocks[0];
    expect(alpha.guidance.changes.map(x => x.text)).toEqual(['Revenue outlook 2x -> 1.5x (cut)', 'Margin outlook 25% -> 27% (raised)']);
    expect(alpha.guidance.latestMovement.direction).toBe('MIXED');
    expect(alpha.guidance.changes[0].filingId).toBe('a1');
    expect(alpha.newInitiatives[0].url).toBe('https://exchange.example/a1.pdf');
    expect(alpha.commentary.challenges[0].text).toBe('Export demand softened');
    expect(report.stocks[1].guidance.changes).toEqual([]);
  });

  it('ranks only consolidated verified results from the same quarter and leaves missing outcomes unknown', () => {
    const financials = (period, revenueGrowth, patGrowth) => ({ isFinancialResult: true, statementScope: 'CONSOLIDATED', quarterEnded: period,
      revenue: 100, patAttributable: 10, patBasis: 'OWNERS', revenueYoYGrowthPct: revenueGrowth, patYoYGrowthPct: patGrowth });
    const report = buildPortfolioEvidenceBook({ stocks, filings: [
      filing('a1', 'AAA', '2026-11-05', { result: financials('2026-09-30', 20, 10) }),
      filing('b1', 'BBB', '2026-11-05', { result: financials('2026-09-30', 10, 30) }),
      filing('c1', 'CCC', '2026-08-05', { result: financials('2026-06-30', 40, 50) })
    ] });
    expect(report.stocks[0].result.revenueGrowthRank).toMatchObject({ rank: 1, cohort: 2 });
    expect(report.stocks[0].result.patGrowthRank).toMatchObject({ rank: 2, cohort: 2 });
    expect(report.stocks[2].result.revenueGrowthRank).toMatchObject({ rank: 1, cohort: 1, periodEnd: '2026-06-30' });
    expect(report.stocks.every(s => s.guidance.deliveryRank === null && s.guidance.deliveryStatus === 'NO_VERIFIED_OUTCOMES')).toBe(true);
    expect(portfolioEvidenceMarkdown(report)).toContain('delivery unknown');
  });

  it('never grades legacy outcomes or unreviewed ledger claims as management delivery', () => {
    const legacy = [{ ticker: 'AAA', fiscal_year: 'FY26', kind: 'REVENUE_GROWTH', initial: true, status: 'MET' }];
    const claims = [{ id: 'a1', ticker: 'AAA', review_status: 'CANDIDATE', source_quote: 'We target 20% revenue growth in FY27.',
      source_url: 'https://exchange.example/a1.pdf', metric_key: 'REVENUE_GROWTH', target_period: 'FY27', modality: 'FIRM' }];
    const report = buildPortfolioEvidenceBook({ stocks, outcomes: legacy, claims,
      evaluations: [{ claim_id: 'a1', review_status: 'REVIEWED', verdict: 'MET' }] });
    expect(report.stocks[0].guidance.deliveryRank).toBeNull();
    expect(report.stocks[0].guidance.pastPromises).toEqual([]);
    expect(report.stocks[0].guidance.ledgerClaims[0]).toMatchObject({ quote: claims[0].source_quote, reviewStatus: 'CANDIDATE' });
    expect(portfolioEvidenceMarkdown(report)).toContain('not reviewed');
  });

  it('reports a missing ledger migration explicitly and never queries legacy delivery labels', async () => {
    const queries = [];
    const database = { query: async sql => {
      queries.push(sql);
      if (sql.includes('FROM stocks')) return { rows: [{ id: 'a', ticker: 'AAA', company_name: 'Alpha' }] };
      if (sql.includes('to_regclass')) return { rows: [{ claims: null, evaluations: null }] };
      return { rows: [] };
    } };
    const inputs = await loadPortfolioEvidenceInputs(database);
    expect(inputs).toMatchObject({ ledgerStatus: 'MIGRATION_PENDING', claims: [], evaluations: [] });
    expect(queries.some(sql => sql.includes('FROM guidance_outcomes'))).toBe(false);
  });

  it('ranks only reviewed original claims with reviewed, source-linked outcomes and keeps revisions separate', () => {
    const claim = (id, ticker, metric, extra = {}) => ({ id, ticker, metric_key: metric, business_scope: 'GROUP', accounting_scope: 'CONSOLIDATED',
      target_period: 'FY26', target_period_end: '2026-03-31', unit: 'PCT', modality: 'FIRM', speaker_role: 'MANAGEMENT', review_status: 'REVIEWED', reviewed_by: 'analyst', reviewed_at: '2026-05-02',
      source_quote: `Management set ${metric} guidance for FY26.`, source_url: `https://exchange.example/${id}.pdf`, source_announcement_id: id,
      source_text_sha256: 'a'.repeat(64), created_at: '2025-04-01', ...extra });
    const evaluation = (claimId, verdict, extra = {}) => ({ claim_id: claimId, verdict, review_status: 'REVIEWED', reviewed_by: 'analyst', reviewed_at: '2026-05-02',
      outcome_announcement_id: `out-${claimId}`, outcome_source_url: `https://exchange.example/out-${claimId}.pdf`,
      outcome_text_sha256: 'b'.repeat(64), outcome_quote: 'The annual result confirms the actual value.', period_end: '2026-03-31',
      metric_key: claims.find(item => item.id === claimId)?.metric_key, business_scope: 'GROUP', accounting_scope: 'CONSOLIDATED',
      target_period: 'FY26', unit: 'PCT',
      created_at: '2026-05-01', ...extra });
    const claims = [claim('a1', 'AAA', 'REVENUE_GROWTH', { source_filing_date: '2025-05-01' }), claim('a2', 'AAA', 'EBITDA_MARGIN'),
      claim('b1', 'BBB', 'REVENUE_GROWTH'), claim('b2', 'BBB', 'EBITDA_MARGIN'),
      claim('b3', 'BBB', 'PAT_GROWTH', { supersedes_claim_id: 'b1' }), claim('c1', 'CCC', 'REVENUE_GROWTH'),
      claim('a3', 'AAA', 'VOLUME_GROWTH', { modality: 'CONDITIONAL' }),
      claim('a4', 'AAA', 'REVENUE_GROWTH', { source_filing_date: '2025-10-01', created_at: '2025-01-01' })];
    const evaluations = [evaluation('a1', 'MET'), evaluation('a2', 'MISSED'), evaluation('b1', 'MET'), evaluation('b2', 'MET'),
      evaluation('b3', 'MET'), evaluation('c1', 'PENDING'), evaluation('a2', 'MET', { review_status: 'CANDIDATE', created_at: '2026-06-01' }),
      evaluation('a3', 'NOT_SCOREABLE'), evaluation('a4', 'MISSED')];
    const report = buildPortfolioEvidenceBook({ stocks, claims, evaluations });
    expect(report.stocks[1].guidance.deliveryRank).toMatchObject({ rank: 1, met: 2, judged: 2 });
    expect(report.stocks[0].guidance.deliveryRank).toMatchObject({ rank: 2, met: 1, judged: 2 });
    expect(report.stocks[2].guidance.deliveryRank).toBeNull();
    expect(report.stocks[1].guidance.ledgerClaims.find(item => item.id === 'b3').supersedesClaimId).toBe('b1');
    expect(report.stocks[0].guidance.pastPromises[0].resultSource).toBe('https://exchange.example/out-a1.pdf');
    expect(report.stocks[0].guidance.reviewedContext).toEqual([expect.objectContaining({ claimId: 'a3', modality: 'CONDITIONAL', status: 'NOT_SCOREABLE' })]);
  });

  it('keeps future reviews, later-period actuals and conflicting outcomes out of reviewed delivery', () => {
    const claim = (id, metric, end = '2026-03-31') => ({ id, ticker: 'AAA', metric_key: metric, business_scope: 'GROUP', accounting_scope: 'CONSOLIDATED',
      target_period: 'FY26', target_period_end: end, unit: 'PCT', modality: 'FIRM', speaker_role: 'MANAGEMENT',
      review_status: 'REVIEWED', reviewed_by: 'reviewer', reviewed_at: '2026-02-01', source_announcement_id: id + '-guide',
      source_url: 'https://example.com/guide.pdf', source_quote: 'An original target', source_text_sha256: 'a'.repeat(64), created_at: '2026-01-01' });
    const claims = [claim('m1', 'ROCE'), claim('m2', 'REVENUE_GROWTH'), claim('m3', 'CAPACITY', '2027-03-31')];
    const evaluation = (idx, verdict, overrides = {}) => ({ claim_id: claims[idx].id, verdict, review_status: 'REVIEWED', reviewed_by: 'reviewer',
      reviewed_at: '2026-05-04', created_at: '2026-05-03', outcome_filing_date: '2026-05-01', outcome_announcement_id: verdict + idx,
      outcome_source_url: 'https://example.com/outcome.pdf', outcome_quote: 'The published outcome', outcome_text_sha256: 'b'.repeat(64),
      period_end: '2026-03-31', metric_key: claims[idx].metric_key, business_scope: 'GROUP', accounting_scope: 'CONSOLIDATED', target_period: 'FY26', unit: 'PCT', ...overrides });
    const evaluations = [evaluation(0, 'MET'), evaluation(0, 'MISSED'), evaluation(1, 'MET', { reviewed_at: '2026-07-01' }),
      evaluation(1, 'MISSED', { period_end: '2026-06-30' })];
    const { guidance } = buildPortfolioEvidenceBook({ stocks, claims, evaluations, generatedAt: '2026-06-01T00:00:00Z', ledgerStatus: 'AVAILABLE' }).stocks[0];
    expect(guidance.reviewedDeliverySummary).toMatchObject({ due: 2, pending: 1, met: 0, missed: 0, unresolved: 2, conflicts: 1 });
    expect(guidance.openPromises.map(row => row.status)).toEqual(['CONFLICTING_OUTCOMES', 'DUE_WITHOUT_VERIFIED_OUTCOME', 'NOT_DUE']);
    expect(guidance.pastPromises).toEqual([]);
  });

  it('rejects an alert row whose stored source points to another filing and a standalone-only result', () => {
    const wrong = filing('x1', 'AAA', '2026-11-05', { changes: ['Guidance cut'] });
    wrong.event_analysis.institutional_verdict.source_document.announcement_id = 'other';
    const standalone = filing('x2', 'AAA', '2026-11-06', { result: { isFinancialResult: true, statementScope: 'STANDALONE', quarterEnded: '2026-09-30', revenueYoYGrowthPct: 99 } });
    const report = buildPortfolioEvidenceBook({ stocks, filings: [wrong, standalone] });
    expect(report.stocks[0].guidance.changes).toEqual([]);
    expect(report.stocks[0].result).toBeNull();
    expect(report.stocks[0].standaloneResult).toMatchObject({ periodEnd: '2026-09-30' });
    expect(portfolioEvidenceMarkdown(report)).toContain('Standalone result only');
  });

  it('keeps the newest fiscal result when a correction to an older quarter is filed later', () => {
    const result = quarterEnded => ({ isFinancialResult: true, statementScope: 'CONSOLIDATED', quarterEnded, revenue: 100 });
    const olderCorrection = filing('old', 'AAA', '2026-11-20', { result: result('2026-06-30') });
    const current = filing('current', 'AAA', '2026-11-05', { result: result('2026-09-30') });
    const report = buildPortfolioEvidenceBook({ stocks, filings: [olderCorrection, current] });
    expect(report.stocks[0].result).toMatchObject({ filingId: 'current', periodEnd: '2026-09-30' });
    expect(report.stocks[0].resultHistory.map(item => item.periodEnd)).toEqual(['2026-09-30', '2026-06-30']);
  });

  it('shows legacy source status and ISO filing date while rejecting mismatched source IDs', () => {
    const legacy = filing('legacy', 'AAA', 'Tue Nov 03 2026', { changes: ['Revenue guide raised'] });
    legacy.event_analysis.institutional_verdict.source_document = null;
    const wrong = filing('wrong', 'AAA', '2026-11-04', { changes: ['Wrong company guide'] });
    wrong.event_analysis.institutional_verdict.source_document = null;
    wrong.event_analysis.institutional_verdict.source_filing = { announcement_id: 'another' };
    const report = buildPortfolioEvidenceBook({ stocks, filings: [wrong, legacy] });
    expect(report.stocks[0].guidance.changes).toMatchObject([{ filingId: 'legacy', sourceStatus: 'LEGACY_SOURCE_REVIEW' }]);
    expect(portfolioEvidenceMarkdown(report)).toContain('2026-11-03; coverage');
  });

  it('adds ownership history per stock without treating stale holdings as a current signal', () => {
    const withIds = [{ id: 'a', ticker: 'AAA' }, { id: 'b', ticker: 'BBB' }];
    const holdings = [
      { stock_id: 'a', quarter: 'Mar 2026', promoters: 50, fiis: 10, diis: 10, public_holding: 30 },
      { stock_id: 'a', quarter: 'Jun 2026', promoters: 51, fiis: 11, diis: 11, public_holding: 27 },
      { stock_id: 'b', quarter: 'Jun 2026', promoters: 50, fiis: 10, diis: 10, public_holding: 30 },
      { stock_id: 'b', quarter: 'Sep 2026', promoters: 51, fiis: 11, diis: 11, public_holding: 27 }
    ];
    const report = buildPortfolioEvidenceBook({ stocks: withIds, holdings, generatedAt: '2026-11-30T12:00:00Z' });
    expect(report.stocks[0].ownership.status).toBe('STALE');
    expect(report.stocks[0].ownership.allThreeIncreased).toBe(false);
    expect(report.stocks[1].ownership.allThreeIncreased).toBe(true);
    expect(portfolioEvidenceMarkdown(report)).toContain('all three increased');
  });

  it('shows a sourced model tone without calling it management confidence', () => {
    const report = buildPortfolioEvidenceBook({ stocks, filings: [
      filing('a1', 'AAA', '2026-11-05', { tone: 'Confident and optimistic' })
    ] });
    expect(report.stocks[0].management.tone).toMatchObject({ text: 'Confident and optimistic', filingId: 'a1', evidenceStatus: 'MODEL_LABEL_NO_QUOTE' });
    expect(report.stocks[0].management.confidence).toBe('NOT_EVIDENCE_SCORED');
    expect(report.stocks[1].management.tone).toBeNull();
    expect(portfolioEvidenceMarkdown(report)).toContain('no linked supporting quote');
  });

  it('keeps dated tone and initiative history and does not infer a direction from a vague revision', () => {
    const report = buildPortfolioEvidenceBook({ stocks, generatedAt: '2026-11-30T12:00:00Z', filings: [
      filing('old', 'AAA', '2026-06-01', { tone: 'Cautious outlook', initiatives: ['Entered a new product segment'] }),
      filing('new', 'AAA', '2026-11-20', { tone: 'Confident outlook', changes: ['Delivery target revised after order delay'], initiatives: ['New facility announced'] })
    ] });
    const alpha = report.stocks[0];
    expect(alpha.management.toneHistory.map(item => item.text)).toEqual(['Confident outlook', 'Cautious outlook']);
    expect(alpha.guidance.latestMovement.direction).toBe('UNCLASSIFIED');
    expect(alpha.recentInitiatives.map(item => item.text)).toEqual(['New facility announced']);
    expect(portfolioEvidenceMarkdown(report)).toContain('Latest guidance movement:** UNCLASSIFIED');
    expect(portfolioEvidenceMarkdown(report)).toContain('does not prove guidance was unchanged');
  });

  it('uses the latest guidance revision filing without erasing older cuts', () => {
    const report = buildPortfolioEvidenceBook({ stocks, filings: [
      filing('old', 'AAA', '2026-06-01', { changes: ['Revenue guide cut from 20% to 10% (cut)'] }),
      filing('new', 'AAA', '2026-11-20', { changes: ['Revenue guide raised from 10% to 15% (raised)'] })
    ] });
    expect(report.stocks[0].guidance.latestMovement.direction).toBe('RAISED');
    expect(report.stocks[0].guidance.changes).toHaveLength(2);
    expect(report.stocks[0].guidance.changes[1].text).toContain('cut');
  });

  it('links legacy audio observations to the recording instead of the covering letter', () => {
    const audioRow = filing('audio', 'AAA', '2026-11-06', { initiatives: ['New product discussed'] });
    audioRow.event_analysis.institutional_verdict.source_document = null;
    audioRow.event_analysis.audio_media_url = 'https://issuer.example/earnings-call.mp3';
    const report = buildPortfolioEvidenceBook({ stocks, filings: [audioRow] });
    expect(report.stocks[0].newInitiatives[0]).toMatchObject({
      url: 'https://issuer.example/earnings-call.mp3', sourceStatus: 'LEGACY_AUDIO_REVIEW'
    });
    expect(portfolioEvidenceMarkdown(report)).not.toContain('https://exchange.example/audio.pdf');
  });

  it('surfaces source-linked operating evidence separately from an initiative plan', () => {
    const report = buildPortfolioEvidenceBook({ stocks, filings: [filing('a1', 'AAA', '2026-11-30', {
      financial: ['New business Q2 revenue rose from 58 to 253'], initiatives: ['Planning another facility']
    })] });
    expect(report.stocks[0].executionEvidence.financial[0]).toMatchObject({ filingId: 'a1', text: 'New business Q2 revenue rose from 58 to 253' });
    expect(report.stocks[0].newInitiatives[0].text).toBe('Planning another facility');
  });

  it('retains late multi-year segment targets after a filing has many annual targets', () => {
    const row = filing('a1', 'AAA', '2026-11-30', {});
    const highlights = row.event_analysis.institutional_verdict.concall_highlights;
    highlights.annual_guidance = Array.from({ length: 10 }, (_, i) => `Annual metric ${i + 1}: ${i + 1}% this year`);
    highlights.multi_year_targets = Array.from({ length: 9 }, (_, i) => `Segment revenue: ${i + 1} crore in ${i + 1} years`);
    const report = buildPortfolioEvidenceBook({ stocks, filings: [row] });
    expect(report.stocks[0].guidance.targets).toHaveLength(19);
    expect(report.stocks[0].guidance.targets.at(-1).text).toContain('9 crore in 9 years');
  });

  it('fills 4-quarter history and missing XBRL YoY/margins from corroborated completed guidance_history_documents', () => {
    const withId = [{ id: 's1', ticker: 'AAA', company_name: 'Alpha Ltd' }];
    const integratedResults = [{
      stock_id: 's1', published_at: '2026-11-03T13:56:00Z', first_verified_at: '2026-11-03T14:00:00Z',
      content_sha256: 'x'.repeat(64),
      statement: { basis: 'consolidated', periodEnd: '2026-09-30', ixbrlUrl: 'https://example.com/xbrl.html',
        quarter: { revenueCr: 2056.27, groupPatCr: 103.94, ownersPatCr: 103.94, ownersPatStatus: 'RECONCILED' }, priorQuarter: null }
    }];
    const historyDocs = [
      { ticker: 'AAA', filing_date: '2026-11-03T13:50:00Z', source_url: 'https://example.com/q2.pdf',
        statement: { statementScope: 'CONSOLIDATED', quarterEnded: '2026-09-30', revenue: 2030.22, revenueYoYGrowthPct: 32.33, patYoYGrowthPct: 12.46, ebitdaMarginPct: 11.72, ebitdaMarginBpsDelta: -45 } },
      { ticker: 'AAA', filing_date: '2026-08-05T14:00:00Z', source_url: 'https://example.com/q1.pdf',
        statement: { statementScope: 'CONSOLIDATED', quarterEnded: '2026-06-30', revenue: 1736.03, pat: 107.9, revenueYoYGrowthPct: 4.59, patYoYGrowthPct: 2.56, ebitdaMarginPct: 11.67 } }
    ];
    const report = buildPortfolioEvidenceBook({ stocks: withId, integratedResults, historyDocs, generatedAt: '2026-12-06T00:00:00Z' });
    expect(report.stocks[0].resultHistory.map(r => r.periodEnd)).toEqual(['2026-09-30', '2026-06-30']);
    // 2056.27 vs 2030.22 agrees within 2% tolerance -> enriches missing XBRL YoY & EBITDA margin cleanly
    expect(report.stocks[0].resultHistory[0]).toMatchObject({ revenueYoYPct: 32.33, patYoYPct: 12.46, ebitdaMarginPct: 11.72, sourceStatus: 'EXCHANGE_XBRL' });
    expect(report.stocks[0].resultHistory[1]).toMatchObject({ revenueYoYPct: 4.59, ebitdaMarginPct: 11.67, sourceStatus: 'HISTORY_PDF_VERIFIED' });
  });

  it('falls back cleanly to Group-to-Group PAT comparison when prior quarter lacks ownersPatCr', () => {
    const withId = [{ id: 's2', ticker: 'BBB', company_name: 'Beta Ltd' }];
    const integratedResults = [
      {
        stock_id: 's2', published_at: '2026-11-12T12:00:00Z', first_verified_at: '2026-11-12T12:05:00Z',
        content_sha256: 'a'.repeat(64),
        statement: { basis: 'consolidated', periodEnd: '2026-09-30', ixbrlUrl: 'https://example.com/b-sep26.html',
          quarter: { revenueCr: 262.80, groupPatCr: 51.08, ownersPatCr: 51.08, ownersPatStatus: 'RECONCILED' },
          priorQuarter: { revenueCr: 214.59, groupPatCr: 23.90, ownersPatCr: null } }
      }
    ];
    const report = buildPortfolioEvidenceBook({ stocks: withId, integratedResults, generatedAt: '2026-12-06T00:00:00Z' });
    expect(report.stocks[0].result).toMatchObject({ revenueYoYPct: 22.47, patBasis: 'GROUP', patYoYPct: 113.72 });
  });
});
