/**
 * Closes the database to the Supabase publishable (anon) key except read-only access to the tables the dashboard reads.
 * Dry-run by default; --apply runs it in one transaction after saving a backup and a rollback script under scratch/.
 *
 * Why: until 2 Dec 2026 66 of 68 public tables were readable AND writable with the publishable key that ships in the
 * frontend bundle (42 without RLS, 24 with an "ALL using (true)" policy), including app_admin_users and system_settings.
 * The backend, scanner, workers and edge functions are unaffected: they use the database owner / service role, which
 * bypass RLS. After the dashboard moves to the authenticated backend API, DASHBOARD_READ_TABLES becomes empty.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pool } from '../db/pool.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const PUBLIC_ROLES = ['anon', 'authenticated'];
/** Tables the current dashboard reads directly with the publishable key (src/**: supabase.from(...)). Read-only from now on. */
export const DASHBOARD_READ_TABLES = ['stocks', 'quarterly_snapshots', 'management_promises', 'transcript_analysis', 'shareholding',
  'prompt_templates', 'management_commitments', 'financial_metrics', 'stock_tracking_profiles', 'prices', 'xbrl_metrics_quarterly',
  'transcripts', 'sector_indices', 'peer_comparison', 'insider_trades', 'financial_results', 'bulk_deals'];
const POLICY = 'dashboard_read_only';
const q = s => `"${String(s).replace(/"/g, '""')}"`;

async function snapshot(client) {
  const tables = (await client.query(`SELECT c.relname AS name, c.relrowsecurity AS rls FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='public' AND c.relkind='r' ORDER BY c.relname`)).rows;
  const policies = (await client.query(`SELECT tablename, policyname, permissive, roles, cmd, qual, with_check FROM pg_policies WHERE schemaname='public'`)).rows;
  const grants = (await client.query(`SELECT table_name, grantee, privilege_type FROM information_schema.role_table_grants
    WHERE table_schema='public' AND grantee = ANY($1)`, [PUBLIC_ROLES])).rows;
  return { tables, policies, grants };
}

/** SQL that restores the exact previous state (RLS flags, policies, grants). Kept next to the backup. */
export function rollbackSql(before) {
  const lines = ['BEGIN;'];
  for (const t of before.tables) {
    lines.push(`DROP POLICY IF EXISTS ${q(POLICY)} ON public.${q(t.name)};`);
    lines.push(`ALTER TABLE public.${q(t.name)} ${t.rls ? 'ENABLE' : 'DISABLE'} ROW LEVEL SECURITY;`);
  }
  for (const p of before.policies) {
    const roles = (Array.isArray(p.roles) ? p.roles : String(p.roles).replace(/[{}]/g, '').split(',')).map(r => (r === 'public' ? 'public' : q(r))).join(', ');
    lines.push(`CREATE POLICY ${q(p.policyname)} ON public.${q(p.tablename)} AS ${p.permissive} FOR ${p.cmd} TO ${roles}` +
      `${p.qual ? ` USING (${p.qual})` : ''}${p.with_check ? ` WITH CHECK (${p.with_check})` : ''};`);
  }
  for (const g of before.grants) lines.push(`GRANT ${g.privilege_type} ON public.${q(g.table_name)} TO ${q(g.grantee)};`);
  lines.push('COMMIT;');
  return lines.join('\n') + '\n';
}

export function lockdownStatements(before, readTables = DASHBOARD_READ_TABLES) {
  const names = new Set(before.tables.map(t => t.name));
  const reads = readTables.filter(t => names.has(t));
  const sql = [];
  for (const t of before.tables) sql.push(`ALTER TABLE public.${q(t.name)} ENABLE ROW LEVEL SECURITY;`);
  for (const p of before.policies) sql.push(`DROP POLICY IF EXISTS ${q(p.policyname)} ON public.${q(p.tablename)};`);
  sql.push(`REVOKE ALL ON ALL TABLES IN SCHEMA public FROM ${PUBLIC_ROLES.join(', ')};`);
  sql.push(`REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM ${PUBLIC_ROLES.join(', ')};`);
  for (const t of reads) {
    sql.push(`GRANT SELECT ON public.${q(t)} TO ${PUBLIC_ROLES.join(', ')};`);
    sql.push(`CREATE POLICY ${q(POLICY)} ON public.${q(t)} FOR SELECT TO ${PUBLIC_ROLES.join(', ')} USING (true);`);
  }
  // tables created later are not exposed by default any more
  sql.push(`ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM ${PUBLIC_ROLES.join(', ')};`);
  sql.push(`ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM ${PUBLIC_ROLES.join(', ')};`);
  return { sql, reads };
}

async function verify(client, reads) {
  const rows = (await client.query(`SELECT c.relname AS t, c.relrowsecurity AS rls,
      has_table_privilege('anon', c.oid, 'SELECT') s, has_table_privilege('anon', c.oid, 'INSERT') i,
      has_table_privilege('anon', c.oid, 'UPDATE') u, has_table_privilege('anon', c.oid, 'DELETE') d
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind='r'`)).rows;
  const problems = rows.filter(r => !r.rls || r.i || r.u || r.d || (r.s && !reads.includes(r.t)) || (!r.s && reads.includes(r.t)));
  return { tables: rows.length, problems: problems.map(r => r.t) };
}

export async function lockdownPublicTableAccess(database, { apply = false } = {}) {
  const client = await database.connect();
  try {
    await client.query(apply ? 'BEGIN' : 'BEGIN READ ONLY');
    await client.query("SET LOCAL lock_timeout = '5s'");
    await client.query("SET LOCAL statement_timeout = '60s'");
    const before = await snapshot(client);
    const { sql, reads } = lockdownStatements(before);
    if (!apply) { await client.query('ROLLBACK'); return { applied: false, tables: before.tables.length, readOnlyTables: reads, statements: sql.length }; }
    const dir = path.join(root, 'scratch', 'security');
    fs.mkdirSync(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    fs.writeFileSync(path.join(dir, `public-access-before-${stamp}.json`), JSON.stringify(before, null, 2));
    fs.writeFileSync(path.join(dir, `public-access-rollback-${stamp}.sql`), rollbackSql(before));
    for (const statement of sql) await client.query(statement);
    const check = await verify(client, reads);
    if (check.problems.length) throw new Error(`verification failed for: ${check.problems.join(', ')}`);
    await client.query('COMMIT');
    return { applied: true, tables: check.tables, readOnlyTables: reads, backup: `scratch/security/public-access-before-${stamp}.json`,
      rollback: `scratch/security/public-access-rollback-${stamp}.sql` };
  } catch (err) { await client.query('ROLLBACK').catch(() => {}); throw err; }
  finally { client.release(); }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { console.log(JSON.stringify(await lockdownPublicTableAccess(pool, { apply: process.argv.includes('--apply') }), null, 2)); }
  catch (err) { console.error(`[LOCKDOWN] ${err.message}`); process.exitCode = 1; }
  finally { await pool.end(); }
}
