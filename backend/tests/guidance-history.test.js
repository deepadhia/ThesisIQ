/**
 * Guidance history backfill + trajectory. The full-year statement is the existing synthetic five-column March-quarter fixture
 * (ytd-columns.test.js: FY27 revenue 3,100 vs 2,600 = +19.23%, fyEnded 2027-03-31). Guides are synthetic claims in the shape the
 * extractor returns (free-form metric keys, "overall" scope, UNRESOLVED accounting scope).
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { EXTRACTOR_VERSION, annotateStoredMeasures, classifyHistoryFiling, compactStatement, ensureBackfillJobs, historyWindowStart, ingestPendingShares, readHistoryDocument, requiredWindowDays,
  runGuidanceHistoryBackfill } from '../services/guidance-history.service.js';
import { buildPortfolioTrajectory, buildShareTrajectory, deliveryRecord, statementsByPeriod, trajectoryMarkdown } from '../services/guidance-trajectory.service.js';
import { insideNightWindowIst } from '../scripts/guidance-history-backfill.js';

const fixture = name => fs.readFileSync(path.resolve(process.cwd(), 'backend/tests/fixtures', name), 'utf8');
const doc = (extra = {}) => ({ id: '11111111-1111-4111-8111-111111111111', stock_id: '22222222-2222-4222-8222-222222222222', ticker: 'AAA',
  title: 'Earnings Call Transcript', filing_date: '2026-05-20T10:00:00.000Z', attachment_url: 'https://example.test/a.pdf', doc_kind: 'CALL', ...extra });
const transcript = 'Moderator: Welcome.\nCFO: Thank you.\nAnalyst: A question.\nCFO: For this year we expect revenue growth of 15% to 20% for the company.\n' + 'x'.repeat(2600);
const claim = (extra = {}) => ({ sourceQuote: 'we expect revenue growth of 15% to 20%', speakerRole: 'MANAGEMENT', metricKey: 'revenueGrowth', businessScope: 'overall',
  accountingScope: 'UNRESOLVED', targetPeriod: 'FY27', unit: 'percent', targetLow: 15, targetHigh: 20, comparison: 'RANGE', modality: 'FIRM', ...extra });
const callDoc = (date, claims, extra = {}) => ({ ticker: 'AAA', doc_kind: 'CALL', status: 'COMPLETE', filing_date: date, source_url: `https://example.test/${date}.pdf`, claims, ...extra });

describe('which filings are read', () => {
  it('classifies by exchange title; XBRL and recordings are not read', () => {
    expect(classifyHistoryFiling({ title: 'Investor Presentation' })).toBe('DECK');
    expect(classifyHistoryFiling({ title: 'Analysts/Institutional Investor Meet/Con. Call Updates' })).toBe('CALL');
    expect(classifyHistoryFiling({ title: 'Announcement under Regulation 30 (LODR)-Earnings Call Transcript' })).toBe('CALL');
    expect(classifyHistoryFiling({ title: 'Outcome of Board Meeting' })).toBe('RESULTS');
    expect(classifyHistoryFiling({ title: 'XBRL Financial Results - FY26-Q4' })).toBeNull();
    expect(classifyHistoryFiling({ title: 'Audio recording of earnings call' })).toBeNull();
    expect(classifyHistoryFiling({ title: 'Pendency of Litigation(s)/dispute(s)' })).toBeNull();
  });

  it('classifies generic Updates/Press Release filings by attachment filename or summary without picking up governance notices', () => {
    expect(classifyHistoryFiling({
      title: 'Updates',
      attachment_url: 'https://nsearchives.nseindia.com/corporate/AAA_22042025_Investor_Presentation_22042025.pdf'
    })).toBe('DECK');
    expect(classifyHistoryFiling({
      title: 'Updates',
      attachment_url: 'https://nsearchives.nseindia.com/corporate/AAA_18112025_NSEBSE_Transcript.pdf'
    })).toBe('CALL');
    expect(classifyHistoryFiling({
      title: 'Updates',
      attachment_url: 'https://nsearchives.nseindia.com/corporate/AAA_24082024_AGMTranscriptFY24.pdf'
    })).toBe('CALL');
    expect(classifyHistoryFiling({
      title: 'Updates',
      attachment_url: 'https://nsearchives.nseindia.com/corporate/AAA_30092025_BSENSEvideorecording.pdf'
    })).toBe('CALL');
    expect(classifyHistoryFiling({
      title: 'Announcement under Regulation 30 (LODR)-Updates',
      attachment_url: 'https://www.bseindia.com/xml-data/corpfiling/AttachLive/11111111-2222-3333-4444-555555555555.pdf',
      summary: 'Investor Presentation for Q2 FY27 uploaded.'
    })).toBe('DECK');
    expect(classifyHistoryFiling({
      title: 'Integrated Filing- Governance',
      attachment_url: 'https://nsearchives.nseindia.com/corporate/AAA_10012025_Disclosure_of_Investor_Complaints.pdf'
    })).toBeNull();
  });

  it('uses cover-letter OCR to repair broken URLs on scanned AGM/concall letters and follows the linked transcript PDF', async () => {
    const brokenCover = 'SUB: VIDEO RECORING OF THE 39TH ANNUAL GENERAL MEETING\n' +
      'The video recording and transcript of the AGM shall also be uploaded on the website:\n' +
      'Video link https://issuer.example/reports/agm/co_engi\n Itd\n agm\n call\n 2025\n 240.mp4\n' +
      'Transcript https://issuer.example/reports/agm/co\n engi\n Itd\n agm\n transcript\n 2025.pdf';
    const repairedCover = 'SUB: VIDEO RECORDING OF THE 39TH ANNUAL GENERAL MEETING\n' +
      'Video link https://issuer.example/reports/agm/co_eng_ltd_agm_call_2025_240.mp4\n' +
      'Transcript https://issuer.example/reports/agm/co_eng_ltd_agm_transcript_2025.pdf';
    const transcriptUrl = 'https://issuer.example/reports/agm/co_eng_ltd_agm_transcript_2025.pdf';
    const source = doc({
      title: 'Updates',
      attachment_url: 'https://exchange.example/BSENSEvideorecording.pdf'
    });
    const extract = vi.fn(async (url) => url === source.attachment_url ? brokenCover : transcript);
    const extractDetailed = vi.fn(async () => ({ text: repairedCover, ocrUsed: true, reason: null }));
    const callLlm = vi.fn(async () => JSON.stringify({ claims: [] }));

    const deferred = await readHistoryDocument(source, {
      extract, extractDetailed, ocrQuarters: true, ocrFullYear: false, callLlm,
    });
    expect(deferred).toMatchObject({ status: 'INCOMPLETE', ocrWanted: true });
    expect(extractDetailed).not.toHaveBeenCalled();
    expect(callLlm).not.toHaveBeenCalled();

    const res = await readHistoryDocument(source, { extract, extractDetailed, ocrUnreadableCall: true, callLlm });
    expect(extractDetailed).toHaveBeenCalledWith(source.attachment_url, expect.objectContaining({ forceOcr: true, ocrMode: 'cover' }));
    expect(extract).toHaveBeenCalledWith(transcriptUrl, { allowOcr: false });
    expect(res.sourceUrl).toBe(transcriptUrl);
    expect(res.skipReason).not.toBe('AUDIO_RECORDING_NOTICE');
  });

  it('finds results filed under the titles exchanges actually used (live Dec 2024 / Mar 2025 gaps)', () => {
    const nse = file => `https://nsearchives.nseindia.com/corporate/${file}`;
    // SBCL, JYOTICNC, MOREPENLAB Dec 2024: NSE title "Financial Result Updates" (singular), statements also in the integrated filing
    expect(classifyHistoryFiling({ title: 'Financial Result Updates', attachment_url: nse('BM_Outcome_12022025155241.pdf') })).toBe('RESULTS');
    expect(classifyHistoryFiling({ title: 'Integrated Filing- Financial', attachment_url: nse('SBCL_12022025161052_Integrated_Filing.pdf') })).toBe('RESULTS');
    // HBLENGINE Mar 2025: the results PDF was filed under "Dividend"
    expect(classifyHistoryFiling({ title: 'Dividend', attachment_url: nse('HBLPOWER_24052025141129_OutcomeandfinancialresultsFY2025.pdf') })).toBe('RESULTS');
    expect(classifyHistoryFiling({ title: 'Financial Result Updates', attachment_url: nse('SEIntimationResultsQ3FY25_06022025140611.pdf') })).toBe('RESULTS');
    // look-alikes stay out
    expect(classifyHistoryFiling({ title: 'Dividend', attachment_url: nse('AAA_24052025_Record_Date_Notice.pdf') })).toBeNull();
    expect(classifyHistoryFiling({ title: 'Shareholders meeting', attachment_url: nse('JEENASIKHO_24052025180745_ResultwithScrutinizerReport.pdf') })).toBeNull();
    expect(classifyHistoryFiling({ title: 'Integrated Filing- Governance', attachment_url: nse('AAA_Integrated_Filing_Governance.pdf') })).toBeNull();
    expect(classifyHistoryFiling({ title: 'Statement of deviation(s) or variation(s) under Reg. 32', attachment_url: nse('AAA_StatementOFdeviation_dec2024.pdf') })).toBeNull();
  });

  it('does not queue NSE notices without an attachment, even when the title mentions results', () => {
    const title = 'Clarification - Financial Results';
    expect(classifyHistoryFiling({ title, attachment_url: 'https://nsearchives.nseindia.com/corporate/-' })).toBeNull();
    expect(classifyHistoryFiling({ title, attachment_url: 'https://nsearchives.nseindia.in/corporate/-?ref=history' })).toBeNull();
    expect(classifyHistoryFiling({ title, attachment_url: 'https://nsearchives.nseindia.com/corporate/clarification.pdf' })).toBe('RESULTS');
  });

  it('keeps a dual-source notice eligible for its written transcript', () => {
    expect(classifyHistoryFiling({ title: 'Transcript and video recording of AGM', attachment_url: 'https://exchange.example/opaque.pdf' })).toBe('CALL');
    expect(classifyHistoryFiling({ title: 'Video recording of AGM', attachment_url: 'https://exchange.example/opaque.pdf' })).toBeNull();
  });

  it('an invitation is skipped without any AI call; a twin copy is a DUPLICATE; an image-only PDF is UNREADABLE', async () => {
    const callLlm = vi.fn();
    const invite = await readHistoryDocument(doc(), { extract: async () => 'The company will hold an earnings call on 20 May. Dial-in details below.', callLlm });
    expect(invite).toMatchObject({ status: 'SKIPPED', skipReason: 'NOT_A_TRANSCRIPT' });
    expect(callLlm).not.toHaveBeenCalled();
    expect((await readHistoryDocument(doc(), { extract: async () => '', callLlm })).status).toBe('UNREADABLE');
    const first = await readHistoryDocument(doc(), { extract: async () => transcript, callLlm: async () => JSON.stringify({ claims: [] }) });
    const twin = await readHistoryDocument(doc(), { extract: async () => transcript, callLlm, knownHashes: new Set([`CALL|${first.textSha256}`]) });
    expect(twin.status).toBe('DUPLICATE');
  });

  // the year-to-date figure management cites beside a rupee target is kept with the claim (the transcript text itself is not stored)
  it('keeps the measure and the cited year-to-date figure with a rupee revenue target', async () => {
    const text = transcript.replace('For this year we expect revenue growth of 15% to 20% for the company.',
      'So far, we have achieved around INR 971 crores and our target numbers are around INR 1,350 crores for this year.');
    const rupee = claim({ sourceQuote: 'our target numbers are around INR 1,350 crores for this year.', metricKey: 'revenue', unit: 'INR_CRORES',
      targetLow: 1350, targetHigh: 1350, targetPeriod: 'this year' });
    const result = await readHistoryDocument(doc(), { extract: async () => text, callLlm: async () => JSON.stringify({ claims: [rupee] }) });
    expect(result.claims).toEqual([expect.objectContaining({ targetLow: 1350, measureBasis: null, ytdAnchorCr: 971 })]);
  });

  // calls read before the measure was kept are annotated from their text again, without any AI call; each is done once
  it('annotates stored rupee revenue claims from the re-read text, once, and leaves everything else alone', async () => {
    const text = 'CFO: So far, we have achieved around INR 971 crores and our target numbers are around INR 1,350 crores for this year.';
    const rupee = claim({ sourceQuote: 'our target numbers are around INR 1,350 crores for this year.', metricKey: 'revenue', unit: 'INR_CRORES', targetLow: 1350, targetHigh: 1350 });
    const rows = [
      { id: 'a', ticker: 'AAA', source_url: 'https://example.test/a.pdf', claims: [claim(), rupee] },
      { id: 'b', ticker: 'AAA', source_url: 'https://example.test/b.pdf', claims: [claim()] },                                  // nothing to annotate
      { id: 'c', ticker: 'AAA', source_url: 'https://example.test/c.mp3', claims: [{ ...rupee, sourceQuote: 'INR 900 crores this year' }] },  // text gone
      { id: 'd', ticker: 'AAA', source_url: 'https://example.test/d.pdf', claims: [{ ...rupee, measureBasis: null, ytdAnchorCr: null }] }       // done before
    ];
    const updates = [];
    const database = { query: vi.fn(async (sql, params) => {
      if (/^SELECT/.test(sql.trim())) return { rows };
      if (/UPDATE guidance_history_documents SET claims/.test(sql)) { updates.push({ id: params[0], claims: JSON.parse(params[1]) }); return { rowCount: 1 }; }
      return { rows: [] };
    }) };
    const extract = vi.fn(async url => (url.endsWith('a.pdf') ? text : ''));
    const callLlm = vi.fn();
    const summary = await annotateStoredMeasures({ database, apply: true, extract, log: () => {} });
    expect(callLlm).not.toHaveBeenCalled();
    expect(extract).toHaveBeenCalledTimes(2);
    expect(summary).toMatchObject({ candidates: 2, annotated: 2, anchors: 1, noText: 1, failed: 0 });
    expect(updates.find(u => u.id === 'a').claims).toEqual([claim(), expect.objectContaining({ measureBasis: null, ytdAnchorCr: 971 })]);
    // a claim whose text cannot be read again is still marked, so it is not downloaded every night
    expect(updates.find(u => u.id === 'c').claims[0]).toMatchObject({ ytdAnchorCr: null });
    // a dry run reads but writes nothing
    updates.length = 0;
    const dry = await annotateStoredMeasures({ database, apply: false, extract, log: () => {} });
    expect(dry).toMatchObject({ candidates: 2, anchors: 1 });
    expect(updates).toHaveLength(0);
  });

  it('reads a unique issuer-hosted transcript linked through a short exchange cover and archive page', async () => {
    const cover = 'Transcript of the Conference Call held on May 24, 2024 to discuss Q4 & FY24 Results. ' +
      'The link to access the transcript on the Company website: https://issuer.example/investor/financials-results/';
    const original = doc({ attachment_url: 'https://exchange.example/cover.pdf' });
    const childUrl = 'https://issuer.example/uploads/2024/05/call.pdf';
    const extract = vi.fn(async url => url === original.attachment_url ? cover : transcript);
    const resolveArchiveTranscript = vi.fn(async () => childUrl);
    const result = await readHistoryDocument(original, { extract, resolveArchiveTranscript,
      callLlm: async () => JSON.stringify({ claims: [] }) });
    expect(resolveArchiveTranscript).toHaveBeenCalledWith(cover);
    expect(extract).toHaveBeenCalledWith(childUrl, { allowOcr: false });
    expect(result).toMatchObject({ status: 'INCOMPLETE', sourceUrl: childUrl, acceptedCount: 0 });
    expect(result.lastError).toMatch(/possible forward target/i);
  });

  it('skips a recording-only cover mislabeled as a call update without trying the transcript archive', async () => {
    const cover = 'Intimation of audio recording for the earnings conference call. The transcript will be uploaded to the company website. ' +
      'The audio recording is available here: https://issuer.example/investor/financials-results/';
    const source = doc({ title: 'Analysts/Institutional Investor Meet/Con. Call Updates', attachment_url: 'https://exchange.example/Intimationforaudiorecording.pdf' });
    const resolveArchiveTranscript = vi.fn();
    const callLlm = vi.fn();
    const result = await readHistoryDocument(source, { extract: async () => cover, resolveArchiveTranscript, callLlm });
    expect(result).toMatchObject({ status: 'SKIPPED', skipReason: 'AUDIO_RECORDING_NOTICE' });
    expect(resolveArchiveTranscript).not.toHaveBeenCalled();
    expect(callLlm).not.toHaveBeenCalled();
  });

  it('uses opt-in OCR to classify an image-only call cover without sending the cover to a model', async () => {
    const cover = 'Intimation of Schedule of Analyst/Institutional Investor Meeting. The company will attend a conference.';
    const extractDetailed = vi.fn(async () => ({ text: cover }));
    const callLlm = vi.fn();
    const result = await readHistoryDocument(doc(), { extract: async () => '', ocrUnreadableCall: true, extractDetailed, callLlm });
    expect(result).toMatchObject({ status: 'SKIPPED', ocrUsed: true, skipReason: 'NOT_A_TRANSCRIPT' });
    expect(callLlm).not.toHaveBeenCalled();
  });

  it('skips a rescheduled call invitation whose speaker list resembles a transcript', async () => {
    const invite = 'Sub: Revised Intimation – Rescheduled Earnings Conference Call on Friday, May 29, 2026\n' +
      'The earnings conference call has been rescheduled to discuss Q4 and FY26 results.\n' +
      'Conference call invitation\nPrimary Number: 12345\nSingapore: 99999\nHong Kong: 00000\n' + 'x'.repeat(2600);
    const callLlm = vi.fn();
    const source = doc({ title: 'Analysts/Institutional Investor Meet/Con. Call Updates' });
    expect(await readHistoryDocument(source, { extract: async () => invite, callLlm }))
      .toMatchObject({ status: 'SKIPPED', skipReason: 'NOT_A_TRANSCRIPT' });
    expect(callLlm).not.toHaveBeenCalled();
  });

  it('a results filing is read by the deterministic parser (no AI) and keeps the full-year columns, never raw text', async () => {
    const callLlm = vi.fn();
    const r = await readHistoryDocument(doc({ doc_kind: 'RESULTS', title: 'Outcome of Board Meeting', filing_date: '2027-05-20T10:00:00.000Z' }),
      { extract: async () => fixture('q4-five-column-synthetic.txt'), callLlm });
    expect(r.status).toBe('COMPLETE');
    expect(r.statement).toMatchObject({ fyEnded: '2027-03-31', fyRevenue: 3100, fyRevenuePrior: 2600 });
    expect(callLlm).not.toHaveBeenCalled();
    expect(Object.keys(compactStatement({ revenue: 1, _raw_text: 'x', nested: { a: 1 } }))).toEqual(['revenue']);
  });

  it('other quarters are OCR\'d only when the run allows it; otherwise the filing is flagged ocrWanted (left due, never stored final)', async () => {
    const scanned = 'Statement of Unaudited Financial Results for the quarter ended 30 September. Reverue fom opeatons 228 260998 241757';
    const nov = doc({ doc_kind: 'RESULTS', title: 'Outcome of Board Meeting - Financial Results', filing_date: '2026-11-10T10:00:00.000Z' });
    const extractDetailed = vi.fn(async () => ({ text: fixture('skipper-q2fy27-statement-ocr.txt'), reason: null }));
    const read = await readHistoryDocument(nov, { extract: async () => scanned, extractDetailed, ocrQuarters: true, callLlm: vi.fn() });
    expect(extractDetailed).toHaveBeenCalledWith('https://example.test/a.pdf', expect.objectContaining({ forceOcr: true }));
    expect(read).toMatchObject({ status: 'COMPLETE', ocrUsed: true, statement: { figuresFromOcr: true } });
    const capped = vi.fn();
    const waiting = await readHistoryDocument(nov, { extract: async () => scanned, extractDetailed: capped, ocrQuarters: false, callLlm: vi.fn() });
    expect(capped).not.toHaveBeenCalled();
    expect(waiting).toMatchObject({ ocrWanted: true });
    const imageOnly = await readHistoryDocument(nov, { extract: async () => '', extractDetailed: capped, ocrQuarters: false, callLlm: vi.fn() });
    expect(imageOnly).toMatchObject({ ocrWanted: true });
    // a call transcript without text is simply unreadable (never OCR'd, never waiting)
    expect(await readHistoryDocument(doc(), { extract: async () => '', callLlm: vi.fn() })).toMatchObject({ status: 'UNREADABLE' });
  });

  it('a run OCRs at most maxOcrDocs quarterly statements, full-year statements first; the rest stay due and are not written', async () => {
    const scanned = 'Statement of Unaudited Financial Results for the quarter ended. Reverue fom opeatons 228 260998 241757';
    const rows = [
      doc({ id: 'a1111111-1111-4111-8111-111111111111', title: 'Outcome of Board Meeting - Financial Results', filing_date: '2026-08-10T10:00:00.000Z' }),
      doc({ id: 'a2222222-2222-4222-8222-222222222222', title: 'Outcome of Board Meeting - Financial Results', filing_date: '2026-11-10T10:00:00.000Z' }),
      doc({ id: 'a3333333-3333-4333-8333-333333333333', title: 'Outcome of Board Meeting - Financial Results', filing_date: '2026-05-20T10:00:00.000Z' }),
    ];
    const writes = [];
    const database = { query: async (sql, params) => {
      if (/FROM corporate_announcements/.test(sql)) return { rows };
      if (/INSERT INTO guidance_history_documents/.test(sql)) writes.push(params);
      return { rows: [] };
    } };
    const order = [];
    const extractDetailed = vi.fn(async () => ({ text: fixture('q4-five-column-synthetic.txt'), reason: null }));
    const summary = await runGuidanceHistoryBackfill({ database, tickers: ['AAA'], apply: true, maxOcrDocs: 1, log: (l) => order.push(l),
      extract: async () => scanned, extractDetailed, callLlm: vi.fn() });
    expect(order[0]).toMatch(/2026-05-20 RESULTS/);           // the full-year (March-quarter) statement goes first
    expect(extractDetailed).toHaveBeenCalledTimes(2);         // full year (not capped) + one quarter
    expect(summary).toMatchObject({ ocrDocs: 1, waitingForOcr: 1 });
    expect(writes).toHaveLength(2);                           // the capped quarter is left due, not stored as "no statement"
  });

  it('keeps a combined statement due when only its standalone table was readable', async () => {
    const filing = doc({ doc_kind: 'RESULTS', title: 'Outcome of Board Meeting - Financial Results',
      filing_date: '2027-05-20T10:00:00.000Z' });
    const standalone = fixture('q4-five-column-synthetic.txt').replace('Consolidated Financial Results', 'Standalone Financial Results');
    const unreadableConsolidated = standalone + '\n\nAudited Consolidated Financial Results\nUnreadable scan';
    expect(await readHistoryDocument(filing, { extract: async () => unreadableConsolidated, ocrFullYear: false }))
      .toMatchObject({ status: 'NO_STATEMENT', ocrWanted: true });
    expect(await readHistoryDocument(filing, { extract: async () => unreadableConsolidated,
      extractDetailed: async () => ({ text: standalone, reason: null }) }))
      .toMatchObject({ status: 'NO_STATEMENT', skipReason: 'CONSOLIDATED_STATEMENT_UNREADABLE' });
    expect(await readHistoryDocument(filing, { extract: async () => standalone }))
      .toMatchObject({ status: 'COMPLETE' });
  });

  it('keeps a stale statement out when both the native read and OCR return an older comparison table', async () => {
    const filing = doc({ doc_kind: 'RESULTS', title: 'Outcome of Board Meeting - Financial Results',
      filing_date: '2027-05-20T10:00:00.000Z' });
    const stale = fixture('q4-five-column-synthetic.txt').replace(/202[567]/g, year => String(Number(year) - 2));
    const extractDetailed = vi.fn(async (_url, { acceptOcr }) => {
      expect(acceptOcr(stale)).toBe(false);
      return { text: stale, reason: null };
    });
    expect(await readHistoryDocument(filing, { extract: async () => stale, extractDetailed }))
      .toMatchObject({ status: 'INCOMPLETE', skipReason: 'REPORTING_PERIOD_MISMATCH' });
    expect(extractDetailed).toHaveBeenCalledTimes(1);
  });

  it('holds OCR figures when the source transcription has no provable reporting date', async () => {
    const filing = doc({ doc_kind: 'RESULTS', title: 'Outcome of Board Meeting - Financial Results',
      filing_date: '2027-05-20T10:00:00.000Z' });
    const text = fixture('q4-five-column-synthetic.txt').replace(/\b20(?:25|26|27)\b/g, '');
    const extractDetailed = vi.fn(async (_url, { acceptOcr }) => {
      expect(acceptOcr(text)).toBe(false);
      return { text, reason: null };
    });
    const read = await readHistoryDocument(filing, { extract: async () => '', extractDetailed });
    expect(read).toMatchObject({ status: 'INCOMPLETE', skipReason: 'OCR_REPORTING_PERIOD_UNPROVEN' });
    expect(read.statement).toBeUndefined();
  });

  it('reopens a completed row with a stale period and excludes it from the delivery trajectory', async () => {
    const filing = doc({ doc_kind: 'RESULTS', title: 'Outcome of Board Meeting - Financial Results',
      filing_date: '2027-05-20T10:00:00.000Z' });
    const old = { announcement_id: filing.id, doc_kind: 'RESULTS', status: 'COMPLETE', extractor_version: EXTRACTOR_VERSION,
      statement_period: '2025-03-31', attempts: 1, filing_date: filing.filing_date,
      statement: { quarterEnded: '2025-03-31', fyEnded: '2025-03-31', revenue: 100, fyRevenue: 400 } };
    const database = { query: async sql => {
      if (/FROM corporate_announcements/.test(sql)) return { rows: [filing] };
      if (/FROM guidance_history_documents WHERE ticker/.test(sql)) return { rows: [old] };
      return { rows: [] };
    } };
    expect(await runGuidanceHistoryBackfill({ database, tickers: ['AAA'], callLlm: vi.fn(), log: () => {} }))
      .toMatchObject({ due: 1 });
    expect(statementsByPeriod([old])).toHaveLength(0);
  });

  it('can select the actual statement when a separate stale comparative block also parses', async () => {
    const filing = doc({ doc_kind: 'RESULTS', title: 'Outcome of Board Meeting - Financial Results',
      filing_date: '2027-05-20T10:00:00.000Z' });
    const current = fixture('q4-five-column-synthetic.txt');
    const stale = current.replace(/202[567]/g, year => String(Number(year) - 2));
    expect(await readHistoryDocument(filing, { extract: async () => stale + '\n' + current }))
      .toMatchObject({ status: 'COMPLETE', statement: { quarterEnded: '2027-03-31' } });
  });

  it('a daylight pilot can read text statements while leaving OCR-dependent results due without OCR calls', async () => {
    const annual = doc({ doc_kind: 'RESULTS', title: 'Outcome of Board Meeting - Financial Results',
      filing_date: '2027-05-20T10:00:00.000Z' });
    const database = { query: async sql => {
      if (/FROM corporate_announcements/.test(sql)) return { rows: [annual] };
      return { rows: [] };
    } };
    const extractDetailed = vi.fn();
    const summary = await runGuidanceHistoryBackfill({ database, tickers: ['AAA'], apply: true, allowOcr: false,
      extract: async () => 'Statement of Audited Financial Results. Reverue fom opeatons 228 260998',
      extractDetailed, callLlm: vi.fn(), log: () => {} });
    expect(extractDetailed).not.toHaveBeenCalled();
    expect(summary).toMatchObject({ waitingForOcr: 1, read: 0 });
  });

  it.each(['OCR_UNAVAILABLE', 'OCR_PARTIAL', 'OCR_RATE_LIMITED', 'OCR_BUSY'])(
    'keeps OCR processing bounded after %s and preserves attempts during quota or partial deferrals',
    async reason => {
      const first = doc({ title: 'Outcome of Board Meeting - Financial Results', filing_date: '2026-05-20T10:00:00.000Z' });
      const second = doc({ id: 'a2222222-2222-4222-8222-222222222222',
        title: first.title, filing_date: '2026-08-10T10:00:00.000Z' });
      const native = doc({ id: 'a3333333-3333-4333-8333-333333333333',
        title: first.title, filing_date: '2026-11-10T10:00:00.000Z', attachment_url: 'https://example.test/native.pdf' });
      const writes = [];
      const ocrMarkers = [];
      const database = { query: async (sql, params) => {
        if (/FROM corporate_announcements/.test(sql)) return { rows: [first, second, native] };
        if (/INSERT INTO guidance_history_documents/.test(sql)) writes.push(params);
        if (/INSERT INTO public.guidance_history_documents/.test(sql)) ocrMarkers.push({ sql, params });
        return { rows: [] };
      } };
      const statement = fixture('q4-five-column-synthetic.txt');
      const nativeStatement = fixture('skipper-q2fy27-statement-ocr.txt');
      const extractDetailed = vi.fn().mockResolvedValueOnce({ text: '', reason }).mockResolvedValue({ text: statement, reason: null });
      await runGuidanceHistoryBackfill({ database, tickers: ['AAA'], apply: true, maxOcrDocs: 1,
        extract: async url => url === native.attachment_url ? nativeStatement : '', extractDetailed, callLlm: vi.fn(), log: () => {} });
      const sharedPause = ['OCR_RATE_LIMITED', 'OCR_BUSY'].includes(reason);
      expect(extractDetailed).toHaveBeenCalledTimes(sharedPause ? 1 : 2);
      expect(writes.some(params => params[2] === first.id)).toBe(reason === 'OCR_UNAVAILABLE');
      expect(writes.some(params => params[2] === native.id && params[9] === 'COMPLETE')).toBe(true);
      expect(ocrMarkers.map(entry => entry.params[2])).toEqual(sharedPause ? [first.id, second.id] : reason === 'OCR_PARTIAL' ? [first.id] : []);
      expect(ocrMarkers.every(entry => !/attempts|statement=/.test(entry.sql))).toBe(true);
    },
  );

  it('gives an untried quarterly statement the OCR slot ahead of a recently partial scan', async () => {
    const first = doc({ title: 'Outcome of Board Meeting', filing_date: '2026-08-06T10:00:00Z', attachment_url: 'https://x/partial.pdf' });
    const second = doc({ ...first, id: 'a3333333-3333-4333-8333-333333333333', filing_date: '2026-08-07T10:00:00Z', attachment_url: 'https://x/next.pdf' });
    const partial = { announcement_id: first.id, doc_kind: 'RESULTS', status: 'PENDING', skip_reason: 'OCR_REQUIRED',
      source_url: first.attachment_url, last_error: 'OCR_PARTIAL', updated_at: '2026-08-22T00:00:00Z', extractor_version: EXTRACTOR_VERSION };
    const database = { query: async sql => ({ rows: /FROM corporate_announcements/.test(sql) ? [first, second]
      : /FROM guidance_history_documents WHERE ticker/.test(sql) ? [partial] : [] }) };
    const ocr = vi.fn(async () => ({ text: '', reason: 'OCR_PARTIAL' }));
    const result = await runGuidanceHistoryBackfill({ database, tickers: ['AAA'], apply: true, maxOcrDocs: 1,
      extract: async () => '', extractDetailed: ocr, callLlm: vi.fn(), log: () => {} });
    expect(ocr.mock.calls.map(([url]) => url)).toEqual([second.attachment_url]);
    expect(result).toMatchObject({ read: 0, waitingForOcr: 2, knownOcrWaits: 1 });
  });

  it('remembers OCR-only results during a shared cooldown and still reads uncached filings', async () => {
    const scanned = doc({ title: 'Outcome of Board Meeting', filing_date: '2027-05-20T10:00:00Z',
      attachment_url: 'https://example.test/scanned.pdf' });
    const native = doc({ ...scanned, id: 'a3333333-3333-4333-8333-333333333333', attachment_url: 'https://example.test/native.pdf' });
    const queries = [];
    let cooling = true;
    const database = { query: async (sql, params) => {
      queries.push([sql, params]);
      if (/FROM corporate_announcements/.test(sql)) return { rows: [scanned, native] };
      if (/FROM system_settings/.test(sql)) return { rows: [{ value: { until: cooling ? Date.now() + 60_000 : 0 } }] };
      if (/FROM guidance_history_documents WHERE ticker/.test(sql)) return { rows: [pending] };
      return { rows: [] };
    } };
    const pending = { announcement_id: scanned.id, doc_kind: 'RESULTS', ticker: 'AAA', source_url: scanned.attachment_url,
      skip_reason: 'OCR_REQUIRED', status: 'PENDING', extractor_version: EXTRACTOR_VERSION, attempts: 0 };
    const statement = fixture('q4-five-column-synthetic.txt');
    const extract = vi.fn(async url => url === native.attachment_url ? statement : '');
    const ocr = vi.fn(async () => ({ text: statement, reason: null }));
    const run = () => runGuidanceHistoryBackfill({ database, tickers: ['AAA'], apply: true, extract, extractDetailed: ocr,
      callLlm: vi.fn(), log: () => {} });
    expect(await run()).toMatchObject({ read: 1, waitingForOcr: 1, byStatus: { COMPLETE: 1 } });
    expect(extract.mock.calls.map(([url]) => url)).toEqual([native.attachment_url]);
    expect(ocr).not.toHaveBeenCalled();
    expect(JSON.parse(queries.find(([sql]) => /UPDATE guidance_backfill_jobs/.test(sql))[1][0]))
      .toEqual([{ ticker: 'AAA', total: 2, done: 1 }]);
    cooling = false;
    expect(await run()).toMatchObject({ waitingForOcr: 0, knownOcrWaits: 0, byStatus: { COMPLETE: 2 } });
    expect(ocr).toHaveBeenCalledTimes(1);
    expect(ocr.mock.calls[0][0]).toBe(scanned.attachment_url);
  });

  it('resumes OCR within the same batch after a temporary shared pacing window', async () => {
    const first = doc({ title: 'Outcome of Board Meeting', filing_date: '2027-05-16T10:00:00Z', attachment_url: 'https://x/first.pdf' });
    const native = doc({ ...first, id: 'a3333333-3333-4333-8333-333333333333', filing_date: '2027-05-17T10:00:00Z',
      attachment_url: 'https://x/native.pdf' });
    const later = doc({ ...first, id: 'a4444444-4444-4444-8444-444444444444', filing_date: '2027-05-18T10:00:00Z',
      attachment_url: 'https://x/later.pdf' });
    const database = { query: async sql => ({ rows: /FROM corporate_announcements/.test(sql) ? [first, native, later] : [] }) };
    const statement = fixture('q4-five-column-synthetic.txt');
    let now = Date.parse('2027-05-19T01:30:00Z');
    const time = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const ocr = vi.fn().mockResolvedValueOnce({ text: '', reason: 'OCR_BUSY', retryAfterMs: 15000 })
      .mockResolvedValueOnce({ text: statement, reason: null });
    try {
      const run = await runGuidanceHistoryBackfill({ database, tickers: ['AAA'], apply: true,
        extract: async url => {
          if (url !== native.attachment_url) return '';
          now += 16000;
          return statement;
        },
        extractDetailed: ocr, callLlm: vi.fn(), log: () => {} });
      expect(run).toMatchObject({ waitingForOcr: 1, read: 2, byStatus: { COMPLETE: 2 } });
      expect(ocr.mock.calls.map(([url]) => url)).toEqual([first.attachment_url, later.attachment_url]);
    } finally {
      time.mockRestore();
    }
  });

  it('re-reads an old-version result without treating its own saved hash as a duplicate', async () => {
    const annual = doc({ doc_kind: 'RESULTS', title: 'Outcome of Board Meeting', filing_date: '2027-05-20T10:00:00.000Z' });
    const source = fixture('q4-five-column-synthetic.txt');
    const firstRead = await readHistoryDocument(annual, { extract: async () => source, callLlm: vi.fn() });
    const writes = [];
    const database = { query: async (sql, params) => {
      if (/FROM corporate_announcements/.test(sql)) return { rows: [annual] };
      if (/FROM guidance_history_documents WHERE ticker/.test(sql)) return { rows: [{ announcement_id: annual.id, doc_kind: 'RESULTS', ticker: 'AAA',
        status: 'COMPLETE', extractor_version: 'old-version', attempts: 1, text_sha256: firstRead.textSha256 }] };
      if (/INSERT INTO guidance_history_documents/.test(sql)) writes.push(params);
      return { rows: [] };
    } };
    const summary = await runGuidanceHistoryBackfill({ database, tickers: ['AAA'], apply: true, extract: async () => source,
      callLlm: vi.fn(), log: () => {} });
    expect(summary.byStatus).toEqual({ COMPLETE: 1 });
    expect(writes[0][9]).toBe('COMPLETE');
    expect(JSON.parse(writes[0][14])).toMatchObject({ fyEnded: '2027-03-31', fyRevenue: 3100 });
  });

  it('retries an old duplicate result whose only matching hash was its own prior read', async () => {
    const annual = doc({ doc_kind: 'RESULTS', title: 'Outcome of Board Meeting', filing_date: '2027-05-20T10:00:00.000Z' });
    const source = fixture('q4-five-column-synthetic.txt');
    const prior = await readHistoryDocument(annual, { extract: async () => source, callLlm: vi.fn() });
    const writes = [];
    const database = { query: async (sql, params) => {
      if (/FROM corporate_announcements/.test(sql)) return { rows: [annual] };
      if (/FROM guidance_history_documents WHERE ticker/.test(sql)) return { rows: [{ announcement_id: annual.id, doc_kind: 'RESULTS', ticker: 'AAA',
        status: 'DUPLICATE', extractor_version: 'old-version', attempts: 2, text_sha256: prior.textSha256 }] };
      if (/INSERT INTO guidance_history_documents/.test(sql)) writes.push(params);
      return { rows: [] };
    } };
    const summary = await runGuidanceHistoryBackfill({ database, tickers: ['AAA'], apply: true, extract: async () => source,
      callLlm: vi.fn(), log: () => {} });
    expect(summary.byStatus).toEqual({ COMPLETE: 1 });
    expect(writes[0][9]).toBe('COMPLETE');
  });

  it('can revisit older skipped call covers for a scoped archive-link repair', async () => {
    const call = doc({ title: 'Analysts/Institutional Investor Meet/Con. Call Updates' });
    const database = { query: async sql => {
      if (/FROM corporate_announcements/.test(sql)) return { rows: [call] };
      if (/FROM guidance_history_documents WHERE ticker/.test(sql)) return { rows: [{ announcement_id: call.id, doc_kind: 'CALL', ticker: 'AAA',
        status: 'SKIPPED', skip_reason: 'NOT_A_TRANSCRIPT', extractor_version: EXTRACTOR_VERSION, attempts: 1,
        text_sha256: 'a'.repeat(64) }] };
      return { rows: [] };
    } };
    const ordinary = await runGuidanceHistoryBackfill({ database, tickers: ['AAA'], apply: false, callLlm: vi.fn() });
    const revisiting = await runGuidanceHistoryBackfill({ database, tickers: ['AAA'], apply: false,
      revisitSkipped: true, callLlm: vi.fn() });
    expect(ordinary.due).toBe(0);
    expect(revisiting).toMatchObject({ due: 1, byStatus: { WOULD_READ: 1 } });
  });

  it('can revisit a previously empty complete deck only when explicitly requested', async () => {
    const database = { query: async sql => {
      if (/FROM corporate_announcements ca/.test(sql)) return { rows: [{ id: 'a1', stock_id: 's1', ticker: 'AAA', title: 'Investor Presentation',
        filing_date: '2026-05-20T10:00:00Z', attachment_url: 'https://example.test/deck.pdf' }] };
      if (/FROM guidance_history_documents/.test(sql)) return { rows: [{ announcement_id: 'a1', ticker: 'AAA', doc_kind: 'DECK',
        status: 'COMPLETE', accepted_count: 0, extractor_version: EXTRACTOR_VERSION, attempts: 1, text_sha256: 'old' }] };
      return { rows: [] };
    } };
    expect((await runGuidanceHistoryBackfill({ database, tickers: ['AAA'], apply: false, callLlm: vi.fn() })).due).toBe(0);
    expect((await runGuidanceHistoryBackfill({ database, tickers: ['AAA'], apply: false, revisitEmpty: true, callLlm: vi.fn() })).due).toBe(1);
  });

  it('a full-year (March-quarter) statement with a scanned text layer is re-read with page OCR; other quarters wait for the run to allow it', async () => {
    const extractDetailed = vi.fn(async () => ({ text: fixture('q4-five-column-synthetic.txt'), reason: null }));
    const scanned = 'Statement of Audited Financial Results for the quarter and year ended 31 March. Revenue o aperstans 9l2.4 Soptember';
    const r = await readHistoryDocument(doc({ doc_kind: 'RESULTS', title: 'Outcome of Board Meeting - Financial Results', filing_date: '2027-05-20T10:00:00.000Z' }),
      { extract: async () => scanned, extractDetailed, callLlm: vi.fn() });
    expect(extractDetailed).toHaveBeenCalledWith('https://example.test/a.pdf', expect.objectContaining({ forceOcr: true }));
    expect(r).toMatchObject({ status: 'COMPLETE', statement: { fyRevenue: 3100, figuresFromOcr: true } });
    const imageOnly = await readHistoryDocument(doc({ doc_kind: 'RESULTS', title: 'Financial Results', filing_date: '2027-05-20T10:00:00.000Z' }),
      { extract: async () => '', extractDetailed, callLlm: vi.fn() });
    expect(imageOnly.status).toBe('COMPLETE');
    const deferred = await readHistoryDocument(doc({ doc_kind: 'RESULTS', title: 'Financial Results', filing_date: '2027-05-20T10:00:00.000Z' }),
      { extract: async () => scanned, extractDetailed: async () => ({ text: '', reason: 'OCR_QUOTA' }), callLlm: vi.fn() });
    expect(deferred).toMatchObject({ status: 'INCOMPLETE', ocrDeferred: true });
    const q3 = vi.fn();
    const nov = await readHistoryDocument(doc({ doc_kind: 'RESULTS', title: 'Financial Results', filing_date: '2026-11-10T10:00:00.000Z' }),
      { extract: async () => scanned, extractDetailed: q3, callLlm: vi.fn() });
    expect(q3).not.toHaveBeenCalled();
    expect(nov.status).toBe('NO_STATEMENT');
  });

  it('a transcript claim survives only with its exact quote; a rate-limited AI run is INCOMPLETE and flags the stop', async () => {
    const ok = await readHistoryDocument(doc(), { extract: async () => transcript, callLlm: async () => JSON.stringify({ claims: [claim()] }) });
    expect(ok).toMatchObject({ status: 'COMPLETE', acceptedCount: 1, usedLlm: true });
    const limited = await readHistoryDocument(doc(), { extract: async () => transcript,
      callLlm: async () => { const e = new Error('all providers 429'); e.rateLimited = true; throw e; } });
    expect(limited).toMatchObject({ status: 'INCOMPLETE', rateLimited: true });
  });

  it('a run stops at the first rate-limit exhaustion and writes nothing in dry-run', async () => {
    const queries = [];
    const database = { query: async (sql, params) => {
      queries.push(sql);
      if (/FROM corporate_announcements/.test(sql)) return { rows: [doc({ title: 'Earnings Call Transcript' }), doc({ id: '33333333-3333-4333-8333-333333333333', title: 'Earnings Call Transcript' })] };
      return { rows: [] };
    } };
    const dry = await runGuidanceHistoryBackfill({ database, tickers: ['AAA'], callLlm: vi.fn(), apply: false });
    expect(dry.byStatus).toEqual({ WOULD_READ: 2 });
    expect(queries.some(sql => /INSERT|UPDATE/.test(sql))).toBe(false);
    const wet = await runGuidanceHistoryBackfill({ database, tickers: ['AAA'], apply: true, extract: async () => transcript,
      callLlm: async () => { const e = new Error('429'); e.rateLimited = true; throw e; }, log: () => {} });
    expect(wet).toMatchObject({ read: 1, stoppedBy: 'RATE_LIMITED' });
  });

  it('job progress counts every classified filing, so a share with filings still due is never COMPLETE', async () => {
    const calls = [];
    const database = { query: async (sql, params) => {
      calls.push({ sql, params });
      if (/FROM corporate_announcements/.test(sql)) return { rows: [doc({ id: '33333333-3333-4333-8333-333333333331' }), doc({ id: '33333333-3333-4333-8333-333333333332' }), doc({ id: '33333333-3333-4333-8333-333333333333' })] };
      return { rows: [] };
    } };
    // budget 1 AI document: the first empty read fails its coverage check and all three remain due
    await runGuidanceHistoryBackfill({ database, tickers: ['AAA'], apply: true, maxLlmDocs: 1, extract: async () => transcript,
      callLlm: async () => JSON.stringify({ claims: [] }), log: () => {} });
    const update = calls.find((c) => /UPDATE guidance_backfill_jobs/.test(c.sql));
    expect(JSON.parse(update.params[0])).toEqual([{ ticker: 'AAA', total: 3, done: 0 }]);
  });

  it('keeps failed reads visible in job progress during cooldown and after retry exhaustion', async () => {
    const pending = doc();
    const exhausted = doc({ id: '33333333-3333-4333-8333-333333333331' });
    const database = { query: vi.fn(async sql => {
      if (/FROM corporate_announcements/.test(sql)) return { rows: [pending, exhausted] };
      if (/FROM guidance_history_documents/.test(sql)) return { rows: [
        { announcement_id: pending.id, ticker: 'AAA', doc_kind: 'CALL', status: 'INCOMPLETE', attempts: 1,
          next_attempt_at: '2099-01-01T00:00:00Z' },
        { announcement_id: exhausted.id, ticker: 'AAA', doc_kind: 'CALL', status: 'FAILED', attempts: 100 }
      ] };
      return { rows: [] };
    }) };
    const summary = await runGuidanceHistoryBackfill({ database, tickers: ['AAA'], apply: true, callLlm: vi.fn() });
    expect(summary.due).toBe(0);
    const [, params] = database.query.mock.calls.find(([sql]) => /UPDATE guidance_backfill_jobs/.test(sql));
    expect(JSON.parse(params[0])).toEqual([{ ticker: 'AAA', total: 2, done: 0 }]);
  });

  it('the PM2 entry runs on load (under PM2 argv[1] is the container, so an "executed directly" check would never run)', () => {
    const job = fs.readFileSync(path.resolve(process.cwd(), 'backend/scripts/guidance-history-job.js'), 'utf8');
    const code = job.replace(/\/\*[\s\S]*?\*\//g, '');
    expect(code).toMatch(/await main\(process\.argv\)/);
    expect(code).not.toMatch(/import\.meta\.url|process\.argv\[1\]/);
    expect(fs.readFileSync(path.resolve(process.cwd(), 'scripts/update-oracle-daemon.sh'), 'utf8')).toMatch(/pm2 start backend\/scripts\/guidance-history-job\.js/);
  });

  it('the window covers the last two COMPLETED fiscal years from their start, and rolls on 1 April IST', () => {
    expect(historyWindowStart(new Date('2026-12-02T00:00:00Z')).toISOString()).toBe('2024-03-31T18:30:00.000Z');   // 1 Apr 2024 IST
    expect(historyWindowStart(new Date('2027-03-31T18:00:00Z')).toISOString()).toBe('2024-03-31T18:30:00.000Z');   // 31 Mar 23:30 IST
    expect(historyWindowStart(new Date('2027-03-31T19:00:00Z')).toISOString()).toBe('2025-03-31T18:30:00.000Z');   // 1 Apr 00:30 IST
    expect(requiredWindowDays(new Date('2026-12-02T00:00:00Z'))).toBeGreaterThan(970);
  });

  it('syncs unswept windows even if an old filing exists, limits each run, and stores the successful sync date', async () => {
    const now = new Date('2026-12-02T00:00:00Z');
    const calls = [];
    const database = { query: async (sql, params) => {
      calls.push({ sql, params });
      if (/SELECT j.stock_id, j.ticker/.test(sql)) return { rows: [
        { stock_id: 's1', ticker: 'OLD', window_days: 730, filings_ingested_at: '2026-12-01', first_filing: '2024-11-04T00:00:00Z' },
        { stock_id: 's2', ticker: 'DEEP', window_days: 730, filings_ingested_at: '2026-12-01', first_filing: '2024-04-05T00:00:00Z' },
        { stock_id: 's3', ticker: 'NEW1', window_days: 730, filings_ingested_at: null, first_filing: null },
        { stock_id: 's4', ticker: 'NEW2', window_days: 730, filings_ingested_at: null, first_filing: null }] };
      return { rows: [] };
    } };
    const sync = vi.fn(async () => ({ saved: 3 }));
    const out = await ingestPendingShares(database, { sync, now, maxSyncs: 2, log: () => {} });
    expect(out.map((o) => `${o.ticker}:${o.action}`)).toEqual(['OLD:SYNC_TO_WINDOW_START', 'DEEP:SYNC_TO_WINDOW_START', 'NEW1:SYNC_NEXT_RUN', 'NEW2:SYNC_NEXT_RUN']);
    expect(sync).toHaveBeenCalledWith('s1', 'OLD', requiredWindowDays(now), { historical: true });
    expect(sync).toHaveBeenCalledWith('s2', 'DEEP', requiredWindowDays(now), { historical: true });
    expect(calls[0].sql).toContain("j.filings_ingested_at - j.window_days * INTERVAL '24 hours' > $1::timestamptz");
    expect(calls[0].params[0]).toEqual(historyWindowStart(now));
    expect(calls.filter(c => /window_days=\$2/.test(c.sql)).map(c => c.params)).toEqual([
      ['s1', requiredWindowDays(now), now], ['s2', requiredWindowDays(now), now]
    ]);
  });

  it('records a failed historical sync without advancing its coverage and can explicitly resweep a completed job', async () => {
    const database = { query: vi.fn(async sql => ({ rows: /SELECT j.stock_id, j.ticker/.test(sql)
      ? [{ stock_id: 's1', ticker: 'AAA' }] : [] })) };
    const sync = vi.fn(async () => { throw new Error('Dated NSE archive returned HTTP 429'); });
    const result = await ingestPendingShares(database, { tickers: ['AAA'], resyncSources: true, sync, log: () => {} });
    expect(result).toEqual([{ ticker: 'AAA', action: 'SYNC_FAILED', error: 'Dated NSE archive returned HTTP 429' }]);
    expect(database.query.mock.calls[0][1].slice(1)).toEqual([['AAA'], true]);
    expect(database.query.mock.calls.some(([sql]) => /window_days=\$2/.test(sql))).toBe(false);
  });

  it('a ticker-scoped run creates and syncs jobs for that ticker only', async () => {
    const calls = [];
    const database = { query: async (sql, params) => {
      calls.push({ sql, params });
      if (/SELECT j.stock_id, j.ticker/.test(sql)) return { rows: [
        { stock_id: 's1', ticker: 'AAA', window_days: 730, first_filing: null },
        { stock_id: 's2', ticker: 'BBB', window_days: 730, first_filing: null }] };
      return { rows: [], rowCount: 0 };
    } };
    const sync = vi.fn(async () => ({ saved: 1 }));
    await ensureBackfillJobs(database, { tickers: ['AAA'] });
    const out = await ingestPendingShares(database, { tickers: ['AAA'], sync, log: () => {} });
    expect(calls[0].params).toEqual([['AAA']]);
    expect(calls[1].params[1]).toEqual(['AAA']);
    expect(sync).toHaveBeenCalledTimes(1);
    expect(sync).toHaveBeenCalledWith('s1', 'AAA', expect.any(Number), { historical: true });
    expect(out).toHaveLength(1);
  });

  it('the nightly job only runs 00:00-07:30 IST', () => {
    expect(insideNightWindowIst(new Date('2026-12-01T20:00:00Z'))).toBe(true);   // 01:30 IST
    expect(insideNightWindowIst(new Date('2026-12-01T03:00:00Z'))).toBe(false);  // 08:30 IST
  });
});

describe('guidance trajectory and delivery', () => {
  const fyStatement = { ticker: 'AAA', doc_kind: 'RESULTS', status: 'COMPLETE', filing_date: '2027-05-20T10:00:00.000Z', source_url: 'https://example.test/fy27.pdf',
    statement: { quarterEnded: '2027-03-31', fyEnded: '2027-03-31', fyRevenue: 3100, fyRevenuePrior: 2600, fyRevenueYoYGrowthPct: 19.23, statementScope: 'CONSOLIDATED', revenue: 900 } };

  const annual = (year, revenueCr, extra = {}) => ({
    stock_id: 'stock-a',
    published_at: `${year}-05-20T10:00:00Z`,
    first_verified_at: `${year}-05-23T10:00:00Z`,
    content_sha256: String(revenueCr),
    statement: {
      basis: 'consolidated', periodEnd: `${year}-03-31`,
      xbrlUrl: `https://nsearchives.nseindia.in/corporate/xbrl/${year}.xml`,
      ytd: { start: `${year - 1}-04-01`, end: `${year}-03-31`, revenueCr, groupPatCr: 300 },
      ...extra
    }
  });
  const originalGuide = callDoc('2026-05-20T10:00:00Z', [claim()]);
  const asOf = '2027-06-01T00:00:00Z';

  it('uses verified exchange annual revenue for the right stock without inflating document coverage or corroboration', () => {
    const integratedResults = [annual(2026, 2600), annual(2027, 3100), { ...annual(2027, 1800), stock_id: 'stock-b' }];
    const [share] = buildPortfolioTrajectory({ documents: [originalGuide], asOf, integratedResults, stocks: [{ id: 'stock-a', ticker: 'AAA' }] });
    expect(share.coverage.RESULTS).toEqual({});
    expect(share.tracks[0]).toMatchObject({
      state: 'JUDGED', outcomeOnOriginal: { status: 'MET' },
      fullYearStatementUrl: integratedResults[1].statement.xbrlUrl,
      evidence: { status: 'SINGLE_STATEMENT', sourceKind: 'EXCHANGE_XBRL', comparisonUrl: integratedResults[0].statement.xbrlUrl }
    });
  });

  it('holds conflicting, wrong-scope and period-mismatched XML, and keeps an existing consolidated statement', () => {
    const prior = annual(2026, 2600);
    const current = annual(2027, 3100);
    const build = (integratedResults, documents = [originalGuide], cutoff = asOf) =>
      buildShareTrajectory({ ticker: 'AAA', documents, integratedResults, asOf: cutoff }).tracks[0];
    expect(build([prior, current, annual(2027, 1700)]).fullYearStatementUrl).toBeNull();
    expect(build([prior, { ...current, statement: { ...current.statement, basis: 'standalone' } }]).fullYearStatementUrl).toBeNull();
    expect(build([prior, { ...current, statement: { ...current.statement, ytd: { ...current.statement.ytd, start: '2027-01-01' } } }]).fullYearStatementUrl).toBeNull();
    expect(build([prior, current], [originalGuide], '2027-05-21T00:00:00Z').fullYearStatementUrl).toBeNull();
    expect(build([prior, annual(2027, 1700)], [originalGuide, fyStatement]).fullYearStatementUrl).toBe(fyStatement.source_url);
    expect(build([current]).state).toBe('NOT_COMPARABLE');
  });

  // SKIPPER / LUMAXTECH / SBCL FY25 (2026-12-05): the exchange annual XML carries no prior-year column and FY24 predates the integrated
  // filing, so a growth guide could never be judged; the year's own nine-month statement prints last year's full-year revenue
  it('takes last year revenue for an exchange annual figure from the same scope statement of that year that prints it', () => {
    const nineMonths = (scope, fyPriorRevenue = 2600) => ({ ticker: 'AAA', doc_kind: 'RESULTS', status: 'COMPLETE', filing_date: '2027-02-10T10:00:00.000Z',
      source_url: `https://example.test/9m-${scope}.pdf`, statement: { quarterEnded: '2026-12-31', ytdMonths: 9, ytdRevenue: 2300, ytdRevenuePrior: 1900,
        fyPriorRevenue, statementScope: scope, revenue: 800 } });
    const build = docs => buildShareTrajectory({ ticker: 'AAA', documents: [originalGuide, ...docs], integratedResults: [annual(2027, 3100)], asOf }).tracks[0];
    expect(build([nineMonths('CONSOLIDATED')])).toMatchObject({ state: 'JUDGED', outcomeOnOriginal: { status: 'MET' },
      evidence: { sourceKind: 'EXCHANGE_XBRL', comparisonUrl: 'https://example.test/9m-CONSOLIDATED.pdf' } });
    expect(build([nineMonths('CONSOLIDATED')]).outcomeOnOriginal.line).toMatch(/\+19\.2%.*₹3,100 Cr vs ₹2,600 Cr/);
    // another entity's prior year never stands in, and the exchange's own prior-year figure wins when it exists
    expect(build([nineMonths('STANDALONE', 900)]).state).toBe('NOT_COMPARABLE');
    const both = buildShareTrajectory({ ticker: 'AAA', documents: [originalGuide, nineMonths('CONSOLIDATED', 2500)],
      integratedResults: [annual(2026, 2600), annual(2027, 3100)], asOf }).tracks[0];
    expect(both.evidence.comparisonUrl).toBe(annual(2026, 2600).statement.xbrlUrl);
  });

  // Like-for-like: a rupee target is judged on the measure management named. INOX India's real figures, moved to FY27: on the Q3 call
  // "so far, we have achieved around INR 971 crores and our target numbers are around INR 1,350 crores for this year"; 9M revenue
  // 936.6 + other income 34.6 = 971.2 total income; the year closed at revenue 1,306.0 + other income 40.67 = 1,346.67 total income.
  describe('a rupee target is judged on the measure management named', () => {
    const target = (extra = {}) => callDoc('2027-02-10T10:00:00Z', [claim({ sourceQuote: 'our target numbers are around INR 1,350 crores for this year.',
      metricKey: 'revenue', unit: 'INR_CRORES', targetLow: 1350, targetHigh: 1350, comparison: 'AT_LEAST', measureBasis: null, ytdAnchorCr: 971, ...extra })]);
    const nineMonths = (extra = {}) => ({ ticker: 'AAA', doc_kind: 'RESULTS', status: 'COMPLETE', filing_date: '2027-02-07T10:00:00.000Z',
      source_url: 'https://example.test/9m.pdf', statement: { quarterEnded: '2026-12-31', ytdMonths: 9, ytdRevenue: 936.6, ytdRevenuePrior: 856.83,
        fyPriorRevenue: 1133.34, ytdOtherIncome: 34.6, ytdOtherIncomePrior: 20.1, fyPriorOtherIncome: 31.31, statementScope: 'CONSOLIDATED', revenue: 333.63, ...extra } });
    const yearEnd = (ytd = { otherIncomeCr: 40.67, totalIncomeCr: 1346.67 }) => {
      const record = annual(2027, 1306);
      return { ...record, statement: { ...record.statement, ytd: { ...record.statement.ytd, ...ytd } } };
    };
    const build = (docs, records = [yearEnd()]) => buildShareTrajectory({ ticker: 'AAA', documents: docs, integratedResults: records, asOf }).tracks
      .find(t => t.kind === 'REVENUE_ABS');

    it('the year-to-date figure management cited is total income, so the year is judged on total income', () => {
      const track = build([nineMonths(), target()]);
      expect(track).toMatchObject({ state: 'JUDGED', measure: 'TOTAL_INCOME', outcomeOnOriginal: { status: 'MET' } });
      expect(track.outcomeOnOriginal.line).toMatch(/Total income FY27 guide ₹1,350 Cr: delivered ₹1,347 Cr \(99\.8% of the target, in line with a point target\)/);
    });

    it('a cited figure that is revenue, or no cited figure, is judged on revenue from operations', () => {
      const onRevenue = build([nineMonths(), target({ ytdAnchorCr: 936 })]);
      expect(onRevenue).toMatchObject({ state: 'JUDGED', measure: 'REVENUE', outcomeOnOriginal: { status: 'MISSED' } });
      expect(onRevenue.outcomeOnOriginal.line).toMatch(/Revenue FY27 guide ₹1,350 Cr: delivered ₹1,306 Cr \(96\.7% of the target\)/);
      expect(build([nineMonths(), target({ ytdAnchorCr: null })])).toMatchObject({ measure: 'REVENUE', outcomeOnOriginal: { status: 'MISSED' } });
    });

    it('no verdict when the measure cannot be told apart or its full-year figure was not read', () => {
      // the cited figure is not revenue, and the statement shows no other income to test total income: unclear, not judged
      const unclear = build([nineMonths({ ytdOtherIncome: undefined }), target()]);
      expect(unclear).toMatchObject({ state: 'NOT_COMPARABLE', measure: 'UNCLEAR', outcomeOnOriginal: null });
      // management said "total income" but the year-end record carries no other income
      const noFigure = build([nineMonths(), target({ ytdAnchorCr: null, sourceQuote: 'total income of INR 1,350 crores for this year.' })],
        [yearEnd({ otherIncomeCr: null, totalIncomeCr: null })]);
      expect(noFigure).toMatchObject({ state: 'NOT_COMPARABLE', measure: 'TOTAL_INCOME', outcomeOnOriginal: null });
    });

    it('a point target delivered within 2% is in line (met); a range is judged on its lower end', () => {
      const point = build([nineMonths(), target({ ytdAnchorCr: null, targetLow: 1320, targetHigh: 1320 })]);
      expect(point.outcomeOnOriginal).toMatchObject({ status: 'MET' });
      expect(point.outcomeOnOriginal.line).toMatch(/98\.9% of the target, in line with a point target/);
      const range = build([nineMonths(), target({ ytdAnchorCr: null, targetLow: 1320, targetHigh: 1400, comparison: 'RANGE' })]);
      expect(range.outcomeOnOriginal).toMatchObject({ status: 'PARTIAL' });
    });
  });

  it('does not use a standalone guide to start or revise a consolidated revenue trajectory', () => {
    const standalone = claim({ accountingScope: 'STANDALONE', sourceQuote: 'we expect standalone revenue growth of 25% to 30%',
      targetLow: 25, targetHigh: 30 });
    const docs = [callDoc('2026-05-10T10:00:00Z', [standalone]), originalGuide, callDoc('2026-11-20T10:00:00Z', [standalone])];
    const result = buildShareTrajectory({ ticker: 'AAA', documents: docs, asOf, integratedResults: [annual(2026, 2600), annual(2027, 3100)] });
    expect(result.tracks[0]).toMatchObject({ versions: [{ lo: 15, hi: 20, change: 'INITIAL' }], outcomeOnOriginal: { status: 'MET' } });
  });

  it('does not grade a claim from a partially read call as an original promise', () => {
    const partial = callDoc('2026-05-20T10:00:00Z', [claim()], { status: 'INCOMPLETE' });
    const trajectory = buildShareTrajectory({ ticker: 'AAA', documents: [partial, fyStatement], asOf: '2027-06-01T00:00:00Z' });
    expect(trajectory.tracks).toHaveLength(0);
    expect(trajectory.delivery).toMatchObject({ judged: 0, label: 'NO_NUMERIC_GUIDANCE_FOUND' });
    expect(trajectory.coverage.CALL.INCOMPLETE).toBe(1);
  });

  it('does not pace a growth quote with an unspecified metric or a volume target labelled revenue by the model', () => {
    const candidates = [claim({ sourceQuote: "we'll grow around 15%" }),
      claim({ sourceQuote: 'our volume growth target is 15%; revenue depends on pricing' })];
    const complete = callDoc('2026-05-20T10:00:00Z', candidates);
    expect(buildShareTrajectory({ ticker: 'AAA', documents: [complete, fyStatement], asOf: '2027-06-01T00:00:00Z' }).tracks).toEqual([]);
  });

  it('keeps a conditional revenue scenario out of the delivery score even if extraction labels it firm', () => {
    const estimate = claim({ metricKey: 'revenue', unit: 'INR crore', targetLow: 3300, targetHigh: 3300,
      sourceQuote: 'you can take the 15% volume growth and it works out to revenue around INR 3,300 crore' });
    const complete = callDoc('2026-05-20T10:00:00Z', [estimate]);
    expect(buildShareTrajectory({ ticker: 'AAA', documents: [complete, fyStatement], asOf: '2027-06-01T00:00:00Z' }).tracks).toEqual([]);
  });

  it('chains original → raised → maintained, and judges the ORIGINAL guide on the full-year statement', () => {
    const docs = [
      callDoc('2026-05-20T10:00:00Z', [claim({ targetPeriod: 'this year' })]),                 // relative wording in a May-26 call = FY27
      callDoc('2026-11-10T10:00:00Z', [claim({ targetLow: 18, targetHigh: 20, sourceQuote: 'we raise revenue growth to 18% to 20%' })]),
      callDoc('2026-11-10T11:00:00Z', [claim({ targetLow: 18, targetHigh: null, sourceQuote: 'revenue growth of at least 18%' })], { doc_kind: 'DECK' }),
      callDoc('2027-02-10T10:00:00Z', [claim({ targetLow: 18, targetHigh: 20, sourceQuote: 'revenue growth will stay at 18% to 20%' })]),
      fyStatement
    ];
    const t = buildShareTrajectory({ ticker: 'AAA', documents: docs, asOf: '2027-06-01T00:00:00Z' });
    expect(t.tracks).toHaveLength(1);
    const track = t.tracks[0];
    expect(track.versions.map(v => `${v.lo}-${v.hi}:${v.change}`)).toEqual(['15-20:INITIAL', '18-20:RAISED', '18-20:MAINTAINED']);
    expect(track.versions[0].flags).toContain('PERIOD_FROM_RELATIVE_WORDING');
    expect(track.outcomeOnOriginal.status).toBe('MET');     // +19.2% vs original floor 15%
    expect(track.outcomeOnFinal.status).toBe('MET');        // +19.2% vs raised floor 18%
    expect(t.delivery).toMatchObject({ judged: 1, met: 1, raises: 1, label: 'ONE_GUIDE_JUDGED_MET' });
  });

  it('paces a historical result against the guide available at its filing and excludes future sources from replays', () => {
    const half = { ...fyStatement, filing_date: '2026-11-07T10:00:00Z', source_url: 'https://example.test/half.pdf',
      statement: { quarterEnded: '2026-09-30', ytdMonths: 6, ytdRevenue: 1180, ytdRevenuePrior: 1000, fyPriorRevenue: 2600,
        statementScope: 'CONSOLIDATED' } };
    const documents = [callDoc('2026-05-20T10:00:00Z', [claim()]), half,
      callDoc('2026-11-07T12:00:00Z', [claim({ targetLow: 25, targetHigh: 30, sourceQuote: 'We raise our revenue growth target to 25% to 30% this year.' })]), fyStatement];
    const early = buildShareTrajectory({ ticker: 'AAA', documents, asOf: '2026-11-07T11:00:00Z' });
    expect(early.tracks[0]).toMatchObject({ outcomeOnOriginal: null, versions: [{ lo: 15, hi: 20 }] });
    const later = buildShareTrajectory({ ticker: 'AAA', documents, asOf: '2027-06-01T00:00:00Z' });
    expect(later.tracks[0].pacing[0]).toMatchObject({ guideDate: '2026-05-20', guideText: '15–20%', asOf: '2026-09-30' });
  });

  it('a guide that was cut and then missed is MISSED on the original: the cut does not rescue it', () => {
    const docs = [callDoc('2026-05-20T10:00:00Z', [claim({ targetLow: 25, targetHigh: 30 })]),
      callDoc('2026-11-10T10:00:00Z', [claim({ targetLow: 18, targetHigh: 20 })]), fyStatement];
    const track = buildShareTrajectory({ ticker: 'AAA', documents: docs, asOf: '2027-06-01T00:00:00Z' }).tracks[0];
    expect(track.versions[1].change).toBe('CUT');
    expect(track.outcomeOnOriginal.status).toBe('MISSED');
    expect(track.outcomeOnFinal.status).toBe('MET');
  });

  it('a full-year figure confirmed by the next year\'s filing is CORROBORATED; one contradicted by it is not judged', () => {
    const docs = [callDoc('2026-05-20T10:00:00Z', [claim()]), fyStatement];
    const nextHalf = (prior) => ({ ticker: 'AAA', doc_kind: 'RESULTS', status: 'COMPLETE', filing_date: '2027-11-10T10:00:00Z', source_url: 'https://example.test/h1fy28.pdf',
      statement: { quarterEnded: '2027-09-30', ytdMonths: 6, ytdRevenue: 1700, ytdRevenuePrior: 1500, fyPriorRevenue: prior, statementScope: 'CONSOLIDATED', revenue: 900 } });
    const ok = buildShareTrajectory({ ticker: 'AAA', documents: [...docs, nextHalf(3100)], asOf: '2027-12-01T00:00:00Z' });
    expect(ok.tracks[0]).toMatchObject({ state: 'JUDGED', evidence: { status: 'CORROBORATED' } });
    expect(ok.delivery.corroborated).toBe(1);
    // within the 2% tolerance (a small regrouping) still corroborates
    expect(buildShareTrajectory({ ticker: 'AAA', documents: [...docs, nextHalf(3140)], asOf: '2027-12-01T00:00:00Z' }).tracks[0].evidence.status).toBe('CORROBORATED');
    const bad = buildShareTrajectory({ ticker: 'AAA', documents: [...docs, nextHalf(2410)], asOf: '2027-12-01T00:00:00Z' });
    expect(bad.tracks[0]).toMatchObject({ state: 'STATEMENT_CONFLICT', outcomeOnOriginal: null, evidence: { status: 'CONFLICT' } });
    expect(bad.delivery).toMatchObject({ judged: 0, conflicts: 1 });
    expect(trajectoryMarkdown([{ ...bad, job: null }]).join('\n')).toContain('statement conflict, not judged');
  });

  it('a standalone statement never corroborates a consolidated year, and an unconfirmed year is labelled SINGLE_STATEMENT', () => {
    const docs = [callDoc('2026-05-20T10:00:00Z', [claim()]), fyStatement];
    const standalone = { ticker: 'AAA', doc_kind: 'RESULTS', status: 'COMPLETE', filing_date: '2027-11-10T10:00:00Z', source_url: 'https://example.test/sa.pdf',
      statement: { quarterEnded: '2027-09-30', ytdMonths: 6, ytdRevenue: 10, ytdRevenuePrior: 9, fyPriorRevenue: 50, statementScope: 'STANDALONE', revenue: 5 } };
    const t = buildShareTrajectory({ ticker: 'AAA', documents: [...docs, standalone], asOf: '2027-12-01T00:00:00Z' });
    expect(t.tracks[0]).toMatchObject({ state: 'JUDGED', evidence: { status: 'SINGLE_STATEMENT' } });
  });

  it('a "guide" stated after its target year ended is history, not a promise (live: Aug-25 call "we had given guidance ... at the beginning of the year")', () => {
    const docs = [callDoc('2027-08-14T10:00:00Z', [claim({ targetPeriod: 'FY27' })]), fyStatement];
    expect(buildShareTrajectory({ ticker: 'AAA', documents: docs, asOf: '2027-12-01T00:00:00Z' }).tracks).toEqual([]);
  });

  it('a rupee figure far below the company\'s revenue is not a company revenue guide (live: one order\'s ₹335 Cr contribution)', () => {
    const order = claim({ metricKey: 'revenue', unit: 'INR crore', targetLow: 335, targetHigh: 335, sourceQuote: 'only INR335-odd crore will come in the P&L this year' });
    const company = claim({ metricKey: 'revenue', unit: 'INR crore', targetLow: 3000, targetHigh: 3200, sourceQuote: 'revenue of INR 3,000 to 3,200 crore this year' });
    const t = buildShareTrajectory({ ticker: 'AAA', documents: [callDoc('2026-05-20T10:00:00Z', [order, company]), fyStatement], asOf: '2027-06-01T00:00:00Z' });
    expect(t.tracks.map(x => `${x.kind}:${x.original.text}`)).toEqual(['REVENUE_ABS:₹3000–3200 Cr']);
  });

  it('one promise in two forms (₹ target and % growth for the same year) is counted once', () => {
    const docs = [callDoc('2026-05-20T10:00:00Z', [claim({ targetLow: 25, targetHigh: 30 }),
      claim({ metricKey: 'revenue', unit: 'INR crore', targetLow: 3300, targetHigh: 3400, sourceQuote: 'revenue of INR 3,300 to 3,400 crore' })]), fyStatement];
    const t = buildShareTrajectory({ ticker: 'AAA', documents: docs, asOf: '2027-06-01T00:00:00Z' });
    expect(t.tracks.filter(x => x.outcomeOnOriginal)).toHaveLength(2);
    expect(t.delivery).toMatchObject({ judged: 1, missed: 1 });
  });

  it('a consolidated filer is never judged on a standalone full-year statement', () => {
    const standaloneFy = { ...fyStatement, filing_date: '2027-05-21T10:00:00Z', statement: { ...fyStatement.statement, statementScope: 'STANDALONE' } };
    const consolidatedHalf = { ticker: 'AAA', doc_kind: 'RESULTS', status: 'COMPLETE', filing_date: '2026-11-10T10:00:00Z', source_url: 'https://example.test/h1.pdf',
      statement: { quarterEnded: '2026-09-30', ytdMonths: 6, ytdRevenue: 1500, ytdRevenuePrior: 1300, fyPriorRevenue: 2600, statementScope: 'CONSOLIDATED', revenue: 800 } };
    const t = buildShareTrajectory({ ticker: 'AAA', documents: [callDoc('2026-05-20T10:00:00Z', [claim()]), standaloneFy, consolidatedHalf], asOf: '2027-06-01T00:00:00Z' });
    expect(t.tracks[0]).toMatchObject({ state: 'ONLY_STANDALONE_STATEMENT_READ', outcomeOnOriginal: null });
  });

  it('a guide first seen after July of its year is shown but never counted as the original promise', () => {
    const docs = [callDoc('2026-11-10T10:00:00Z', [claim({ targetLow: 15, targetHigh: 20 })]), fyStatement];
    const t = buildShareTrajectory({ ticker: 'AAA', documents: docs, asOf: '2027-06-01T00:00:00Z' });
    expect(t.tracks[0]).toMatchObject({ originalTiming: 'FIRST_SEEN_MID_YEAR', state: 'JUDGED', outcomeOnOriginal: { status: 'MET' } });
    expect(t.delivery).toMatchObject({ judged: 0, lateJudged: 1, label: 'ONLY_MID_YEAR_GUIDES_JUDGED' });
    expect(trajectoryMarkdown([{ ...t, job: null }]).join('\n')).toContain('original not captured; not counted');
    // the previous year's last calls count as the start of the year (a FY27 guide given in Feb 2026)
    const early = buildShareTrajectory({ ticker: 'AAA', documents: [callDoc('2026-02-10T10:00:00Z', [claim()]), fyStatement], asOf: '2027-06-01T00:00:00Z' });
    expect(early.tracks[0].originalTiming).toBe('START_OF_YEAR');
    expect(early.delivery.judged).toBe(1);
  });

  it('labels delivery only from two or more judged original guides', () => {
    // distinct promises: different years of the same metric
    const t = (status, fy) => ({ kind: 'REVENUE_GROWTH', fy, original: { date: `20${fy.slice(2) - 1}-05-20` }, outcomeOnOriginal: { status }, cut: 0, raised: 0, state: 'JUDGED', pacing: [] });
    expect(deliveryRecord([t('MET', 'FY24'), t('MET', 'FY25'), t('PARTIAL', 'FY26')]).label).toBe('DELIVERS_ON_GUIDANCE');
    expect(deliveryRecord([t('MISSED', 'FY24'), t('MISSED', 'FY25'), t('MET', 'FY26')]).label).toBe('PROMISES_MORE_THAN_DELIVERS');
    expect(deliveryRecord([t('MET', 'FY25'), t('MISSED', 'FY26')]).label).toBe('MIXED_DELIVERY');
    expect(deliveryRecord([]).label).toBe('NO_NUMERIC_GUIDANCE_FOUND');
  });

  it('an ended year whose full-year statement was not read is said so, never judged', () => {
    const docs = [callDoc('2026-05-20T10:00:00Z', [claim()])];
    const track = buildShareTrajectory({ ticker: 'AAA', documents: docs, asOf: '2027-06-01T00:00:00Z' }).tracks[0];
    expect(track.state).toBe('FULL_YEAR_STATEMENT_NOT_READ');
    expect(track.outcomeOnOriginal).toBeNull();
  });

  it('a revised statement of the same period replaces the first; consolidated beats standalone', () => {
    const a = { ...fyStatement, filing_date: '2027-05-20T10:00:00Z', statement: { ...fyStatement.statement, statementScope: 'STANDALONE', fyRevenue: 1 } };
    const b = { ...fyStatement, filing_date: '2027-05-19T10:00:00Z' };
    expect(statementsByPeriod([a, b])[0].fin.fyRevenue).toBe(3100);
  });

  it('a statement whose header dates were unreadable takes the quarter that ended before its filing', () => {
    const noDate = { ...fyStatement, filing_date: '2026-11-10T10:00:00Z', statement: { ytdMonths: 6, ytdRevenue: 100, revenue: 50, statementScope: 'STANDALONE' } };
    const s = statementsByPeriod([noDate]);
    expect(s[0].fin).toMatchObject({ quarterEnded: '2026-09-30', quarterEndedInferred: true });
  });

  it('renders a per-share chain with the source link', () => {
    const docs = [callDoc('2026-05-20T10:00:00Z', [claim()]), fyStatement];
    const md = trajectoryMarkdown([{ ...buildShareTrajectory({ ticker: 'AAA', documents: docs, asOf: '2027-06-01T00:00:00Z' }), job: null }]).join('\n');
    expect(md).toContain('FY27 Revenue growth');
    expect(md).toContain('original guide **MET**');
    expect(md).toContain('https://example.test/2026-05-20T10:00:00Z.pdf');
  });
});

describe('closing coverage gaps (2026-12-05 audit)', () => {
  const annual = () => doc({ doc_kind: 'RESULTS', title: 'Outcome of Board Meeting', filing_date: '2027-05-20T10:00:00.000Z',
    attachment_url: 'https://example.test/annual.pdf' });
  const withoutYears = () => fixture('q4-five-column-synthetic.txt').replace(/\b20(?:25|26|27)\b/g, '');

  it('never completes a text-layer statement whose reporting period is unproven: OCR proves it, or the read stays incomplete', async () => {
    // live: HBL Dec 2024 consolidated statement, scanned text layer "31Dec2d | 30Sep24" read figures but no period
    const proven = await readHistoryDocument(annual(), { extract: async () => withoutYears(),
      extractDetailed: async () => ({ text: fixture('q4-five-column-synthetic.txt'), reason: null }) });
    expect(proven).toMatchObject({ status: 'COMPLETE', ocrUsed: true, statement: { quarterEnded: '2027-03-31', figuresFromOcr: true } });
    const unproven = await readHistoryDocument(annual(), { extract: async () => withoutYears(),
      extractDetailed: async () => ({ text: withoutYears(), reason: null }) });
    expect(unproven.status).toBe('INCOMPLETE');
    expect(unproven.skipReason).toMatch(/REPORTING_PERIOD_UNPROVEN/);
    expect(unproven.statement).toBeUndefined();
    const quarterly = doc({ doc_kind: 'RESULTS', title: 'Outcome of Board Meeting', filing_date: '2027-02-10T10:00:00.000Z' });
    const ocr = vi.fn();
    expect(await readHistoryDocument(quarterly, { extract: async () => withoutYears(), extractDetailed: ocr, ocrQuarters: false }))
      .toMatchObject({ ocrWanted: true });
    expect(ocr).not.toHaveBeenCalled();
  });

  const recordingCover = 'Sub: Audio Recording of Earnings Call for the quarter ended 30th June, 2025. Pursuant to Regulation 30, the audio ' +
    'recording of the earnings call held today is available at https://issuer.example/files/Q1FY26%20-%20Audio.mp3';
  const spoken = 'Good afternoon everyone and welcome to the earnings call. For this year we expect revenue growth of 15% to 20% for the company. ' + 'y'.repeat(2600);
  const recording = (extra = {}) => doc({ title: 'Analysts/Institutional Investor Meet/Con. Call Updates', filing_date: '2025-08-06T10:00:00.000Z',
    attachment_url: 'https://exchange.example/Earningcallrecording.pdf', ...extra });

  it('transcribes a recording-only call when asked, and reads the transcript like a written one', async () => {
    const transcribeAudio = vi.fn(async () => spoken);
    const callLlm = vi.fn(async () => JSON.stringify({ claims: [claim()] }));
    const read = await readHistoryDocument(recording(), { extract: async () => recordingCover, transcribeAudio, callLlm });
    expect(transcribeAudio).toHaveBeenCalledWith('https://issuer.example/files/Q1FY26%20-%20Audio.mp3');
    expect(read).toMatchObject({ sourceUrl: 'https://issuer.example/files/Q1FY26%20-%20Audio.mp3', fromAudio: true, usedLlm: true, acceptedCount: 1 });
    // without a transcriber the notice is skipped as before; asked to defer, it stays due and is not stored
    expect(await readHistoryDocument(recording(), { extract: async () => recordingCover, callLlm: vi.fn() }))
      .toMatchObject({ status: 'SKIPPED', skipReason: 'AUDIO_RECORDING_NOTICE' });
    expect(await readHistoryDocument(recording(), { extract: async () => recordingCover, audioDeferred: true, callLlm: vi.fn() }))
      .toMatchObject({ audioWanted: true });
    // a failed or empty transcription is retried later, never a final skip
    expect(await readHistoryDocument(recording(), { extract: async () => recordingCover, transcribeAudio: async () => 'too short', callLlm: vi.fn() }))
      .toMatchObject({ status: 'INCOMPLETE' });
    expect(await readHistoryDocument(recording(), { extract: async () => recordingCover, transcribeAudio: async () => { throw new Error('429'); }, callLlm: vi.fn() }))
      .toMatchObject({ status: 'INCOMPLETE' });
  });

  it('an invitation with a registration link is never sent for transcription', async () => {
    const invite = 'Sub: Intimation of Earnings Conference Call. The company will hold an earnings call on 29 May 2026 at 16:00 IST to discuss Q4 results. ' +
      'Register at https://services.choruscall.in/DiamondPassRegistration/register?confirmationNumber=1 The audio recording will be available on the website.';
    const transcribeAudio = vi.fn();
    const read = await readHistoryDocument(recording({ filing_date: '2026-05-25T10:00:00.000Z' }), { extract: async () => invite, transcribeAudio, callLlm: vi.fn() });
    expect(transcribeAudio).not.toHaveBeenCalled();
    // the existing reader already labels an invitation that promises a recording as a recording notice; either way it is skipped
    expect(read.status).toBe('SKIPPED');
    expect(read.sourceUrl).toBe('https://exchange.example/Earningcallrecording.pdf');
  });

  const runWith = async ({ rows, done, extract, transcribeAudio, maxAudioDocs = 2, now = Date.parse('2025-09-30T00:00:00Z') }) => {
    const writes = [];
    const database = { query: async (sql, params) => {
      if (/FROM corporate_announcements/.test(sql)) return { rows };
      if (/FROM guidance_history_documents WHERE ticker/.test(sql)) return { rows: done };
      if (/INSERT INTO guidance_history_documents/.test(sql)) writes.push(params);
      return { rows: [] };
    } };
    const time = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      const summary = await runGuidanceHistoryBackfill({ database, tickers: ['AAA'], apply: true, extract, transcribeAudio, maxAudioDocs,
        callLlm: async () => JSON.stringify({ claims: [] }), log: () => {} });
      return { summary, writes };
    } finally { time.mockRestore(); }
  };
  const skippedRow = (row, extra = {}) => ({ announcement_id: row.id, doc_kind: 'CALL', ticker: 'AAA', status: 'SKIPPED', skip_reason: 'NOT_A_TRANSCRIPT',
    extractor_version: 'old-version', attempts: 1, text_sha256: 'b'.repeat(64), source_url: row.attachment_url, ...extra });

  it('re-reads an older-version skipped cover once and transcribes a recording only for a quarter without a written transcript', async () => {
    const audio = recording();
    const transcribeAudio = vi.fn(async () => spoken);
    const { summary, writes } = await runWith({ rows: [audio], done: [skippedRow(audio)], extract: async () => recordingCover, transcribeAudio });
    expect(transcribeAudio).toHaveBeenCalledTimes(1);
    expect(summary).toMatchObject({ audioDocs: 1 });
    expect(writes[0][6]).toBe('https://issuer.example/files/Q1FY26%20-%20Audio.mp3');
    // the same row read by this version is final
    const again = await runWith({ rows: [audio], done: [skippedRow(audio, { extractor_version: EXTRACTOR_VERSION })], extract: async () => recordingCover, transcribeAudio });
    expect(again.summary.due).toBe(0);

    const written = doc({ id: 'b1111111-1111-4111-8111-111111111111', title: 'Earnings Call Transcript', filing_date: '2025-08-12T10:00:00.000Z',
      attachment_url: 'https://exchange.example/transcript.pdf' });
    const covered = await runWith({ rows: [audio, written], extract: async () => recordingCover,
      done: [skippedRow(audio), { announcement_id: written.id, doc_kind: 'CALL', ticker: 'AAA', status: 'COMPLETE', extractor_version: EXTRACTOR_VERSION,
        attempts: 1, text_sha256: 'c'.repeat(64), source_url: written.attachment_url }], transcribeAudio: vi.fn() });
    expect(covered.writes[0][9]).toBe('SKIPPED');
    expect(covered.writes[0][10]).toBe('AUDIO_RECORDING_NOTICE');
  });

  it('waits for a written transcript before transcribing a fresh recording, and bounds recordings per run', async () => {
    const audio = recording();
    const transcribeAudio = vi.fn(async () => spoken);
    const fresh = await runWith({ rows: [audio], done: [], extract: async () => recordingCover, transcribeAudio, now: Date.parse('2025-08-08T00:00:00Z') });
    expect(transcribeAudio).not.toHaveBeenCalled();
    expect(fresh.writes).toHaveLength(0);
    expect(fresh.summary).toMatchObject({ waitingForAudio: 1 });
    const second = recording({ id: 'c1111111-1111-4111-8111-111111111111', filing_date: '2025-11-06T10:00:00.000Z', attachment_url: 'https://exchange.example/rec2.pdf' });
    const bounded = await runWith({ rows: [audio, second], done: [], extract: async () => recordingCover, transcribeAudio, maxAudioDocs: 1,
      now: Date.parse('2026-01-30T00:00:00Z') });
    expect(transcribeAudio).toHaveBeenCalledTimes(1);
    expect(bounded.summary).toMatchObject({ audioDocs: 1, waitingForAudio: 1 });
  });

  it('a results read that ran out of attempts only because OCR was rate-limited or busy stays due; a source failure does not', async () => {
    // live: SHAKTIPUMP May 2025 full-year statement, five attempts spent on OCR_RATE_LIMITED by an older reader
    const results = doc({ title: 'Financial Results for the quarter and year ended 31 March 2025', filing_date: '2025-05-09T10:00:00.000Z',
      attachment_url: 'https://exchange.example/outcome.pdf' });
    const exhausted = lastError => ({ announcement_id: results.id, doc_kind: 'RESULTS', ticker: 'AAA', status: 'INCOMPLETE', skip_reason: null,
      extractor_version: 'old-version', attempts: 5, text_sha256: null, source_url: results.attachment_url, last_error: lastError });
    const extract = async () => { throw new Error('offline'); };
    for (const pause of ['full-year statement OCR deferred: OCR_RATE_LIMITED', 'results statement OCR deferred: OCR_BUSY', 'OCR_PARTIAL']) {
      expect((await runWith({ rows: [results], done: [exhausted(pause)], extract })).summary.due).toBe(1);
    }
    expect((await runWith({ rows: [results], done: [exhausted('results statement OCR deferred: OCR_UNAVAILABLE')], extract })).summary.due).toBe(0);
    expect((await runWith({ rows: [results], done: [exhausted('fetch failed: 404')], extract })).summary.due).toBe(0);
  });

  it('recovers metric context from the surrounding call passage at read time and via zero-AI backfill', async () => {
    const padded = transcript.replace(
      'For this year we expect revenue growth of 15% to 20% for the company.',
      'What is your consolidated revenue outlook for FY27?\nCFO: At a consolidated level, I would say that the growth would be anywhere around 20% to 25%.'
    );
    const hiddenQuote = claim({
      sourceQuote: 'At a consolidated level, I would say that the growth would be anywhere around 20% to 25%.',
      metricKey: 'revenue_growth',
      targetLow: 20,
      targetHigh: 25,
      targetPeriod: 'FY27',
    });
    const fresh = await readHistoryDocument(doc(), { extract: async () => padded, callLlm: async () => JSON.stringify({ claims: [hiddenQuote] }) });
    expect(fresh.claims[0]).toMatchObject({ metricConfirmedInContext: true });

    const updates = [];
    const database = { query: vi.fn(async (sql, params) => {
      if (/^SELECT/.test(sql.trim())) return { rows: [{ id: 'g1', ticker: 'AAA', source_url: 'https://example.test/call.pdf', claims: [hiddenQuote] }] };
      if (/UPDATE guidance_history_documents SET claims/.test(sql)) { updates.push({ id: params[0], claims: JSON.parse(params[1]) }); return { rowCount: 1 }; }
      return { rows: [] };
    }) };
    const callLlm = vi.fn();
    const summary = await annotateStoredMeasures({ database, apply: true, extract: async () => padded, log: () => {} });
    expect(callLlm).not.toHaveBeenCalled();
    expect(summary).toMatchObject({ candidates: 1, annotated: 1, confirmedMetrics: 1 });
    expect(updates[0].claims[0]).toMatchObject({ metricConfirmedInContext: true });
  });

  it('uses OCR to recover missing full-year columns on a March-quarter statement that only parsed Q4 natively, and reopens complete -03-31 rows missing fyRevenue', async () => {
    const q4OnlyConsolidated = [
      'Statement of Audited Consolidated Financial Results for the Quarter Ended March 31, 2026',
      '(Rs. in Crores)',
      'Particulars',
      'March 31,\n2026\nDecember 31,\n2025\nMarch 31,\n2025',
      'Audited Unaudited Audited',
      'I Revenue from operations 900.00 800.00 700.00',
      'II Other income 10.00 9.00 8.00',
      'III Total Income (I+II) 910.00 809.00 708.00',
      'IV Expenses',
      'Finance costs 20.00 18.00 15.00',
      'Depreciation and amortisation expense 10.00 9.00 8.00',
      'Total Expenses (IV) 800.00 700.00 620.00',
      'V Profit before tax (III-IV) 110.00 109.00 88.00',
      'VI Tax Expense 28.00 27.00 22.00',
      'VII Profit for the period/year (V-VI) 82.00 82.00 66.00',
    ].join('\n');
    const filing = doc({ id: 'd1111111-1111-4111-8111-111111111111', doc_kind: 'RESULTS', title: 'Outcome of Board Meeting', filing_date: '2026-05-29T10:00:00.000Z' });
    const fullYearOcr = fixture('q4-five-column-synthetic.txt').replace(/202[67]/g, year => String(Number(year) - 1));
    const extractDetailed = vi.fn(async (_url, opts) => {
      expect(opts.acceptOcr(q4OnlyConsolidated)).toBe(false);
      return { text: fullYearOcr, reason: null };
    });
    const ocrWait = await readHistoryDocument(filing, { extract: async () => q4OnlyConsolidated, ocrFullYear: false });
    expect(ocrWait).toMatchObject({ ocrWanted: true, skipReason: 'FULL_YEAR_COLUMN_MISSING' });

    const recovered = await readHistoryDocument(filing, { extract: async () => q4OnlyConsolidated, extractDetailed });
    expect(recovered).toMatchObject({ status: 'COMPLETE', ocrUsed: true, statement: { figuresFromOcr: true, fyRevenue: 3100 } });

    // If clean OCR also lacks a full-year column, keep native Q4 figures cleanly and mark fyOcrChecked so the row does not re-queue forever
    const stillQ4Only = await readHistoryDocument(filing, { extract: async () => q4OnlyConsolidated,
      extractDetailed: vi.fn(async () => ({ text: q4OnlyConsolidated, reason: null })) });
    expect(stillQ4Only).toMatchObject({ status: 'COMPLETE', ocrUsed: true, statement: { revenue: 900, fyOcrChecked: true } });

    const doneMissingFy = { announcement_id: filing.id, doc_kind: 'RESULTS', ticker: 'AAA', status: 'COMPLETE',
      extractor_version: EXTRACTOR_VERSION, attempts: 1, text_sha256: 'e'.repeat(64), source_url: filing.attachment_url,
      statement_period: '2026-03-31', statement_missing_fy: true, statement_fy_ocr_checked: false };
    const dryDb = doneRows => ({ query: async sql => {
      if (/FROM corporate_announcements/.test(sql)) return { rows: [filing] };
      if (/FROM guidance_history_documents WHERE ticker/.test(sql)) return { rows: doneRows };
      return { rows: [] };
    } });
    const dryDue = await runGuidanceHistoryBackfill({ database: dryDb([doneMissingFy]), tickers: ['AAA'], apply: false, callLlm: vi.fn(), log: () => {} });
    expect(dryDue.due).toBe(1);
    const checkedNoFy = { ...doneMissingFy, statement_fy_ocr_checked: true };
    const dryDone = await runGuidanceHistoryBackfill({ database: dryDb([checkedNoFy]), tickers: ['AAA'], apply: false, callLlm: vi.fn(), log: () => {} });
    expect(dryDone.due).toBe(0);
  });

  it('feeds FIRM company-wide financial claims from management_guidance_claims into the trajectory, prioritising REVIEWED over extracted candidates', () => {
    const ledgerClaims = [
      {
        ticker: 'AAA', review_status: 'REVIEWED', metric_key: 'REVENUE_GROWTH', accounting_scope: 'CONSOLIDATED', business_scope: 'COMPANY',
        target_period: 'FY27', unit: 'PCT', target_low: 18, target_high: 22, modality: 'FIRM',
        source_quote: 'We guide for 18% to 22% consolidated revenue growth in FY27.',
        source_filing_date: '2026-05-20T10:00:00.000Z', source_url: 'https://example.test/reviewed.pdf',
      },
      // Non-firm / ROCE / volume reviewed claims must remain excluded from financial trajectory tracks
      {
        ticker: 'AAA', review_status: 'REVIEWED', metric_key: 'REVENUE_GROWTH', accounting_scope: 'CONSOLIDATED', business_scope: 'COMPANY',
        target_period: 'FY27', unit: 'PCT', target_low: 11, target_high: 12, modality: 'CONDITIONAL',
        source_quote: 'You can speculate 11% to 12% revenue growth.',
        source_filing_date: '2026-06-01T10:00:00.000Z', source_url: 'https://example.test/cond.pdf',
      },
      {
        ticker: 'BBB', review_status: 'CANDIDATE', metric_key: 'REVENUE_ABS', accounting_scope: 'CONSOLIDATED', business_scope: 'COMPANY',
        target_period: 'FY26', unit: 'INR_CR', target_low: 700, target_high: 800, modality: 'FIRM',
        source_quote: 'We had given guidance of between INR700 crores and INR800 crores for FY26 revenue.',
        source_filing_date: '2025-05-20T10:00:00.000Z', source_url: 'https://example.test/bbb-call.pdf',
      }
    ];
    const [aaa, bbb] = buildPortfolioTrajectory({
      stocks: [{ id: 'stock-a', ticker: 'AAA' }, { id: 'stock-b', ticker: 'BBB' }],
      documents: [
        callDoc('2026-05-20T10:00:00.000Z', [claim({ targetLow: 15, targetHigh: 20 })]),
        { ticker: 'AAA', doc_kind: 'RESULTS', status: 'COMPLETE', filing_date: '2027-05-20T10:00:00.000Z', source_url: 'https://example.test/fy27.pdf',
          statement: { quarterEnded: '2027-03-31', fyEnded: '2027-03-31', fyRevenue: 3100, fyRevenuePrior: 2600, fyRevenueYoYGrowthPct: 19.23, statementScope: 'CONSOLIDATED', revenue: 900 } },
      ],
      claims: ledgerClaims,
      asOf: '2027-06-01T00:00:00.000Z'
    });
    // BBB had no calls/decks documents, yet CANDIDATE ledger claim produces FY26 track; AAA's REVIEWED claim overrides same-day 15-20% extraction
    expect(aaa.tracks[0]).toMatchObject({ fy: 'FY27', original: { text: '18–22%' }, outcomeOnOriginal: { status: 'MET' } });
    expect(bbb.tracks[0]).toMatchObject({ fy: 'FY26', kind: 'REVENUE_ABS', original: { text: '₹700–800 Cr' } });
  });

  it('fills missing full-year EBITDA from corroborated XBRL and missing prior-year EBITDA from last year consolidated statement', () => {
    const marginCall = callDoc('2024-05-20T10:00:00.000Z', [
      claim({ metricKey: 'EBITDA_MARGIN', unit: 'PCT', targetPeriod: 'FY25', targetLow: 24, targetHigh: 24,
        sourceQuote: 'We maintain EBITDA margin guidance of 24% for FY25.' }),
      claim({ metricKey: 'EBITDA_GROWTH', unit: 'PCT', targetPeriod: 'FY26', targetLow: 20, targetHigh: 20,
        sourceQuote: 'We guide for 20% EBITDA growth in FY26.' }),
    ]);
    const fy25PdfMissingEbitda = { ticker: 'AAA', doc_kind: 'RESULTS', status: 'COMPLETE', filing_date: '2025-04-24T10:00:00.000Z',
      source_url: 'https://example.test/fy25.pdf',
      statement: { quarterEnded: '2025-03-31', fyEnded: '2025-03-31', fyRevenue: 2226.96, fyRevenuePrior: 1937.42, statementScope: 'CONSOLIDATED', revenue: 797.57 } };
    const fy26PdfMissingPriorEbitda = { ticker: 'AAA', doc_kind: 'RESULTS', status: 'COMPLETE', filing_date: '2026-05-07T10:00:00.000Z',
      source_url: 'https://example.test/fy26.pdf',
      statement: { quarterEnded: '2026-03-31', fyEnded: '2026-03-31', fyRevenue: 4265.27, fyRevenuePrior: 2226.96, fyEbitda: 700, statementScope: 'CONSOLIDATED', revenue: 1172.76 } };
    const integratedResults = [{
      stock_id: 'stock-a', published_at: '2025-05-15T10:00:00Z', first_verified_at: '2025-05-16T10:00:00Z', content_sha256: 'x25',
      statement: { basis: 'consolidated', periodEnd: '2025-03-31', xbrlUrl: 'https://xbrl/2025.xml',
        ytd: { start: '2024-04-01', end: '2025-03-31', revenueCr: 2226.96, ebitdaCr: 542.59, groupPatCr: 415.1 } }
    }];
    const res = buildShareTrajectory({ ticker: 'AAA', documents: [marginCall, fy25PdfMissingEbitda, fy26PdfMissingPriorEbitda], integratedResults, asOf: '2026-06-01T00:00:00.000Z' });
    const fy25Margin = res.tracks.find(t => t.fy === 'FY25' && t.kind === 'EBITDA_MARGIN');
    const fy26Growth = res.tracks.find(t => t.fy === 'FY26' && t.kind === 'EBITDA_GROWTH');
    expect(fy25Margin).toMatchObject({ state: 'JUDGED', outcomeOnOriginal: { status: 'MET' } });
    expect(fy26Growth).toMatchObject({ state: 'JUDGED', outcomeOnOriginal: { status: 'MET' } });
  });

  it('chains conditional relative percentage and pp revisions onto existing same-year tracks without replacing the original guide or inventing orphan tracks', () => {
    const docs = [
      callDoc('2025-05-02T10:00:00Z', [
        claim({ metricKey: 'CONSOLIDATED_REVENUE', unit: 'INR crores', targetPeriod: "FY '26", targetLow: 2650, targetHigh: 2650,
          businessScope: 'CONSOLIDATED', accountingScope: 'CONSOLIDATED',
          sourceQuote: "As we look ahead to FY '26, we are providing a guidance of INR 2,650 crores in consolidated revenue" }),
      ]),
      callDoc('2025-10-18T10:00:00Z', [
        claim({ metricKey: 'CONSOLIDATED_REVENUE', unit: 'INR crores', targetPeriod: 'FY26', targetLow: 2650, targetHigh: 2650,
          businessScope: 'CONSOLIDATED', accountingScope: 'CONSOLIDATED',
          sourceQuote: 'We reiterate our consolidated revenue guidance of INR 2,650 crores for FY26.' }),
        claim({ metricKey: 'EBITDA_MARGIN', unit: 'PERCENT', targetPeriod: 'FY26', targetLow: 24, targetHigh: 24,
          businessScope: 'CONSOLIDATED', accountingScope: 'CONSOLIDATED',
          sourceQuote: 'We maintain our EBITDA margin guidance of 24% for FY26.' }),
      ]),
      callDoc('2026-01-17T10:00:00Z', [
        claim({ metricKey: 'REVENUE', unit: 'PERCENT', targetPeriod: 'FY2026', modality: 'CONDITIONAL', targetLow: null, targetHigh: 5,
          businessScope: 'CONSOLIDATED', accountingScope: 'CONSOLIDATED',
          sourceQuote: "On a consolidated basis, FY '26 revenue may be lower by up to approximately 5 percentage and adjusted EBITDA margins may be lower by up to approximately 2 percentage compared to our earlier guidance." }),
        claim({ metricKey: 'EBITDA_MARGIN', unit: 'PERCENT', targetPeriod: 'FY2026', modality: 'CONDITIONAL', targetLow: null, targetHigh: 2,
          businessScope: 'CONSOLIDATED', accountingScope: 'CONSOLIDATED',
          sourceQuote: "On a consolidated basis, FY '26 revenue may be lower by up to approximately 5 percentage and adjusted EBITDA margins may be lower by up to approximately 2 percentage compared to our earlier guidance." }),
        // Relative cut on a metric/year with NO prior guide must never invent an orphan track
        claim({ metricKey: 'EBITDA_MARGIN', unit: 'PERCENT', targetPeriod: 'FY28', modality: 'FIRM', targetLow: 1.5, targetHigh: 2.5,
          businessScope: 'CONSOLIDATED', accountingScope: 'CONSOLIDATED',
          sourceQuote: 'our margin comes down maybe by 1.5% to 2.5% compared to our earlier guidance.' }),
      ]),
    ];

    const res = buildShareTrajectory({ ticker: 'AAA', documents: docs, asOf: '2026-06-01T00:00:00Z' });
    expect(res.tracks).toHaveLength(2);
    const rev = res.tracks.find(t => t.kind === 'REVENUE_ABS' && t.fy === 'FY26');
    const margin = res.tracks.find(t => t.kind === 'EBITDA_MARGIN' && t.fy === 'FY26');
    expect(rev.original).toMatchObject({ date: '2025-05-02', text: '₹2650 Cr' });
    expect(rev.versions.at(-1)).toMatchObject({ date: '2026-01-17', change: 'CUT', lo: 2517.5, hi: 2650, derived: true, modality: 'CONDITIONAL' });
    expect(rev.cut).toBe(1);
    expect(margin.original).toMatchObject({ date: '2025-10-18', text: '24%' });
    expect(margin.versions.at(-1)).toMatchObject({ date: '2026-01-17', change: 'CUT', lo: 22, hi: 24, derived: true, modality: 'CONDITIONAL' });

    const md = trajectoryMarkdown([res]).join('\n');
    expect(md).toContain('derived conditional cut');
  });
});
