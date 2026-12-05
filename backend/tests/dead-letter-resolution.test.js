/**
 * Dead letters (deep_dive_status = 'needs_review') whose content reached the user through another filing of the same stock are
 * closed by the pipeline, with the covering filing recorded on the row. Cases mirror the six rows left open on 2026-12-05:
 * a corrupt re-filed results letter (ELECON), a scanned NSE deck whose BSE copy was alerted (SBCL), call recordings and a call
 * notice whose transcript was alerted or listed on the board (INOX, QPOWER, POLICYBZR), and an unreadable monitoring-agency report
 * with nothing covering it (SHAKTIPUMP), which must stay open.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('../db/pool.js', () => ({ pool: { query: vi.fn(async () => ({ rows: [] })) } }));
const { deadLetterKind, findCoveringFiling, resolveCoveredDeadLetters } = await import('../services/dead-letter-resolution.service.js');

const at = (iso, days = 0) => new Date(Date.parse(iso) + days * 86400000);
const dead = (extra = {}) => ({ id: 'd1', ticker: 'AAA', title: 'Investor Presentation', attachment_url: 'https://nsearchives.nseindia.com/corporate/AAA_deck.pdf',
  filing_category: 'QUARTERLY_EARNINGS', summary: '', raw_text: 'TITLE: Investor Presentation\n\nSUMMARY:\nAAA has informed the Exchange about Investor Presentation',
  filing_date: at('2026-11-04T10:38:00Z'), pipeline_error: 'The PDF has no machine-readable text (scanned image) and OCR did not recover it', ...extra });
const sibling = (extra = {}) => ({ id: 's1', title: 'Announcement under Regulation 30 (LODR)-Investor Presentation', attachment_url: 'https://www.bseindia.com/x.pdf',
  filing_category: 'QUARTERLY_EARNINGS', summary: '', filing_date: at('2026-11-04T10:04:00Z'), alert_sent_at: '2026-11-04T10:07:00Z', digest_sent_at: null, board_sent_at: null, ...extra });

describe('what a dead letter holds', () => {
  it('takes the kind from the title, or from the letter subject when the exchange title is wrong', () => {
    expect(deadLetterKind(dead())).toBe('DECK');
    expect(deadLetterKind(dead({ title: 'Announcement under Regulation 30 (LODR)-Analyst / Investor Meet - Outcome', attachment_url: 'https://www.bseindia.com/a.pdf',
      raw_text: 'TITLE: x\n\nCONTENT:\nSubject: Audio recording of Earnings Conference Call on the results for the second quarter' }))).toBe('CALL');
    // ELECON 14 Oct 2026: a results outcome filed under the exchange subject "Record Date"
    expect(deadLetterKind(dead({ title: 'Record Date', attachment_url: 'https://nsearchives.nseindia.com/corporate/ELECON2_14102026133614_OutcomeBM14102026.pdf',
      raw_text: 'TITLE: Record Date\n\nCONTENT:\n14 th October, 2026 To, The Manager (Listing) Sub. : Outcome of Board Meeting held on Wednesday, 14 th October, 2026 Ref. : Regulation 30' })))
      .toBe('RESULTS');
    expect(deadLetterKind(dead({ title: 'Announcement under Regulation 30 (LODR)-Monitoring Agency Report', filing_category: 'CAPITAL_RAISE',
      raw_text: 'TITLE: x\n\nCONTENT:\n[NO TEXT EXTRACTED: The PDF filing is either a scanned image, routine template, or unreadable.]' }))).toBeNull();
  });
});

describe('which delivered filing covers it', () => {
  it('a deck or results letter is covered by a delivered filing of the same kind within three days', () => {
    expect(findCoveringFiling(dead(), [sibling()])?.id).toBe('s1');
    expect(findCoveringFiling(dead(), [sibling({ filing_date: at('2026-11-04T10:04:00Z', -5) })])).toBeNull();
    // a different kind does not cover it, nor does a filing the user was never shown
    expect(findCoveringFiling(dead(), [sibling({ title: 'Outcome of Board Meeting', attachment_url: 'https://www.bseindia.com/o.pdf' })])).toBeNull();
    expect(findCoveringFiling(dead(), [sibling({ alert_sent_at: null })])).toBeNull();
    expect(findCoveringFiling(dead(), [sibling({ alert_sent_at: null, digest_sent_at: '2026-11-04T14:00:00Z' })])?.id).toBe('s1');
  });

  it('a call recording or call notice is covered only by a delivered transcript of the call, up to two weeks later', () => {
    const recording = dead({ title: 'Announcement under Regulation 30 (LODR)-Analyst / Investor Meet - Outcome', attachment_url: 'https://www.bseindia.com/rec.pdf',
      raw_text: 'TITLE: x\n\nCONTENT:\nSubject: Audio recording of Earnings Conference Call', pipeline_error: 'Audio ingestion failed: Failed to download audio stream: 404 Not Found' });
    const transcript = sibling({ id: 't1', title: 'Announcement under Regulation 30 (LODR)-Earnings Call Transcript', attachment_url: 'https://www.bseindia.com/t.pdf',
      filing_date: at('2026-11-04T10:38:00Z', 5), alert_sent_at: null, board_sent_at: '2026-11-08T12:30:00Z' });
    const notice = sibling({ id: 'n1', title: 'Analysts/Institutional Investor Meet/Con. Call Updates', attachment_url: 'https://nsearchives.nseindia.com/corporate/AAA_Intimation.pdf',
      filing_date: at('2026-11-04T10:38:00Z', 1) });
    expect(findCoveringFiling(recording, [notice, transcript])?.id).toBe('t1');
    expect(findCoveringFiling(recording, [notice])).toBeNull();
    expect(findCoveringFiling(recording, [{ ...transcript, filing_date: at('2026-11-04T10:38:00Z', 20) }])).toBeNull();
  });
});

describe('closing covered dead letters', () => {
  const database = (deadRows, siblingsByTicker) => {
    const calls = [];
    return {
      calls,
      query: vi.fn(async (sql, params) => {
        calls.push({ sql, params });
        if (/deep_dive_status = 'needs_review'/.test(sql) && /^\s*SELECT/i.test(sql)) return { rows: deadRows };
        if (/^\s*SELECT/i.test(sql)) return { rows: siblingsByTicker[params[0]] || [] };
        return { rowCount: 1, rows: [] };
      }),
    };
  };

  it('a dry run reports what it would close and writes nothing', async () => {
    const db = database([dead(), dead({ id: 'd2', ticker: 'BBB', title: 'Announcement under Regulation 30 (LODR)-Monitoring Agency Report', filing_category: 'CAPITAL_RAISE',
      raw_text: 'TITLE: x\n\nCONTENT:\n[NO TEXT EXTRACTED]' })], { AAA: [sibling()] });
    const result = await resolveCoveredDeadLetters({ database: db, apply: false, log: () => {} });
    expect(result.closed.map(r => [r.ticker, r.coveredBy.id])).toEqual([['AAA', 's1']]);
    expect(result.open.map(r => r.ticker)).toEqual(['BBB']);
    expect(db.calls.some(c => /^\s*UPDATE/i.test(c.sql))).toBe(false);
  });

  it('applying marks the row completed, records the covering filing, and only touches rows still in review', async () => {
    const db = database([dead()], { AAA: [sibling()] });
    const result = await resolveCoveredDeadLetters({ database: db, apply: true, log: () => {} });
    const update = db.calls.find(c => /^\s*UPDATE/i.test(c.sql));
    expect(update.sql).toMatch(/SET deep_dive_status = 'completed'/);
    expect(update.sql).toMatch(/WHERE id = \$1 AND deep_dive_status = 'needs_review'/);
    expect(update.params[0]).toBe('d1');
    expect(JSON.parse(update.params[1])).toMatchObject({ id: 's1', delivery: 'alert', reason: expect.stringMatching(/scanned image/) });
    expect(result.closed).toHaveLength(1);
  });
});
