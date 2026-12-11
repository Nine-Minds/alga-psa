import { beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  roles: vi.fn(),
  user: { user_id: 'user-1', tenant: 'tenant-1', user_type: 'internal' } as any,
}));

vi.mock('@alga-psa/auth', () => ({
  getCurrentUser: vi.fn(),
  hasPermission: vi.fn(),
  // Counts every authenticated entry so a nested second pass would show.
  withAuth: (fn: any) => async (...args: any[]) => { mocks.auth(); return fn(mocks.user, { tenant: 'tenant-1' }, ...args); },
  withOptionalAuth: (fn: any) => async (...args: any[]) => { mocks.auth(); return fn(mocks.user, { tenant: 'tenant-1' }, ...args); },
}));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: {} }),
  withTransaction: (knex: unknown, fn: (trx: unknown) => unknown) => fn(knex),
  tenantDb: () => ({ table: () => ({}) }),
}));
vi.mock('@alga-psa/db/models/user', () => ({ default: { getUserRolesWithPermissions: mocks.roles } }));
vi.mock('@alga-psa/db/models/userPreferences', () => ({ default: {} }));
vi.mock('@alga-psa/core/logger', () => ({ default: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('react', async (orig) => ({ ...(await orig<typeof import('react')>()), cache: <T,>(fn: T) => fn }));

beforeEach(() => { mocks.auth.mockReset(); mocks.roles.mockReset(); });

it('reads the caller\'s permissions with one authentication pass, flattened and unique', async () => {
  mocks.roles.mockResolvedValue([
    { permissions: [{ resource: 'client', action: 'read' }, { resource: 'client', action: 'update' }] },
    { permissions: [{ resource: 'client', action: 'read' }] },
    { permissions: undefined },
  ]);
  const { getCurrentUserPermissions } = await import('../../../../packages/user-composition/src/actions/userQueryActions');
  const permissions = await getCurrentUserPermissions();
  expect(permissions.sort()).toEqual(['client:read', 'client:update']);
  expect(mocks.auth).toHaveBeenCalledTimes(1);
  expect(mocks.roles.mock.calls[0][1]).toBe('user-1');
});

it('keeps returning no permissions when the read fails', async () => {
  mocks.roles.mockRejectedValue(new Error('boom'));
  const { getCurrentUserPermissions } = await import('../../../../packages/user-composition/src/actions/userQueryActions');
  await expect(getCurrentUserPermissions()).resolves.toEqual([]);
});
