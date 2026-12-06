/** Applies the additive onboarding-progress columns migration; dry-run by default. */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pool } from '../db/pool.js';

const name = '20261206000000_onboarding_progress_and_provisional.sql';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const COLUMNS = [
  'xbrl_synced_at', 'xbrl_quarters', 'price_synced_at',
  'ownership_synced_at', 'ownership_quarters',
  'candidates_synced_at', 'candidates_count', 'stages'
];

export async function applyOnboardingProgressMigration(database, { apply = false } = {}) {
  const client = await database.connect();
  try {
    await client.query(apply ? 'BEGIN' : 'BEGIN READ ONLY');
    await client.query("SET LOCAL lock_timeout = '3s'");
    await client.query("SET LOCAL statement_timeout = '30s'");
    const { rows: beforeRows } = await client.query(
      `SELECT column_name FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'guidance_backfill_jobs' AND column_name = ANY($1)`,
      [COLUMNS]
    );
    const before = beforeRows.map((r) => r.column_name);
    if (!apply) {
      await client.query('ROLLBACK');
      return { applied: false, migration: name, existingColumns: before, missingColumns: COLUMNS.filter((c) => !before.includes(c)) };
    }
    await client.query(fs.readFileSync(path.join(root, 'supabase/migrations', name), 'utf8'));
    const { rows: afterRows } = await client.query(
      `SELECT column_name FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'guidance_backfill_jobs' AND column_name = ANY($1)`,
      [COLUMNS]
    );
    const present = afterRows.map((r) => r.column_name);
    for (const col of COLUMNS) {
      if (!present.includes(col)) throw new Error(`guidance_backfill_jobs.${col} missing after migration`);
    }
    await client.query('CREATE TABLE IF NOT EXISTS public.schema_migrations (name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())');
    await client.query('INSERT INTO public.schema_migrations (name) VALUES ($1) ON CONFLICT (name) DO NOTHING', [name]);
    await client.query('COMMIT');
    return { applied: true, migration: name, existingColumns: before, presentColumns: present };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    console.log(JSON.stringify(await applyOnboardingProgressMigration(pool, { apply: process.argv.includes('--apply') }), null, 2));
  } catch (err) {
    console.error(`[ONBOARDING MIGRATION] ${err.message}`);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}
