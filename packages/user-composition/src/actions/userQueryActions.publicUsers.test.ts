import { beforeEach, describe, expect, it, vi } from 'vitest';

const getAllMock = vi.hoisted(() => vi.fn());
const permissionMock = vi.hoisted(() => vi.fn());
vi.mock('@alga-psa/db/models/user', () => ({ default: { getAll: getAllMock } }));
vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: (...args: any[]) => unknown) => (...args: unknown[]) =>
    fn({ user_id: 'admin', user_type: 'internal' }, { tenant: 'tenant-1' }, ...args),
  withOptionalAuth: (fn: (...args: any[]) => unknown) => fn,
  getCurrentUser: vi.fn(),
}));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: {} }),
  tenantDb: () => ({ table: () => ({}) }),
  withTransaction: async (_knex: unknown, callback: (trx: unknown) => unknown) => callback({}),
}));
vi.mock('../lib/permissions', () => ({ hasPermission: permissionMock }));

describe('getAllUsersBasic public response', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    permissionMock.mockResolvedValue(true);
  });

  it('returns picker identity fields and excludes authentication material', async () => {
    const canary = 'synthetic-drawer-credential-canary';
    getAllMock.mockResolvedValue([{
      user_id: 'u-1', username: 'alice', first_name: 'Alice', last_name: 'Example',
      email: 'alice@example.test', icon: 'avatar.png', tenant: 'tenant-1',
      user_type: 'internal', is_inactive: false, reports_to: 'u-2',
      hashed_password: canary, two_factor_secret: canary, recovery_codes: [canary],
      phone: canary, timezone: canary,
    }]);

    const { getAllUsersBasic } = await import('./userQueryActions');
    const response = await getAllUsersBasic();
    const serialized = JSON.stringify(response);

    expect(serialized).not.toContain(canary);
    expect(response).toEqual([{
      user_id: 'u-1', username: 'alice', first_name: 'Alice', last_name: 'Example',
      email: 'alice@example.test', icon: 'avatar.png', tenant: 'tenant-1',
      user_type: 'internal', is_inactive: false, reports_to: 'u-2',
    }]);
    expect(permissionMock).toHaveBeenCalledWith(expect.objectContaining({ user_id: 'admin' }), 'user', 'read', expect.anything());
  });
});
