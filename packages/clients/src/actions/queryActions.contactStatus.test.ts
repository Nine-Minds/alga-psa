import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import knexFactory from 'knex';

vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: any) => (...args: any[]) =>
    fn({ user_id: 'user-1', user_type: 'internal' }, { tenant: reader.tenant }, ...args),
}));
vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...await importOriginal<typeof import('@alga-psa/db')>(),
  createTenantKnex: async () => ({ knex: db }),
  withTransaction: (_db: unknown, fn: any) => fn(db),
}));
const reader = vi.hoisted(() => ({
  tenant: 'tenant-1',
  hasPermission: vi.fn(),
}));

vi.mock('../lib/authHelpers', () => ({ hasPermissionAsync: reader.hasPermission }));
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
const contact = { contact_name_id: 'directory-contact', client_id: 'allowed-client', full_name: 'Directory contact' };
const client = { client_id: 'allowed-client', client_name: 'Directory client' };
let directoryRows = false;
vi.spyOn(db.client, 'acquireConnection').mockResolvedValue({});
vi.spyOn(db.client, 'releaseConnection').mockResolvedValue(undefined);
vi.spyOn(db.client, 'query').mockImplementation(async (_connection, query: any) => {
  queries.push({ sql: query.sql, bindings: query.bindings });
  let rows: object[] = [];
  if (query.bindings.includes('tenant-1')) {
    if (query.sql.includes('from "clients"')) rows = [client];
    if (directoryRows && query.sql.includes('from "contacts"')) rows = [contact];
  }
  return {
    ...query,
    response: { command: 'SELECT', rows },
  };
});

const { getAllContacts, getContactsByClient } = await import('./queryActions');

beforeEach(() => {
  queries.length = 0;
  directoryRows = false;
  reader.tenant = 'tenant-1';
  reader.hasPermission.mockReset().mockResolvedValue(true);
});
afterAll(async () => { await db.destroy(); });

describe('getContactsByClient activity filter', () => {
  it.each([undefined, 'active', 'inactive', 'all'] as const)(
    'keeps tenant/client narrowing and treats NULL as active for status %s',
    async (status) => {
      await getContactsByClient('allowed-client', status);
      const contactQuery = queries.find(({ sql }) => sql.includes('from "contacts"'))!;
      expect(contactQuery).toBeDefined();
      expect(contactQuery.sql).toContain('"contacts"."tenant" = ?');
      expect(contactQuery.sql).toContain('"contacts"."client_id" = ?');
      expect(contactQuery.sql).toContain('"clients"."tenant" = "contacts"."tenant"');
      if (status === 'all') {
        expect(contactQuery.sql).not.toContain('is_inactive');
        expect(contactQuery.bindings).toEqual(['tenant-1', 'allowed-client', 'allowed-client']);
      } else {
        // COALESCE gives both legacy NULL and false the active classification;
        // true remains inactive. Keep it ANDed with the caller's narrowing.
        expect(contactQuery.sql).toContain('coalesce(contacts.is_inactive, false) = ? and "contacts"."client_id" = ?');
        expect(contactQuery.bindings).toEqual(['tenant-1', 'allowed-client', status === 'inactive', 'allowed-client']);
      }
    },
  );
});

describe('Projects contact filter directory response', () => {
  it('serializes contact/client pairs using contact read scope and no project selection', async () => {
    directoryRows = true;
    const result = JSON.parse(JSON.stringify(await getAllContacts('all')));
    expect(result).toEqual([{
      ...contact,
      client_name: client.client_name,
      avatarUrl: null,
      client_logo_url: null,
    }]);
    expect(reader.hasPermission).toHaveBeenCalledWith(
      expect.objectContaining({ user_id: 'user-1' }), 'contact', 'read', undefined,
    );
    expect(queries).toHaveLength(2);
    expect(queries[0]).toMatchObject({
      sql: expect.stringContaining('from "contacts" where "contacts"."tenant" = ? and "contacts"."client_id" = ?'),
      bindings: ['tenant-1', 'allowed-client'],
    });
    expect(queries[1]).toMatchObject({
      sql: expect.stringContaining('from "clients" where "clients"."tenant" = ? and "client_id" in (?)'),
      bindings: ['tenant-1', contact.client_id],
    });
  });

  it('returns no foreign contacts or client enrichment', async () => {
    directoryRows = true;
    reader.tenant = 'other-tenant';
    expect(JSON.stringify(await getAllContacts('all'))).toBe('[]');
    expect(queries).toHaveLength(1);
    expect(queries[0].bindings).toEqual(['other-tenant', 'allowed-client']);
  });

  it('checks contact permission before querying the directory', async () => {
    reader.hasPermission.mockResolvedValue(false);
    await expect(getAllContacts('all')).rejects.toThrow('Permission denied: Cannot read contacts');
    expect(queries).toEqual([]);
  });
});
