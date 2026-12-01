/** Source-validated shareholding import. Dry-run by default; --apply backs up existing rows before INSERT-only writes. */
import fs from 'node:fs';
import path from 'node:path';
import { pool } from '../db/pool.js';
import { fetchQuarterlyShareholding } from '../services/shareholding-source.service.js';

const apply = process.argv.includes('--apply');
const onlyIndex = process.argv.indexOf('--ticker');
const only = onlyIndex >= 0 ? process.argv[onlyIndex + 1]?.toUpperCase() : null;
const FIELDS = ['promoters', 'fiis', 'diis', 'public_holding', 'others'];

async function main() {
  const { rows: stocks } = await pool.query("SELECT id,ticker,COALESCE(NULLIF(screener_slug,''),ticker) AS slug FROM stocks WHERE category IN ('Core','Watchlist') AND ($1::text IS NULL OR ticker=$1) ORDER BY ticker", [only]);
  const { rows: existing } = await pool.query('SELECT * FROM shareholding WHERE stock_id=ANY($1::uuid[])', [stocks.map(stock => stock.id)]);
  const byKey = new Map(existing.map(row => [`${row.stock_id}:${row.quarter}`, row]));
  const ready = [];
  let failed = 0;
  for (const stock of stocks) {
    try {
      let source;
      try { source = await fetchQuarterlyShareholding(stock.slug); }
      catch (error) {
        if (stock.slug === stock.ticker || !/Screener HTTP 404/.test(error.message)) throw error;
        source = await fetchQuarterlyShareholding(stock.ticker);
      }
      const latest = source.rows.at(-1)?.quarter || 'none';
      const additions = [];
      let conflicts = 0;
      for (const row of source.rows) {
        const previous = byKey.get(`${stock.id}:${row.quarter}`);
        if (!previous) { additions.push(row); continue; }
        if (FIELDS.some(field => previous[field] !== null && row[field] !== null && Math.abs(Number(previous[field]) - row[field]) > 0.05)) conflicts++;
      }
      console.log(`${stock.ticker}: latest ${latest}; ${additions.length} new quarter(s); ${conflicts} historical mismatch(es)`);
      if (conflicts) { failed++; continue; }
      ready.push({ stock, source, additions });
    } catch (error) {
      failed++;
      console.warn(`${stock.ticker}: source read failed: ${error.message}`);
    }
  }
  if (!apply) {
    console.log(`DRY RUN: ${ready.reduce((n, item) => n + item.additions.length, 0)} new row(s) ready; ${failed} stock(s) need review.`);
    if (failed) process.exitCode = 1;
    return;
  }
  if (failed) throw new Error(`Refusing partial import: ${failed} stock(s) need review`);
  const dir = path.resolve('scratch/shareholding-backups');
  fs.mkdirSync(dir, { recursive: true });
  const backup = path.join(dir, `shareholding-before-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  fs.writeFileSync(backup, JSON.stringify(existing, null, 2));
  console.log(`Backed up ${existing.length} row(s) to ${backup}`);
  let inserted = 0;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const { stock, source, additions } of ready) {
      for (const row of additions) {
        const result = await client.query(`INSERT INTO shareholding
          (stock_id,quarter,promoters,fiis,diis,public_holding,others,source_url,source_sha256,fetched_at)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,NOW()) ON CONFLICT (stock_id,quarter) DO NOTHING`,
        [stock.id, row.quarter, row.promoters, row.fiis, row.diis, row.public_holding, row.others,
          source.sourceUrl, source.sourceSha256]);
        inserted += result.rowCount;
      }
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
  console.log(`Inserted ${inserted} new shareholding row(s).`);
}

main().catch(error => { console.error(error.message); process.exitCode = 1; }).finally(() => pool.end());
