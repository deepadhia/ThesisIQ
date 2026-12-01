import { createHash } from 'node:crypto';
import * as cheerio from 'cheerio';

const FIELDS = { promoters: /^promoters?\b/i, fiis: /^fiis?\b/i, diis: /^diis?\b/i,
  public_holding: /^public\b/i, others: /^(others?|government)\b/i };
const QUARTER = /^(Mar|Jun|Sep|Dec) \d{4}$/;

function percent(text) {
  const clean = String(text || '').replace(/\u00a0/g, ' ').trim();
  if (!clean || clean === '-' || clean === '--') return null;
  if (!/^\d+(?:\.\d+)?%?$/.test(clean)) throw new Error(`Invalid shareholding percentage: ${clean}`);
  const value = Number(clean.replace('%', ''));
  if (value > 100) throw new Error(`Shareholding percentage above 100: ${clean}`);
  return value;
}

/** Only the quarterly shareholding table is read; the adjacent annual table must never shift columns. */
export function parseQuarterlyShareholding(html) {
  const $ = cheerio.load(html);
  const table = $('section#shareholding table').first();
  if (!table.length) throw new Error('Quarterly shareholding table missing');
  const headers = table.find('thead th').map((_, cell) => $(cell).text().replace(/\s+/g, ' ').trim()).get();
  const periods = headers.map((header, index) => QUARTER.test(header) ? { quarter: header, index: index - 1 } : null).filter(Boolean);
  if (!periods.length) throw new Error('No quarterly shareholding columns');
  const fieldRows = {};
  table.find('tbody tr').each((_, tr) => {
    const cells = $(tr).find('td').map((__, cell) => $(cell).text().trim()).get();
    if (!cells.length) return;
    const label = cells[0].replace(/\u00a0/g, ' ').replace(/\s*\+\s*$/, '').trim();
    for (const [key, pattern] of Object.entries(FIELDS)) {
      if (pattern.test(label) && !fieldRows[key]) fieldRows[key] = cells.slice(1);
    }
  });
  if (!fieldRows.fiis || !fieldRows.diis || !fieldRows.public_holding) throw new Error('Missing FII, DII or public holding row');
  const rows = periods.map(({ quarter, index }) => {
    const values = Object.fromEntries(Object.keys(FIELDS).map(key => [key, fieldRows[key] ? percent(fieldRows[key][index]) : null]));
    const total = Object.values(values).reduce((sum, value) => sum + (value ?? 0), 0);
    if (total < 98 || total > 102) throw new Error(`${quarter} shareholding total ${total.toFixed(2)}% outside 98–102%`);
    return { quarter, ...values };
  });
  return rows;
}

export async function fetchQuarterlyShareholding(slug, { fetcher = fetch, sessionId = process.env.SCREENER_SESSION_ID,
  csrfToken = process.env.SCREENER_CSRF_TOKEN } = {}) {
  if (!sessionId || !csrfToken) throw new Error('Screener credentials not configured');
  if (!/^[A-Za-z0-9_-]+$/.test(slug)) throw new Error('Invalid Screener slug');
  let url = `https://www.screener.in/company/${encodeURIComponent(slug)}/consolidated/`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  let response;
  try {
    const options = { headers: { Cookie: `csrftoken=${csrfToken}; sessionid=${sessionId}`,
      'User-Agent': 'Mozilla/5.0', Accept: 'text/html', Referer: 'https://www.screener.in/' },
    signal: controller.signal };
    response = await fetcher(url, options);
    if (response.status === 404) {
      url = `https://www.screener.in/company/${encodeURIComponent(slug)}/`;
      response = await fetcher(url, options);
    }
  } finally { clearTimeout(timer); }
  if (!response.ok) throw new Error(`Screener HTTP ${response.status}`);
  if (response.url && new URL(response.url).pathname !== new URL(url).pathname) throw new Error('Screener redirected to another page');
  const html = await response.text();
  return { rows: parseQuarterlyShareholding(html), sourceUrl: url,
    sourceSha256: createHash('sha256').update(html).digest('hex') };
}
