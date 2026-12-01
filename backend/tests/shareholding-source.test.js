import { describe, expect, it } from 'vitest';
import { fetchQuarterlyShareholding, parseQuarterlyShareholding } from '../services/shareholding-source.service.js';

const page = (fiiSep = '11%') => `<section id="shareholding">
  <table><thead><tr><th></th><th>Jun 2026</th><th>Sep 2026</th></tr></thead><tbody>
    <tr><td>Promoters +</td><td>50%</td><td>51%</td></tr>
    <tr><td>FIIs +</td><td>10%</td><td>${fiiSep}</td></tr>
    <tr><td>DIIs +</td><td>10%</td><td>11%</td></tr>
    <tr><td>Public +</td><td>30%</td><td>27%</td></tr>
  </tbody></table>
  <table><thead><tr><th></th><th>Mar 2025</th></tr></thead><tbody>
    <tr><td>FIIs +</td><td>99%</td></tr>
  </tbody></table></section>`;

describe('quarterly Screener shareholding source', () => {
  it('aligns quarter columns in the first table and ignores the annual table', () => {
    expect(parseQuarterlyShareholding(page())).toEqual([
      { quarter: 'Jun 2026', promoters: 50, fiis: 10, diis: 10, public_holding: 30, others: null },
      { quarter: 'Sep 2026', promoters: 51, fiis: 11, diis: 11, public_holding: 27, others: null }
    ]);
  });

  it('rejects shifted cells and invalid totals rather than saving false ownership changes', () => {
    expect(() => parseQuarterlyShareholding(page(''))).toThrow('outside 98–102%');
    expect(() => parseQuarterlyShareholding(page('111%'))).toThrow('above 100');
  });

  it('rejects redirects and records a hash for a successful page', async () => {
    const source = await fetchQuarterlyShareholding('SJS', { sessionId: 'session', csrfToken: 'token',
      fetcher: async url => ({ ok: true, url, text: async () => page() }) });
    expect(source.rows).toHaveLength(2);
    expect(source.sourceSha256).toMatch(/^[a-f0-9]{64}$/);
    await expect(fetchQuarterlyShareholding('SJS', { sessionId: 'session', csrfToken: 'token',
      fetcher: async () => ({ ok: true, url: 'https://www.screener.in/company/OTHER/consolidated/' }) }))
      .rejects.toThrow('redirected');
  });

  it('uses the same company standalone page when a consolidated page is absent', async () => {
    const source = await fetchQuarterlyShareholding('HBLENGINE', { sessionId: 'session', csrfToken: 'token',
      fetcher: async url => url.endsWith('/consolidated/') ? { ok: false, status: 404 } :
        { ok: true, url, text: async () => page() } });
    expect(source.sourceUrl).toBe('https://www.screener.in/company/HBLENGINE/');
    expect(source.rows.at(-1).quarter).toBe('Sep 2026');
  });
});
