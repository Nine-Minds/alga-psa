import { beforeEach, describe, expect, it, vi } from 'vitest';

/** Rows are keyed `table:id`; a missing key is a record that does not exist in the tenant. */
const state = vi.hoisted(() => ({ rows: new Map<string, Record<string, unknown>>(), owners: new Map<string, string | null>() }));

vi.mock('@alga-psa/db', () => ({
  tenantDb: () => ({
    table: (table: string) => {
      const filters: Record<string, unknown> = {};
      let base = table;
      const query: any = {
        where: (column: string | Record<string, unknown>, value?: unknown) => {
          Object.assign(filters, typeof column === 'string' ? { [column]: value } : column);
          return query;
        },
        select: () => query,
        first: async () => {
          base = table.split(' ')[0];
          const id = filters.contract_id ?? filters['u.user_id'];
          return state.rows.get(`${base}:${String(id)}`);
        },
      };
      return query;
    },
    tenantJoin: () => undefined,
  }),
}));
vi.mock('../kernel', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../kernel')>();
  return {
    ...actual,
    clientResolvers: {
      ...actual.clientResolvers,
      has: actual.clientResolvers.has,
      resolveClient: async (_db: unknown, _tenant: string, _resolver: string, type: string, id: string) =>
        state.owners.get(`${type}:${id}`) ?? null,
    },
  };
});
vi.mock('../subject/tenantScope', () => ({
  probeTenantAuthorizationScope: async () => ({ publishedAssignments: false, resolverSubjects: false }),
}));

import { isDocumentAssociationCreateAllowed } from '../recordCreateAuthorization';

const conn = {} as never;
const portalUser = { user_id: 'portal', user_type: 'client', clientId: 'client-a' };
const allowed = (user: Record<string, unknown>, entityType: string, entityId: string) =>
  isDocumentAssociationCreateAllowed(conn, { tenant: 'tenant-1', user, targets: [{ entityType, entityId }] });

describe('isDocumentAssociationCreateAllowed for a client principal', () => {
  beforeEach(() => {
    state.rows = new Map([
      ['contracts:own', { owner_client_id: 'client-a' }],
      ['contracts:foreign', { owner_client_id: 'client-b' }],
      ['contracts:unowned', { owner_client_id: null }],
      ['users:database-user', { client_id: 'client-a' }],
    ]);
    state.owners = new Map([['client:client-a', 'client-a'], ['client:client-b', 'client-b'], ['ticket:ownerless', null]]);
  });

  it('allows the user\'s own client', async () => {
    expect(await allowed(portalUser, 'client', 'client-a')).toBe(true);
  });

  it.each([
    ['another client', 'client', 'client-b'],
    ['a missing record', 'client', 'nowhere'],
    ['a record with no client', 'ticket', 'ownerless'],
    ['a contract owned by another client', 'contract', 'foreign'],
    ['a missing contract', 'contract', 'nowhere'],
  ])('refuses %s', async (_label, entityType, entityId) => {
    expect(await allowed(portalUser, entityType, entityId)).toBe(false);
  });

  it.each(['own', 'unowned'])('allows the %s contract; an unset owner is left to the target check', async (contractId) => {
    expect(await allowed(portalUser, 'contract', contractId)).toBe(true);
  });

  it('refuses the whole set when any one target belongs to another client', async () => {
    expect(await isDocumentAssociationCreateAllowed(conn, {
      tenant: 'tenant-1',
      user: portalUser,
      targets: [{ entityType: 'client', entityId: 'client-a' }, { entityType: 'client', entityId: 'client-b' }],
    })).toBe(false);
  });

  it('leaves kinds with no client path alone', async () => {
    expect(await allowed(portalUser, 'document', 'parent')).toBe(true);
  });

  it('resolves the client of a user loaded without one, and refuses a user who resolves to none', async () => {
    const loaded = { user_id: 'database-user', user_type: 'client' };
    expect(await allowed(loaded, 'client', 'client-a')).toBe(true);
    expect(await allowed(loaded, 'client', 'client-b')).toBe(false);
    expect(await allowed({ user_id: 'inactive', user_type: 'client' }, 'client', 'client-a')).toBe(false);
  });

  it('still allows an internal user in a tenant with no bundles', async () => {
    expect(await allowed({ user_id: 'staff', user_type: 'internal' }, 'client', 'client-b')).toBe(true);
    expect(await allowed({ user_id: 'staff', user_type: 'internal' }, 'contract', 'nowhere')).toBe(true);
  });
});
