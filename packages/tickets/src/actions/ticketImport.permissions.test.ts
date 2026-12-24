// @vitest-environment node

/**
 * The reference-data loader that feeds the import dialog hands back the tenant's user directory, so it needs a
 * permission of its own. It also tells the dialog what the user may create from the file; the import itself checks
 * every row again (server/src/test/integration/recordsImport/ticketsRecordsImport.integration.test.ts).
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const hasPermissionMock = vi.hoisted(() => vi.fn());
const createTenantKnexMock = vi.hoisted(() => vi.fn());

vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: any) => (...args: any[]) =>
    fn({ user_id: 'user-1', user_type: 'internal', tenant: 'tenant-1' }, { tenant: 'tenant-1' }, ...args),
}));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: hasPermissionMock }));
vi.mock('@alga-psa/core', () => ({ unparseCSV: vi.fn(() => '') }));

/** Every chained call returns the query itself, and awaiting it yields no rows. */
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: createTenantKnexMock,
  withTransaction: async (_db: unknown, work: any) => work({}),
  tenantDb: () => ({
    table: () => {
      const query: any = { then: (resolve: any) => Promise.resolve([]).then(resolve) };
      for (const method of ['select', 'where', 'orderBy']) query[method] = () => query;
      return query;
    },
  }),
}));

import { getTicketImportReferenceData } from './ticketImportActions';

/** Allow every permission except the ones named, as `resource:action`. */
const allowAllExcept = (...denied: string[]) =>
  hasPermissionMock.mockImplementation(async (_user: any, resource: string, action: string) => !denied.includes(`${resource}:${action}`));

beforeEach(() => {
  vi.clearAllMocks();
  createTenantKnexMock.mockResolvedValue({ knex: {}, tenant: 'tenant-1' });
});

describe('getTicketImportReferenceData', () => {
  it('requires ticket:read before touching the database', async () => {
    allowAllExcept('ticket:read');
    await expect(getTicketImportReferenceData('board-1')).rejects.toThrow(/permission/i);
    expect(createTenantKnexMock).not.toHaveBeenCalled();
  });

  it.each([
    ['client:create', 'clients'],
    ['contact:create', 'contacts'],
    ['priority:create', 'priorities'],
    ['ticket_settings:update', 'ticketSettings'],
  ])('without %s it says that %s cannot be created', async (permission, flag) => {
    allowAllExcept(permission);
    const { canCreate } = await getTicketImportReferenceData('board-1');
    expect(canCreate).toEqual({ clients: true, contacts: true, priorities: true, ticketSettings: true, [flag]: false });
  });
});
