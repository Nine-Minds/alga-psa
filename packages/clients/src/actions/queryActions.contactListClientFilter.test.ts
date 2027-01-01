import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import knexFactory from 'knex';

vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: any) => (...args: any[]) =>
    fn({ user_id: 'user-1', user_type: 'internal' }, { tenant: 'tenant-1' }, ...args),
}));
vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...await importOriginal<typeof import('@alga-psa/db')>(),
  createTenantKnex: async () => ({ knex: db }),
  withTransaction: (_db: unknown, fn: any) => fn(db),
}));
vi.mock('../lib/authHelpers', () => ({ hasPermissionAsync: async () => true }));
vi.mock('@alga-psa/authorization/clientScopeAuthorization', () => ({
  createClientScopeContext: async () => ({
    narrowing: async (_resource: string, alias: string) => ({
      apply: (query: any) => query.where(`${alias}.client_id`, 'allowed-client'),
    }),
  }),
}));
vi.mock('@alga-psa/shared/models/contactModel', () => ({
  ContactModel: { hydrateContactsWithPhoneNumbers: async (rows: unknown[]) => rows },
}));
vi.mock('@alga-psa/formatting/avatarUtils', () => ({
  getContactAvatarUrlsBatch: async () => new Map(),
  getClientLogoUrlsBatch: async () => new Map(),
}));
vi.mock('../lib/listTagSeed', () => ({ loadListTagMappings: async () => [] }));
vi.mock('../lib/displayTags', () => ({
  attachDisplayTags: async (_db: unknown, _tenant: string, _user: unknown, _type: string, rows: unknown[]) => rows,
}));
vi.mock('../lib/contactLocations', () => ({
  attachContactLocations: async (_db: unknown, _tenant: string, rows: unknown[]) => rows,
}));

// Execute the action with real Knex/tenantDb query construction, intercepting
// only the driver: no database or shared infrastructure is needed.
const db = knexFactory({ client: 'pg' });
const queries: { sql: string; bindings: unknown[] }[] = [];
vi.spyOn(db.client, 'acquireConnection').mockResolvedValue({});
vi.spyOn(db.client, 'releaseConnection').mockResolvedValue(undefined);
vi.spyOn(db.client, 'query').mockImplementation(async (_connection, query: any) => {
  queries.push({ sql: query.sql, bindings: query.bindings });
  return {
    ...query,
    response: { command: 'SELECT', rows: [] },
  };
});

const { getContactsListPage, getContactListOutput } = await import('./queryActions');

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const base = { status: 'active' as const, sortBy: 'full_name', sortDirection: 'asc' as const };

const reads = {
  page: (clientIds?: string[]) => getContactsListPage({ ...base, clientIds, page: 1, pageSize: 10 }),
  output: (clientIds?: string[]) => getContactListOutput({ ...base, clientIds }),
};
const contactQuery = () => queries.find(({ sql }) => sql.includes('from "contacts"'))!;

beforeEach(() => { queries.length = 0; });
afterAll(async () => { await db.destroy(); });

describe.each(['page', 'output'] as const)('contact list client filter (%s read)', (mode) => {
  it('adds the clients to the tenant-scoped, scope-narrowed query', async () => {
    await reads[mode]([A, B, A]);
    const { sql, bindings } = contactQuery();
    expect(sql).toContain('"contacts"."tenant" = ?');
    expect(sql).toContain('"contacts"."client_id" = ?');
    expect(sql).toContain('"contacts"."client_id" in (?, ?)');
    expect(bindings).toEqual(['tenant-1', 'allowed-client', false, A, B]);
  });

  it('never binds an id that is not a uuid', async () => {
    await reads[mode](['not-a-uuid', A]);
    expect(contactQuery().sql).toContain('"contacts"."client_id" in (?)');
    expect(contactQuery().bindings).toEqual(['tenant-1', 'allowed-client', false, A]);
  });

  it('matches nothing, rather than everything, when no id is usable', async () => {
    await reads[mode](['not-a-uuid']);
    expect(contactQuery().sql).toContain('1 = ?');
    expect(contactQuery().bindings).toEqual(['tenant-1', 'allowed-client', false, 0]);
  });

  it.each([undefined, []])('adds no predicate for %j', async (clientIds) => {
    await reads[mode](clientIds);
    expect(contactQuery().sql).not.toContain('"client_id" in');
    expect(contactQuery().bindings).toEqual(['tenant-1', 'allowed-client', false]);
  });
});
