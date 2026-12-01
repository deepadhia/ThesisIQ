/** Applies only the additive guidance-history backfill migration; dry-run by default. */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pool } from '../db/pool.js';

const name = '20261202000000_guidance_history_backfill.sql';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const TABLES = ['guidance_history_documents', 'guidance_backfill_jobs'];

export async function applyGuidanceHistoryMigration(database, { apply = false } = {}) {
  const client = await database.connect();
  try {
    await client.query(apply ? 'BEGIN' : 'BEGIN READ ONLY');
    await client.query("SET LOCAL lock_timeout = '3s'");
    await client.query("SET LOCAL statement_timeout = '30s'");
    const before = (await client.query("SELECT to_regclass('public.guidance_history_documents') AS documents, to_regclass('public.guidance_backfill_jobs') AS jobs")).rows[0];
    if (!apply) { await client.query('ROLLBACK'); return { applied: false, migration: name, before }; }
    await client.query(fs.readFileSync(path.join(root, 'supabase/migrations', name), 'utf8'));
    const present = (await client.query("SELECT table_name FROM information_schema.tables WHERE table_schema='public' AND table_name = ANY($1)", [TABLES])).rows.map(r => r.table_name);
    for (const table of TABLES) if (!present.includes(table)) throw new Error(`${table} missing after migration`);
    await client.query('CREATE TABLE IF NOT EXISTS public.schema_migrations (name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())');
    await client.query('INSERT INTO public.schema_migrations (name) VALUES ($1) ON CONFLICT (name) DO NOTHING', [name]);
    await client.query('COMMIT');
    return { applied: true, migration: name, before, tables: present };
  } catch (err) { await client.query('ROLLBACK'); throw err; }
  finally { client.release(); }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { console.log(JSON.stringify(await applyGuidanceHistoryMigration(pool, { apply: process.argv.includes('--apply') }), null, 2)); }
  catch (err) { console.error(`[GUIDANCE HISTORY MIGRATION] ${err.message}`); process.exitCode = 1; }
  finally { await pool.end(); }
}
