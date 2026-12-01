import { describe, expect, it } from 'vitest';
import { DASHBOARD_READ_TABLES, lockdownStatements, rollbackSql } from '../scripts/lockdown-public-table-access.js';

const before = {
  tables: [{ name: 'stocks', rls: true }, { name: 'app_admin_users', rls: false }, { name: 'system_settings', rls: true }],
  policies: [{ tablename: 'stocks', policyname: 'Allow all', permissive: 'PERMISSIVE', roles: '{public}', cmd: 'ALL', qual: 'true', with_check: 'true' }],
  grants: [{ table_name: 'app_admin_users', grantee: 'anon', privilege_type: 'INSERT' }]
};

describe('public table access lockdown', () => {
  it('enables RLS everywhere, drops open policies, revokes all public access, re-grants SELECT only on dashboard tables', () => {
    const { sql, reads } = lockdownStatements(before);
    expect(reads).toEqual(['stocks']);
    expect(sql).toContain('ALTER TABLE public."app_admin_users" ENABLE ROW LEVEL SECURITY;');
    expect(sql).toContain('DROP POLICY IF EXISTS "Allow all" ON public."stocks";');
    expect(sql).toContain('REVOKE ALL ON ALL TABLES IN SCHEMA public FROM anon, authenticated;');
    expect(sql).toContain('GRANT SELECT ON public."stocks" TO anon, authenticated;');
    expect(sql.join('\n')).not.toMatch(/GRANT (INSERT|UPDATE|DELETE|ALL)/);
    expect(sql.join('\n')).not.toMatch(/app_admin_users" TO|system_settings" TO/);
    expect(sql.some(s => /ALTER DEFAULT PRIVILEGES .* REVOKE ALL ON TABLES/.test(s))).toBe(true);
  });

  it('the rollback restores the previous RLS flags, policies and grants exactly', () => {
    const sql = rollbackSql(before);
    expect(sql).toContain('ALTER TABLE public."app_admin_users" DISABLE ROW LEVEL SECURITY;');
    expect(sql).toContain('CREATE POLICY "Allow all" ON public."stocks" AS PERMISSIVE FOR ALL TO public USING (true) WITH CHECK (true);');
    expect(sql).toContain('GRANT INSERT ON public."app_admin_users" TO "anon";');
  });

  it('never leaves the admin users or settings tables readable', () => {
    for (const t of ['app_admin_users', 'system_settings', 'guidance_history_documents', 'management_guidance_claims']) expect(DASHBOARD_READ_TABLES).not.toContain(t);
  });
});
