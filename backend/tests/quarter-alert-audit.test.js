/**
 * Prior-quarter alert audit: every material filing the exchange published (NSE dated archive) is matched to what the pipeline stored,
 * decided and sent, with intake and alert delays. It is the send-free replay of a results season: it reads production outcomes and
 * re-sends nothing. Cases mirror the 2026-12-05 findings: BSE copies standing in for NSE filings during the NSE outage, filings archived
 * unread because they arrived late, one filing alerted from both exchanges, and items left processing.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('../db/pool.js', () => ({ pool: { query: vi.fn(async () => ({ rows: [] })) } }));
const { auditKind, auditQuarterAlerts } = await import('../services/quarter-alert-audit.service.js');

const at = (iso, minutes = 0) => new Date(Date.parse(iso) + minutes * 60000).toISOString();
const nse = (extra = {}) => ({ ticker: 'AAA', filedAt: '2026-11-10T12:00:00.000Z', title: 'Outcome of Board Meeting', ids: ['101', 'AAA_10112026_outcome.pdf'],
  url: 'https://nsearchives.nseindia.com/corporate/AAA_10112026_outcome.pdf', text: 'Financial results for the quarter ended 30 September 2026', ...extra });
const row = (extra = {}) => ({ id: 'r1', ticker: 'AAA', source_id: '101', title: 'Outcome of Board Meeting', attachment_url: 'https://nsearchives.nseindia.com/corporate/AAA_10112026_outcome.pdf',
  filing_date: '2026-11-10T12:00:00.000Z', created_at: at('2026-11-10T12:00:00Z', 8), status: 'processed', priority: 'HIGH', summary: 'Q2 results',
  deep_dive_status: 'completed', sent_to_telegram: true, filing_category: 'QUARTERLY_EARNINGS', alert_sent_at: at('2026-11-10T12:00:00Z', 40), ...extra });
const now = new Date('2026-12-05T12:00:00Z');

describe('which filings are material', () => {
  it('results, calls, decks and business events count; procedural notices do not', () => {
    expect(auditKind({ title: 'Outcome of Board Meeting', attachment_url: 'x.pdf' })).toBe('RESULTS');
    expect(auditKind({ title: 'Analysts/Institutional Investor Meet/Con. Call Updates', attachment_url: 'Transcript_Q2.pdf' })).toBe('CALL');
    expect(auditKind({ title: 'Investor Presentation' })).toBe('DECK');
    expect(auditKind({ title: 'Bagging/Receiving of orders/contracts' })).toBe('EVENT');
    expect(auditKind({ title: 'Press Release', summary: 'signed an MoU to invest Rs 500 crore' })).toBe('EVENT');
    expect(auditKind({ title: 'Credit Rating- Revision' })).toBe('EVENT');
    for (const title of ['Copy of Newspaper Publication', 'Trading Window', 'Shareholders meeting', 'ESOP/ESOS/ESPS', 'Loss of Share Certificate',
      'Board Meeting Intimation for Consideration And Approval Of Unaudited Financial Results']) {
      expect(auditKind({ title })).toBeNull();
    }
  });
});

describe('auditing a results season', () => {
  it('a filing stored within minutes and alerted is clean, with its delays measured', () => {
    const audit = auditQuarterAlerts({ expected: [nse()], stored: [row()], now });
    expect(audit.items[0]).toMatchObject({ kind: 'RESULTS', state: 'SENT', matchedBy: 'id', intakeMinutes: 8, alertMinutes: 40 });
    expect(Object.values(audit.exceptions).flat()).toHaveLength(0);
    expect(audit.latency.intakeMinutes).toMatchObject({ n: 1, median: 8 });
  });

  it('a BSE copy stored and alerted stands in for its NSE filing; a filing stored nowhere is a missed intake', () => {
    const bse = row({ id: 'b1', source_id: 'bse-9', attachment_url: 'https://www.bseindia.com/xml-data/corpfiling/AttachLive/abc.pdf',
      filing_date: at('2026-11-10T12:00:00Z', 20), created_at: at('2026-11-10T12:00:00Z', 25) });
    const audit = auditQuarterAlerts({ expected: [nse(), nse({ ticker: 'BBB', ids: ['202'], url: 'https://nsearchives.nseindia.com/corporate/BBB_x.pdf' })],
      stored: [bse], now });
    expect(audit.items.find(i => i.ticker === 'AAA')).toMatchObject({ matchedBy: 'twin', state: 'SENT' });
    expect(audit.exceptions.MISSED_INTAKE.map(i => i.ticker)).toEqual(['BBB']);
  });

  it('a material filing stored late and archived unread is reported, not counted as handled', () => {
    const late = row({ title: 'Bagging/Receiving of orders/contracts', filing_category: 'ORDER_WIN', created_at: '2026-12-05T08:00:00.000Z', sent_to_telegram: false,
      alert_sent_at: null, priority: 'LOW', deep_dive_status: 'not_required', status: 'ignored', summary: 'Archived without alert (filed 600h ago, beyond the 72h alert window).' });
    const audit = auditQuarterAlerts({ expected: [nse({ title: 'Bagging/Receiving of orders/contracts', text: 'order of Rs 120 crore' })], stored: [late], now });
    expect(audit.exceptions.ARCHIVED_UNREAD.map(i => i.ticker)).toEqual(['AAA']);
    expect(audit.exceptions.LATE_INTAKE.map(i => i.ticker)).toEqual(['AAA']);
    expect(audit.latency.intakeMinutes.n).toBe(0);   // backfilled rows are not live intake
    // its BSE copy was read and decided on time: the late NSE copy archived beside it is not an unread filing
    const bse = row({ id: 'b1', source_id: 'bse-9', attachment_url: 'https://www.bseindia.com/o.pdf', title: 'Bagging/Receiving of orders/contracts',
      filing_category: 'ORDER_WIN', sent_to_telegram: false, alert_sent_at: null, priority: 'LOW', deep_dive_status: 'not_required', summary: 'Routine order below materiality' });
    const both = auditQuarterAlerts({ expected: [nse({ title: 'Bagging/Receiving of orders/contracts', text: 'order of Rs 120 crore' })], stored: [late, bse], now });
    expect(both.exceptions.ARCHIVED_UNREAD).toHaveLength(0);
    expect(both.items[0]).toMatchObject({ state: 'NO_ALERT', reason: 'Routine order below materiality', intakeMinutes: 8 });
  });

  it('one filing alerted from both exchanges is a duplicate alert; a results outcome left processing is stuck', () => {
    const bse = row({ id: 'b1', source_id: 'bse-9', attachment_url: 'https://www.bseindia.com/a.pdf', filing_date: at('2026-11-10T12:00:00Z', 15) });
    const twice = auditQuarterAlerts({ expected: [nse()], stored: [row(), bse], now });
    expect(twice.exceptions.DUPLICATE_ALERT.map(i => i.ticker)).toEqual(['AAA']);
    const stuck = auditQuarterAlerts({ expected: [nse()], stored: [row({ deep_dive_status: 'pending_stage1', sent_to_telegram: false, alert_sent_at: null })], now });
    expect(stuck.exceptions.STUCK.map(i => i.state)).toEqual(['PROCESSING']);
    // a copy skipped as a content duplicate takes the outcome of the copy that was processed, whatever its subject (GRAVITA Oct 2026)
    const general = row({ id: 'g1', source_id: 'bse-3', title: 'General Updates', filing_category: 'GENERAL', attachment_url: 'https://www.bseindia.com/g.pdf',
      filing_date: at('2026-11-10T12:00:00Z', -5) });
    const dupCopy = row({ sent_to_telegram: false, alert_sent_at: null, status: 'ignored', summary: 'Duplicate of an already processed filing (General Updates).' });
    const followed = auditQuarterAlerts({ expected: [nse()], stored: [dupCopy, general], now });
    expect(followed.items).toEqual([expect.objectContaining({ state: 'SENT', storedRows: 2 })]);
    expect(followed.exceptions.RESULTS_NOT_ALERTED).toHaveLength(0);
    // a results outcome read without any alert is listed for review
    const silent = auditQuarterAlerts({ expected: [nse()], stored: [row({ sent_to_telegram: false, alert_sent_at: null })], now });
    expect(silent.exceptions.RESULTS_NOT_ALERTED.map(i => i.ticker)).toEqual(['AAA']);
    // ASTRAMICRO 12 Nov 2026: three NSE filings of the same outcome; the first was alerted, the later two were skipped as its copies
    const sibling = (n, minutes) => nse({ ids: [`s${n}`], url: `https://nsearchives.nseindia.com/corporate/AAA_s${n}.pdf`, filedAt: at('2026-11-10T12:00:00Z', minutes) });
    const skipped = (n, minutes) => row({ id: `s${n}`, source_id: `s${n}`, attachment_url: `https://nsearchives.nseindia.com/corporate/AAA_s${n}.pdf`,
      filing_date: at('2026-11-10T12:00:00Z', minutes), sent_to_telegram: false, alert_sent_at: null, status: 'ignored', priority: 'LOW',
      deep_dive_status: 'not_required', summary: 'Duplicate of an already processed filing (Outcome of Board Meeting).' });
    const siblings = auditQuarterAlerts({ expected: [sibling(1, 0), sibling(2, 5), sibling(3, 8)],
      stored: [row({ id: 's1', source_id: 's1', attachment_url: 'https://nsearchives.nseindia.com/corporate/AAA_s1.pdf' }), skipped(2, 5), skipped(3, 8)], now });
    expect(siblings.items.map(i => i.state)).toEqual(['SENT', 'COPY_OF_PROCESSED', 'COPY_OF_PROCESSED']);
    expect(siblings.exceptions.RESULTS_NOT_ALERTED).toHaveLength(0);
    expect(siblings.exceptions.DUPLICATE_ALERT).toHaveLength(0);
  });

  it('separate same-day filings each take their own nearest copy; a row a bulk load marked sent is not a send', () => {
    // HSCL 24 Nov 2026: three call notices in one evening, each also filed on BSE
    const call = (n, minutes) => nse({ title: 'Analysts/Institutional Investor Meet/Con. Call Updates', ids: [`c${n}`],
      url: `https://nsearchives.nseindia.com/corporate/HSCL_${n}.pdf`, filedAt: at('2026-11-24T16:00:00Z', minutes), text: 'Schedule of analyst meet' });
    const bseCopy = (n, minutes) => row({ id: `b${n}`, source_id: `bse-${n}`, title: 'Announcement under Regulation 30 (LODR)-Analyst / Investor Meet - Intimation',
      attachment_url: `https://www.bseindia.com/${n}.pdf`, filing_date: at('2026-11-24T16:00:00Z', minutes + 10), created_at: at('2026-11-24T16:00:00Z', minutes + 12),
      filing_category: 'GENERAL', sent_to_telegram: false, alert_sent_at: null, deep_dive_status: 'not_required' });
    const audit = auditQuarterAlerts({ expected: [call(1, 0), call(2, 30), call(3, 60)], stored: [bseCopy(1, 0), bseCopy(2, 30), bseCopy(3, 60)], now });
    expect(audit.items.map(i => i.storedRows)).toEqual([1, 1, 1]);
    expect(audit.items.map(i => i.copies[0].id)).toEqual(['b1', 'b2', 'b3']);
    // the 3 December history load stored an old copy flagged sent, without an alert time: not a second alert
    const bulk = row({ id: 'h1', source_id: 'c1', title: 'Analysts/Institutional Investor Meet/Con. Call Updates', attachment_url: 'https://nsearchives.nseindia.com/corporate/HSCL_1.pdf',
      filing_date: at('2026-11-24T16:00:00Z'), created_at: '2026-12-03T14:30:00.000Z', alert_sent_at: null, deep_dive_status: 'not_required' });
    const sent = row({ id: 'b1', source_id: 'bse-1', attachment_url: 'https://www.bseindia.com/1.pdf', title: 'Announcement under Regulation 30 (LODR)-Analyst / Investor Meet - Intimation',
      filing_date: at('2026-11-24T16:00:00Z', 10), created_at: at('2026-11-24T16:00:00Z', 12), alert_sent_at: at('2026-11-24T16:00:00Z', 13) });
    const one = auditQuarterAlerts({ expected: [call(1, 0)], stored: [bulk, sent], now });
    expect(one.items[0]).toMatchObject({ sentCount: 1, state: 'SENT', alertMinutes: 13 });
    expect(one.exceptions.DUPLICATE_ALERT).toHaveLength(0);
  });

  it('a stored material filing with no NSE counterpart (BSE-only) is still audited', () => {
    const bseOnly = row({ id: 'b2', source_id: 'bse-7', title: 'Credit Rating- Revision', filing_category: 'CREDIT_EVENT', attachment_url: 'https://www.bseindia.com/c.pdf' });
    const audit = auditQuarterAlerts({ expected: [], stored: [bseOnly], now });
    expect(audit.items).toEqual([expect.objectContaining({ ticker: 'AAA', kind: 'EVENT', matchedBy: 'stored-only', state: 'SENT' })]);
  });
});
