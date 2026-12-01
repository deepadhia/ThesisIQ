/** Applies only the additive management-guidance ledger migration; dry-run by default. */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pool } from '../db/pool.js';

const name = '20261201000000_management_guidance_ledger.sql';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

export async function applyManagementGuidanceLedgerMigration(database, { apply = false } = {}) {
  const client = await database.connect();
  try {
    await client.query(apply ? 'BEGIN' : 'BEGIN READ ONLY');
    await client.query("SET LOCAL lock_timeout = '3s'");
    await client.query("SET LOCAL statement_timeout = '30s'");
    const before = (await client.query("SELECT to_regclass('public.management_guidance_claims') AS claims, to_regclass('public.management_guidance_evaluations') AS evaluations")).rows[0];
    if (!apply) { await client.query('ROLLBACK'); return { applied: false, migration: name, before }; }
    const sql = fs.readFileSync(path.join(root, 'supabase/migrations', name), 'utf8');
    await client.query(sql);
    const columns = (await client.query(`SELECT table_name,column_name FROM information_schema.columns
      WHERE table_schema='public' AND table_name IN ('management_guidance_claims','management_guidance_evaluations')
        AND column_name IN ('review_status','reviewed_by','reviewed_at')`)).rows;
    for (const table of ['management_guidance_claims','management_guidance_evaluations']) {
      for (const column of ['review_status','reviewed_by','reviewed_at']) {
        if (!columns.some(row => row.table_name === table && row.column_name === column)) throw new Error(`${table}.${column} missing after migration`);
      }
    }
    await client.query('CREATE TABLE IF NOT EXISTS public.schema_migrations (name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())');
    await client.query('INSERT INTO public.schema_migrations (name) VALUES ($1) ON CONFLICT (name) DO NOTHING', [name]);
    await client.query('COMMIT');
    return { applied: true, migration: name, before, verifiedReviewColumns: columns.length };
  } catch (err) { await client.query('ROLLBACK'); throw err; }
  finally { client.release(); }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { console.log(JSON.stringify(await applyManagementGuidanceLedgerMigration(pool, { apply: process.argv.includes('--apply') }), null, 2)); }
  catch (err) { console.error(`[GUIDANCE MIGRATION] ${err.message}`); process.exitCode = 1; }
  finally { await pool.end(); }
}
