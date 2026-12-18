import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  user: { user_id: 'user-1', user_type: 'internal' } as Record<string, unknown>,
  hasPermission: vi.fn(),
  locationsRows: [] as Array<Record<string, unknown>>,
  contactRows: [] as Array<Record<string, unknown>>,
  tenantDbCalls: [] as Array<{ tenant: string; table: string }>,
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: (...args: any[]) => any) => (...args: any[]) =>
    fn(mocks.user, { tenant: 'tenant-a' }, ...args),
  hasPermission: (...args: unknown[]) => mocks.hasPermission(...args),
}));

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: vi.fn(async () => ({ knex: {} })),
  withTransaction: vi.fn(async (_knex: unknown, cb: (trx: unknown) => Promise<unknown>) => cb({})),
  tenantDb: (_trx: unknown, tenant: string) => ({
    table: (tableName: string) => {
      mocks.tenantDbCalls.push({ tenant, table: tableName });
      if (tableName === 'client_locations') {
        const builder: any = {
          where: () => builder,
          orderBy: () => builder,
          then: (resolve: (val: unknown) => void) => resolve(mocks.locationsRows),
        };
        return builder;
      }
      if (tableName === 'contact_locations as cl') {
        const builder: any = {
          where: () => builder,
          select: () => builder,
          orderBy: () => Promise.resolve(mocks.contactRows),
        };
        return builder;
      }
      throw new Error(`Unexpected table: ${tableName}`);
    },
    tenantJoin: vi.fn(),
  }),
}));

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

import { getClientLocationsWithContacts } from './clientLocationActions';

beforeEach(() => {
  vi.clearAllMocks();
  mocks.user = { user_id: 'user-1', user_type: 'internal' };
  mocks.tenantDbCalls = [];
  mocks.locationsRows = [
    { location_id: 'loc-1', client_id: 'client-1', location_name: 'HQ', is_active: true, is_default: true },
  ];
  mocks.contactRows = [
    { location_id: 'loc-1', contact_name_id: 'c-1', full_name: 'Alice Smith', is_primary: true },
  ];
  mocks.hasPermission.mockResolvedValue(true);
});

describe('getClientLocationsWithContacts', () => {
  it('returns tenant-scoped locations and grouped contacts in one transaction for MSP callers', async () => {
    const result = await getClientLocationsWithContacts('client-1');

    expect(result).toEqual({
      locations: mocks.locationsRows,
      contactsByLocation: {
        'loc-1': [{ contact_name_id: 'c-1', full_name: 'Alice Smith', is_primary: true }],
      },
    });
    expect(mocks.tenantDbCalls).toEqual([
      { tenant: 'tenant-a', table: 'client_locations' },
      { tenant: 'tenant-a', table: 'contact_locations as cl' },
    ]);
  });

  it('returns locations with empty contacts when caller lacks contact:read', async () => {
    mocks.hasPermission.mockImplementation(async (_user: unknown, resource: string) => resource === 'client');

    const result = await getClientLocationsWithContacts('client-1');

    expect(result).toEqual({
      locations: mocks.locationsRows,
      contactsByLocation: {},
    });
    expect(mocks.tenantDbCalls).toEqual([{ tenant: 'tenant-a', table: 'client_locations' }]);
  });

  it('refuses client-portal callers', async () => {
    mocks.user = { user_id: 'portal-1', user_type: 'client_user' };

    const result = await getClientLocationsWithContacts('client-1');

    expect(result).toHaveProperty('permissionError');
    expect(mocks.tenantDbCalls).toHaveLength(0);
  });
});
