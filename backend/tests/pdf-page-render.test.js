import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { withPdfParser } from '../services/announcement.service.js';

it('renders the JPEG2000 statement image that OCR reads from an NSE filing', async () => {
  // Page 13 of the Jyoti CNC FY26 consolidated results. Without the PDF.js decoder assets
  // a PNG is returned successfully, but its statement image is blank (about 9 KB).
  const bytes = new Uint8Array(readFileSync('backend/tests/fixtures/jyoti-fy26-jpeg2000-statement.pdf'));
  const screenshot = await withPdfParser(bytes, parser => parser.getScreenshot({
    partial: [1], scale: 1.8, imageBuffer: true,
  }));
  expect(screenshot.pages).toHaveLength(1);
  expect(screenshot.pages[0].data.length).toBeGreaterThan(100_000);
}, 15000);
