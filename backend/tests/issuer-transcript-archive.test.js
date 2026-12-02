import { describe, expect, it } from 'vitest';
import { archiveTranscriptPageFromCover, readIssuerResource, transcriptPdfFromArchiveHtml, verifyArchiveTranscript } from '../services/issuer-transcript-archive.service.js';

const cover = 'Transcript of the Conference Call held on May 24, 2024 to discuss Q4 & FY24 Results. ' +
  'The link to access the transcript as placed on the Company website: https://issuer.example/investor-center/financials-results/';
const html = `<div class="panel"><h4>2024-2025</h4><table><thead><tr><th>Quarter</th><th>Transcript</th></tr></thead>
  <tbody><tr><td>Q4 and Year Ended</td><td><a href="/uploads/2025/05/q4-transcript.pdf">PDF</a></td></tr>
  <tr><td>Q1 (April-June)</td><td><a href="/uploads/2024/08/q1-fy25-transcript.pdf">PDF</a></td></tr></tbody></table></div>
  <div class="panel"><h4>2023-2024</h4><table><thead><tr><th>Quarter</th><th>Transcript</th></tr></thead>
  <tbody><tr><td>Q4 and Year Ended</td><td><a href="/uploads/2024/05/q4-transcript.pdf">PDF</a></td></tr>
  <tr><td>Q1 (April-June)</td><td><a href="/uploads/2023/08/q1-transcript.pdf">PDF</a></td></tr></tbody></table></div>`;

describe('issuer transcript archive resolver', () => {
  it('selects only the matching fiscal year and quarter transcript from an issuer table', () => {
    const page = archiveTranscriptPageFromCover(cover);
    expect(page).toBe('https://issuer.example/investor-center/financials-results/');
    expect(transcriptPdfFromArchiveHtml({ coverText: cover, pageHtml: html, pageUrl: page }))
      .toBe('https://issuer.example/uploads/2024/05/q4-transcript.pdf');
    const nextCover = cover.replace('Q4 & FY24', 'Q1FY25');
    expect(transcriptPdfFromArchiveHtml({ coverText: nextCover, pageHtml: html, pageUrl: page }))
      .toBe('https://issuer.example/uploads/2024/08/q1-fy25-transcript.pdf');
  });

  it('fails closed on missing period, duplicate matching rows, or a foreign PDF', () => {
    const pageUrl = archiveTranscriptPageFromCover(cover);
    expect(transcriptPdfFromArchiveHtml({ coverText: cover.replace('Q4 & FY24', 'results'), pageHtml: html, pageUrl })).toBeNull();
    expect(transcriptPdfFromArchiveHtml({ coverText: cover, pageHtml: html + html, pageUrl })).toBeNull();
    expect(transcriptPdfFromArchiveHtml({ coverText: cover, pageHtml: html.replace('/uploads/2024/05/q4-transcript.pdf',
      'https://other.example/foreign.pdf'), pageUrl })).toBeNull();
  });

  it('locates an archive transcript without an exchange record and verifies the actual issuer, period and date', () => {
    const period = { quarter: 4, endYear: 2025 };
    expect(transcriptPdfFromArchiveHtml({ period, pageHtml: html, pageUrl: 'https://issuer.example/financials/' }))
      .toBe('https://issuer.example/uploads/2025/05/q4-transcript.pdf');
    const input = { period, companyName: 'Example Industries Ltd share price', callDate: '2025-05-29', expectedPages: 2,
      pageTexts: ['Example Industries Limited\nQ4 FY25 Earnings Conference Call\n29 May 2025', 'Moderator: Welcome to the session.'] };
    expect(() => verifyArchiveTranscript(input)).not.toThrow();
    expect(() => verifyArchiveTranscript({ ...input, companyName: 'Different Industries' })).toThrow(/company name/);
    expect(() => verifyArchiveTranscript({ ...input, period: { ...period, quarter: 3 } })).toThrow(/fiscal period/);
    expect(() => verifyArchiveTranscript({ ...input, callDate: '2025-05-28' })).toThrow(/call date/);
    expect(() => verifyArchiveTranscript({ ...input, pageTexts: [input.pageTexts[0]] })).toThrow(/missing/);
  });

  it('blocks redirects and excessive responses before a resource can be used as evidence', async () => {
    const url = 'https://issuer.example/financials/';
    const fetchResource = async (_url, options) => {
      expect(options.redirect).toBe('error');
      return { ok: true, url, body: [Buffer.from('abcd'), Buffer.from('efgh')] };
    };
    await expect(readIssuerResource(url, { fetchResource, accept: 'text/html', maxBytes: 5 })).rejects.toThrow(/size limit/);
    await expect(readIssuerResource(url, { fetchResource: async () => ({ ok: true, url: 'https://other.example/', body: [] }),
      accept: 'text/html', maxBytes: 10 })).rejects.toThrow(/unavailable/);
  });
});
