import { describe, expect, it, vi } from 'vitest';
import { pool } from '../db/pool.js';
import { isEventAlertRecentlySent } from '../services/announcement.service.js';

describe('repeatable contract alerts', () => {
  it('still suppresses the exact source document when the same attachment is seen again', async () => {
    const query = vi.spyOn(pool, 'query').mockResolvedValue({ rows: [{ id: 'prior' }] });
    try {
      expect(await isEventAlertRecentlySent({ ticker: 'EXAMPLE', title: 'Order', summary: 'Order received', attachment_url: 'https://example.test/order.pdf', filing_category: 'ORDER_WIN' })).toBe(true);
    } finally { query.mockRestore(); }
  });
  it('does not suppress a distinct PDF with the same standard title and amount but a different customer', async () => {
    const query = vi.spyOn(pool, 'query').mockImplementation(async sql => ({
      rows: String(sql).includes('attachment_url ILIKE') ? [] : [{
        title: 'Announcement under Regulation 30 (LODR)-Bagging/receiving of order(s) or contract(s)',
        summary: 'Customer Alpha awarded an industrial packaging contract worth ₹35 Cr.',
        filing_category: 'ORDER_WIN'
      }]
    }));
    try {
      expect(await isEventAlertRecentlySent({
        ticker: 'EXAMPLE',
        title: 'Announcement under Regulation 30 (LODR)-Bagging/receiving of order(s) or contract(s)',
        summary: 'Customer Beta awarded an industrial packaging contract worth ₹35 Cr.',
        attachment_url: 'https://example.test/new-contract.pdf',
        filing_category: 'ORDER_WIN'
      })).toBe(false);
    } finally { query.mockRestore(); }
  });

  it('catches a delayed cross-exchange Press Release duplicate (>48h after alert) using the shared filing_date window', async () => {
    const query = vi.spyOn(pool, 'query').mockImplementation(async (sql, params) => {
      const q = String(sql);
      // Only match when query anchors on filing_date window, not NOW() alone
      const usesFilingWindow = q.includes('filing_date') && Array.isArray(params) && params.includes('2026-12-03T10:49:50Z');
      if (usesFilingWindow && q.includes('sent_to_telegram = true')) {
        return {
          rows: [{
            id: 'earlier-bse-mou',
            title: 'Announcement under Regulation 30 (LODR)-Press Release / Media Release',
            summary: 'Company signed a ₹500 Cr MoU with the Gujarat Government for cryogenic manufacturing.',
            filing_category: 'GENERAL'
          }]
        };
      }
      return { rows: [] };
    });
    try {
      expect(await isEventAlertRecentlySent({
        ticker: 'EXAMPLE',
        title: 'Press Release',
        summary: 'Company signed a ₹500 Cr MoU with the Gujarat Government to expand cryogenic capacity.',
        attachment_url: 'https://nsearchives.nseindia.com/corporate/EXAMPLE_03122026_PR.pdf',
        filing_category: 'GENERAL',
        filing_date: '2026-12-03T10:49:50Z'
      })).toBe(true);
    } finally { query.mockRestore(); }
  });
});
