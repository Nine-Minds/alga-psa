import { parseCSV } from '@alga-psa/core/csvParser';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import knexFactory from 'knex';

vi.setConfig({ testTimeout: 30_000 });

const logoBatch = vi.fn();

vi.mock('@alga-psa/auth', async (importOriginal) => ({
  ...await importOriginal<typeof import('@alga-psa/auth')>(),
  withAuth: (fn: any) => (...args: any[]) =>
    fn({ user_id: 'user-1', user_type: 'internal' }, { tenant: 'tenant-1' }, ...args),
}));
vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...await importOriginal<typeof import('@alga-psa/db')>(),
  createTenantKnex: async () => ({ knex: db }),
  withTransaction: (_db: unknown, fn: any) => fn(db),
}));
vi.mock('../lib/authHelpers', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/authHelpers')>(),
  assertMspPermission: async () => undefined,
  hasPermissionAsync: async () => true,
  hasMspPermissions: async (_user: unknown, checks: unknown[]) => checks.map(() => true),
  hasMspPermissionForAction: async () => true,
}));
vi.mock('@alga-psa/authorization/clientScopeAuthorization', () => ({
  createClientScopeContext: async () => ({ narrowing: async () => ({ apply: (query: any) => query }) }),
}));
vi.mock('../lib/documentsHelpers', () => ({
  getClientLogoUrlAsync: vi.fn(),
  getClientWideLogoUrlAsync: vi.fn(),
  getClientLogoUrlsBatchAsync: (...args: unknown[]) => logoBatch(...args),
}));

vi.mock('@alga-psa/tags/actions', () => ({
  findTagsByEntityIds: async () => [],
  isTagActionError: () => false,
}));

const clientRows = [
  { client_id: 'svg-client', client_name: 'SVG', properties: null },
  { client_id: 'big-png-client', client_name: 'Big PNG', properties: { website: 'https://example.com' } },
  { client_id: 'legacy-client', client_name: 'Legacy', properties: { logo: 'data:image/png;base64,AAAA' } },
  { client_id: 'plain-client', client_name: 'No logo', properties: null },
];

// Real Knex query construction with only the driver intercepted.
const db = knexFactory({ client: 'pg' });
vi.spyOn(db.client, 'acquireConnection').mockResolvedValue({});
vi.spyOn(db.client, 'releaseConnection').mockResolvedValue(undefined);
vi.spyOn(db.client, 'query').mockImplementation(async (_connection, query: any) => ({
  ...query,
  response: { command: 'SELECT', rows: clientRows },
}));

const { getAllClientsPaginated, exportClientsToCSV } = await import('./clientActions');

beforeEach(() => {
  logoBatch.mockReset().mockResolvedValue(new Map([
    ['svg-client', '/api/documents/view/11111111-1111-4111-8111-111111111111?t=1'],
    ['big-png-client', '/api/documents/view/22222222-2222-4222-8222-222222222222?t=1'],
    ['legacy-client', 'data:image/png;base64,AAAA'],
  ]));
});
afterAll(async () => { await db.destroy(); });

describe('client list rows carry the real logo URL', () => {
  it('returns each logo URL as resolved by the batch helper (SVG, large PNG and legacy data-URI), and null without a logo', async () => {
    const { clients } = await getAllClientsPaginated({ page: 1, pageSize: 10 });
    const byId = new Map(clients.map((client) => [client.client_id, client]));
    expect(byId.get('svg-client')?.logoUrl).toBe('/api/documents/view/11111111-1111-4111-8111-111111111111?t=1');
    expect(byId.get('big-png-client')?.logoUrl).toBe('/api/documents/view/22222222-2222-4222-8222-222222222222?t=1');
    expect(byId.get('legacy-client')?.logoUrl).toBe('data:image/png;base64,AAAA');
    expect(byId.get('plain-client')?.logoUrl).toBeNull();
    // Legacy inline logos stay in the row's properties, as on main.
    expect(byId.get('legacy-client')?.properties).toEqual({ logo: 'data:image/png;base64,AAAA' });
  });

  it('resolves the whole page in a single batch call', async () => {
    await getAllClientsPaginated({ page: 1, pageSize: 10 });
    expect(logoBatch).toHaveBeenCalledTimes(1);
    expect(logoBatch).toHaveBeenCalledWith(['svg-client', 'big-png-client', 'legacy-client', 'plain-client'], 'tenant-1');
  });
});

it('neutralizes scoped database names in the client CSV download', async () => {
  const labels = ['=', '+', '-', '@', '\t', '\r'].map(prefix => `${prefix}Client, "North"`);
  const clients = labels.map((client_name, index) => ({ client_id: `client-${index}`, client_name }));
  await vi.mocked(db.client.query).withImplementation(async (_connection: unknown, query: { sql: string }) => ({
    ...query,
    response: { command: 'SELECT', rows: query.sql.includes('client_locations') ? [] : clients },
  }), async () => {
    const csv = await exportClientsToCSV(clients as Parameters<typeof exportClientsToCSV>[0]);
    expect(typeof csv).toBe('string');
    expect(parseCSV(String(csv), { header: true })).toEqual(
      labels.map(label => expect.objectContaining({ client_name: `'${label}` })),
    );
  });
});
