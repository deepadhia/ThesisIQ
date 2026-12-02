import { load } from 'cheerio';

const safeHttps = raw => {
  try {
    const url = new URL(raw);
    const host = url.hostname.toLowerCase();
    return url.protocol === 'https:' && !url.username && !url.password && !url.port &&
      !/^(?:localhost|\d+\.\d+\.\d+\.\d+|\[.*\])$/.test(host) && !host.endsWith('.local') ? url : null;
  } catch { return null; }
};

/** Some exchange letters point to an issuer results archive rather than directly to the transcript PDF. */
export function archiveTranscriptPageFromCover(coverText) {
  const body = String(coverText || '');
  if (body.length > 4000 || !/\btranscript\b/i.test(body) || !/\blink\b|\bwebsite\b/i.test(body)) return null;
  const urls = [...body.matchAll(/https:\/\/[^\s<>"']+/gi)]
    .map(match => safeHttps(match[0].replace(/[),.;]+$/, '')))
    .filter(url => url && !/\.pdf(?:$|\?)/i.test(url.href) && /investor|financial|results|transcript/i.test(url.pathname));
  return urls.length === 1 ? urls[0].href : null;
}

const coverPeriod = text => {
  const fy = /FY\s*'?((?:20)?\d{2})\b/i.exec(text);
  const quarter = /\bQ\s*([1-4])(?=\b|FY)/i.exec(text);
  if (!fy || !quarter) return null;
  const endYear = Number(fy[1].length === 2 ? `20${fy[1]}` : fy[1]);
  return { endYear, quarter: Number(quarter[1]) };
};

const archiveYear = text => {
  const years = /\b(20\d{2})\s*[-–/]\s*(20\d{2})\b/.exec(text);
  if (years && Number(years[2]) === Number(years[1]) + 1) return Number(years[2]);
  const fy = /\bFY\s*'?((?:20)?\d{2})\b/i.exec(text);
  return fy ? Number(fy[1].length === 2 ? `20${fy[1]}` : fy[1]) : null;
};

/** Select a unique same-origin PDF from the transcript column of the matching fiscal-year/quarter table. */
export function transcriptPdfFromArchiveHtml({ coverText, period = coverPeriod(String(coverText || '')), pageHtml, pageUrl } = {}) {
  const page = safeHttps(pageUrl);
  if (!period || !page || typeof pageHtml !== 'string' || pageHtml.length > 1_000_000) return null;
  const $ = load(pageHtml);
  const matches = [];
  $('table').each((_, table) => {
    let year = null;
    for (const ancestor of $(table).parents().toArray()) {
      const headings = $(ancestor).find('h1,h2,h3,h4,h5,h6').toArray().map(h => archiveYear($(h).text())).filter(Boolean);
      if (headings.length === 1) { year = headings[0]; break; }
    }
    if (year !== period.endYear) return;
    const headers = $(table).find('tr').first().find('th').toArray().map(h => $(h).text().trim());
    const quarterIndex = headers.findIndex(h => /quarter/i.test(h));
    const transcriptIndex = headers.findIndex(h => /transcript/i.test(h));
    if (quarterIndex < 0 || transcriptIndex < 0) return;
    $(table).find('tr').each((__, row) => {
      const cells = $(row).find('td').toArray();
      if (cells.length <= Math.max(quarterIndex, transcriptIndex)) return;
      if (!new RegExp(`\\bQ\\s*${period.quarter}\\b`, 'i').test($(cells[quarterIndex]).text())) return;
      for (const anchor of $(cells[transcriptIndex]).find('a[href]').toArray()) {
        try {
          const candidate = safeHttps(new URL($(anchor).attr('href'), page).href);
          if (candidate?.origin === page.origin && /\.pdf$/i.test(candidate.pathname)) matches.push(candidate.href);
        } catch { /* A malformed archive link is not a candidate. */ }
      }
    });
  });
  return matches.length === 1 ? matches[0] : null;
}

export async function readIssuerResource(url, { fetchResource = fetch, maxBytes, accept, timeoutMs = 30000 }) {
  const target = safeHttps(url);
  if (!target) throw new Error('Issuer resource must use a public HTTPS hostname');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchResource(target.href, { redirect: 'error', signal: controller.signal,
      headers: { Accept: accept, 'User-Agent': 'Mozilla/5.0 ThesisIQ/1.0' } });
    if (!response.ok || response.url !== target.href || !response.body) throw new Error('Issuer resource unavailable');
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.byteLength;
      if (size > maxBytes) throw new Error('Issuer resource exceeds size limit');
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  } finally {
    controller.abort();
    clearTimeout(timer);
  }
}

const words = value => String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const issuerWords = value => words(value).replace(/ share price$/, '').replace(/ (?:limited|ltd|inc|plc)$/, '');

/** Verify the call against known issuer identity, fiscal period and call date before using archive evidence. */
export function verifyArchiveTranscript({ pageTexts, companyName, period, callDate, expectedPages }) {
  const d = new Date(callDate + 'T00:00:00Z');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(callDate) || !Number.isFinite(+d) || d.toISOString().slice(0, 10) !== callDate) {
    throw new Error('Pass the independently verified ISO call date');
  }
  if (!Number.isInteger(expectedPages) || expectedPages < 2 || expectedPages > 100 ||
      pageTexts?.length !== expectedPages || pageTexts.some(page => !String(page || '').trim())) {
    throw new Error('Issuer transcript has missing or unreadable pages');
  }
  const header = words(pageTexts[0].slice(0, 500));
  const issuer = issuerWords(companyName);
  if (issuer.length < 3 || !(' ' + header + ' ').includes(' ' + issuer + ' ')) throw new Error('Issuer transcript company name does not match');
  const fy = String(period.endYear).slice(-2);
  const headerPeriod = coverPeriod(pageTexts[0].slice(0, 500));
  if (headerPeriod?.quarter !== period.quarter || headerPeriod?.endYear !== period.endYear) {
    throw new Error('Issuer transcript fiscal period does not match Q' + period.quarter + ' FY' + fy);
  }
  const month = new Intl.DateTimeFormat('en', { month: 'long', timeZone: 'UTC' }).format(d).toLowerCase();
  const day = d.getUTCDate();
  const year = d.getUTCFullYear();
  if (!new RegExp('\\b(?:' + month + ' 0?' + day + '|' + '0?' + day + ' ' + month + ') ' + year + '\\b').test(header)) {
    throw new Error('Issuer transcript call date does not match');
  }
}

export async function resolveIssuerTranscriptArchive(coverText, { fetchPage = fetch } = {}) {
  const pageUrl = archiveTranscriptPageFromCover(coverText);
  if (!pageUrl) return null;
  const bytes = await readIssuerResource(pageUrl, { fetchResource: fetchPage, maxBytes: 1_000_000, accept: 'text/html', timeoutMs: 12000 });
  const pdf = transcriptPdfFromArchiveHtml({ coverText, pageHtml: bytes.toString('utf8'), pageUrl });
  if (!pdf) throw new Error('No unique fiscal-year/quarter transcript PDF in issuer archive');
  return pdf;
}
