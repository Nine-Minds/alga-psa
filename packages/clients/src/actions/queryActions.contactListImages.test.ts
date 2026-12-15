import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import knexFactory from 'knex';

vi.setConfig({ testTimeout: 20_000 });

const avatarBatch = vi.fn();
const logoBatch = vi.fn();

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
  createClientScopeContext: async () => ({ narrowing: async () => ({ apply: (query: any) => query }) }),
}));
vi.mock('@alga-psa/shared/models/contactModel', () => ({
  ContactModel: { hydrateContactsWithPhoneNumbers: async (rows: unknown[]) => rows },
}));
vi.mock('@alga-psa/formatting/avatarUtils', () => ({
  getContactAvatarUrlsBatch: (...args: unknown[]) => avatarBatch(...args),
  getClientLogoUrlsBatch: (...args: unknown[]) => logoBatch(...args),
}));
vi.mock('../lib/displayTags', () => ({
  attachDisplayTags: async (_db: unknown, _tenant: string, _user: unknown, _type: string, rows: unknown[]) => rows,
}));
vi.mock('../lib/contactLocations', () => ({
  attachContactLocations: async (_db: unknown, _tenant: string, rows: unknown[]) => rows,
}));
vi.mock('../lib/listTagSeed', () => ({ loadListTagMappings: async () => [], loadListTagPermissions: vi.fn() }));

const contactRows = [
  { contact_name_id: 'contact-1', full_name: 'Dorothy Gale', client_id: 'client-1', is_inactive: false },
  { contact_name_id: 'contact-2', full_name: 'Toto', client_id: null, is_inactive: false },
];

// Real Knex query construction with only the driver intercepted.
const db = knexFactory({ client: 'pg' });
vi.spyOn(db.client, 'acquireConnection').mockResolvedValue({});
vi.spyOn(db.client, 'releaseConnection').mockResolvedValue(undefined);
vi.spyOn(db.client, 'query').mockImplementation(async (_connection, query: any) => ({
  ...query,
  response: {
    command: 'SELECT',
    rows: query.sql.includes('from "contacts"') ? contactRows
      : query.sql.includes('from "clients"') ? [{ client_id: 'client-1', client_name: 'Emerald City' }] : [],
  },
}));

const { getContactsListPage } = await import('./queryActions');

beforeEach(() => {
  avatarBatch.mockReset().mockResolvedValue(new Map([['contact-1', '/api/documents/view/avatar-1']]));
  logoBatch.mockReset().mockResolvedValue(new Map([['client-1', 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=']]));
});
afterAll(async () => { await db.destroy(); });

describe('contacts list page images', () => {
  const query = { status: 'active' as const, sortBy: 'full_name', sortDirection: 'asc' as const, search: '', tags: [] as string[], page: 1, pageSize: 10 };

  it('carries each contact avatar and client logo URL, exactly as the batch helpers resolve them', async () => {
    const { contacts } = await getContactsListPage({ ...query });
    expect(contacts.find((c) => c.contact_name_id === 'contact-1')).toMatchObject({
      avatarUrl: '/api/documents/view/avatar-1',
      client_logo_url: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
    });
    expect(contacts.find((c) => c.contact_name_id === 'contact-2')).toMatchObject({ avatarUrl: null, client_logo_url: null });
  });

  it('resolves the URLs in one batch per kind for the page, not per row', async () => {
    await getContactsListPage({ ...query });
    expect(avatarBatch).toHaveBeenCalledTimes(1);
    expect(avatarBatch).toHaveBeenCalledWith(['contact-1', 'contact-2'], 'tenant-1');
    expect(logoBatch).toHaveBeenCalledTimes(1);
    expect(logoBatch).toHaveBeenCalledWith(['client-1'], 'tenant-1');
  });

  it('a failed image lookup leaves the rows (with initials) instead of failing the page', async () => {
    avatarBatch.mockRejectedValue(new Error('storage down'));
    logoBatch.mockRejectedValue(new Error('storage down'));
    const { contacts } = await getContactsListPage({ ...query });
    expect(contacts).toHaveLength(2);
    expect(contacts[0]).toMatchObject({ avatarUrl: null, client_logo_url: null });
  });
});
