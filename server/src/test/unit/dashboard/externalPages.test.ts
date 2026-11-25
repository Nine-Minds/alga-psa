import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dashboardExternalPagesSchema, readDashboardExternalPages } from '@/lib/dashboard/externalPages';
const h = vi.hoisted(() => ({ stored: undefined as unknown, reads: [] as unknown[], writes: [] as any[] }));
vi.mock('@alga-psa/auth', () => ({ withAuth: (handler: any) => (...args: unknown[]) => handler({ user_id: 'signed-in-user' }, { tenant: 'tenant-a' }, ...args) }));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: {} }),
  tenantDb: (_knex: unknown, tenant: string) => ({ table: (table: string) => ({
    where: (where: unknown) => { h.reads.push({ tenant, table, where }); return { first: async () => ({ setting_value: h.stored }) }; },
    insert: (row: unknown) => { h.writes.push({ tenant, table, row }); return { onConflict: () => ({ merge: async () => undefined }) }; },
  }) }),
}));
import { getDashboardExternalPages, saveDashboardExternalPages } from '@/lib/actions/dashboardExternalPagesActions';
const page = { id: '11111111-1111-4111-8111-111111111111', title: 'Backup status', url: 'https://backup.example.test/dashboard', height: 600 };
beforeEach(() => { h.stored = undefined; h.reads = []; h.writes = []; });
describe('personal dashboard pages', () => {
  it.each(['http://example.test', 'javascript:alert(1)', 'data:text/html,test', 'https://user:password@example.test', '//example.test'])('rejects unsafe URL %s before storing', async url => {
    expect(await saveDashboardExternalPages([{ ...page, url }])).toMatchObject({ success: false });
    expect(h.writes).toEqual([]);
  });
  it('allows HTTPS console URLs, including non-default ports', () => {
    expect(dashboardExternalPagesSchema.parse([{ ...page, url: ' https://backup.example.test:1280/ ' }])[0].url).toBe('https://backup.example.test:1280/');
  });
  it('limits page count, prevents duplicate IDs, and rejects injected ownership fields', () => {
    expect(dashboardExternalPagesSchema.safeParse(Array(6).fill(page)).success).toBe(false);
    expect(dashboardExternalPagesSchema.safeParse([page, page]).success).toBe(false);
    expect(dashboardExternalPagesSchema.safeParse([{ ...page, tenant: 'other-tenant' }]).success).toBe(false);
  });
  it('stores preferences only for the authenticated user and tenant', async () => {
    expect(await saveDashboardExternalPages([page])).toEqual({ success: true, pages: [page] });
    expect(h.writes[0]).toMatchObject({ tenant: 'tenant-a', table: 'user_preferences', row: {
      tenant: 'tenant-a', user_id: 'signed-in-user', setting_name: 'dashboardExternalPages', setting_value: JSON.stringify([page]),
    } });
  });
  it('loads only the authenticated user’s preferences and validates saved values', async () => {
    h.stored = JSON.stringify([page]);
    expect(await getDashboardExternalPages()).toEqual([page]);
    expect(h.reads).toEqual([{ tenant: 'tenant-a', table: 'user_preferences', where: { user_id: 'signed-in-user', setting_name: 'dashboardExternalPages' } }]);
    expect(readDashboardExternalPages('[invalid')).toEqual([]);
    expect(readDashboardExternalPages([{ ...page, url: 'javascript:alert(1)' }])).toEqual([]);
  });
});
