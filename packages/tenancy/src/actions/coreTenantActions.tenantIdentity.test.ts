import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  updates: [] as Array<{ table: string; payload: Record<string, unknown> }>,
  inserts: [] as Array<{ table: string; merge: string[] }>,
  revalidated: [] as string[],
}));

vi.mock('next/cache', () => ({
  revalidateTag: (tag: string) => {
    state.revalidated.push(tag);
  },
}));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: {}, tenant: 'tenant-a' }),
  withTransaction: async (_db: unknown, fn: (trx: unknown) => Promise<unknown>) =>
    fn({ fn: { now: () => 'now()' } }),
  tenantDb: () => ({
    table: (table: string) => {
      const query: any = {
        where: () => query,
        whereNull: () => query,
        update: (payload: Record<string, unknown>) => {
          state.updates.push({ table, payload });
          return Promise.resolve(1);
        },
        insert: () => query,
        onConflict: () => query,
        merge: (columns: string[]) => {
          state.inserts.push({ table, merge: columns });
          return Promise.resolve(1);
        },
      };
      return query;
    },
    tenantJoin: () => {},
  }),
}));
vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: any) => (...args: any[]) => fn({ user_id: 'user-a' }, { tenant: 'tenant-a' }, ...args),
  withOptionalAuth: (fn: any) => (...args: any[]) => fn({ user_id: 'user-a' }, { tenant: 'tenant-a' }, ...args),
}));

import { addClientToTenant, removeClientFromTenant, setDefaultClient } from './coreTenantActions';

describe('tenant company identity mutations', () => {
  beforeEach(() => {
    state.updates = [];
    state.inserts = [];
    state.revalidated = [];
  });

  it.each([
    ['setDefaultClient', () => setDefaultClient('client-a')],
    ['addClientToTenant', () => addClientToTenant('client-a')],
    ['removeClientFromTenant', () => removeClientFromTenant('client-a')],
  ])('drops the branding caches that answer who the MSP is (%s)', async (_label, run) => {
    await run();

    // The client portal's "Need help?" panel resolves from this company's
    // location, so assigning or reassigning it has to invalidate everything a
    // branding save invalidates — otherwise the portal keeps the old answer.
    expect(state.revalidated).toEqual(['tenant-branding', 'tenant-portal-config']);
  });

  it('clears the default flag when the company is soft-deleted', async () => {
    await removeClientFromTenant('client-a');

    expect(state.updates).toEqual([
      { table: 'tenant_companies', payload: { deleted_at: 'now()', is_default: false } },
    ]);
  });

  it('revives a soft-deleted company without restoring a default nobody chose', async () => {
    await addClientToTenant('client-a');

    expect(state.inserts).toEqual([{ table: 'tenant_companies', merge: ['deleted_at'] }]);
  });
});
