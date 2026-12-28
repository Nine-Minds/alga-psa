import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import { knex, type Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { getEmailProviders } from '@alga-psa/integrations/actions/email-actions/emailProviderActions';
import { createTestDbConnection } from '../../../test-utils/dbConfig';

const auth = vi.hoisted(() => ({
  db: null as Knex | null,
  tenant: '',
  hasPermission: vi.fn(),
  getTenantSecret: vi.fn<(tenant: string, key: string) => Promise<string | undefined>>(),
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (action: (user: { user_type: string }, context: { tenant: string }) => unknown) =>
    () => action({ user_type: 'internal' }, { tenant: auth.tenant }),
}));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: auth.hasPermission }));
vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...await importOriginal<typeof import('@alga-psa/db')>(),
  createTenantKnex: async () => ({ knex: auth.db }),
}));
vi.mock('@alga-psa/core/secrets', async (importOriginal) => ({
  ...await importOriginal<typeof import('@alga-psa/core/secrets')>(),
  getSecretProviderInstance: async () => ({
    getTenantSecret: auth.getTenantSecret,
    getAppSecret: async () => undefined,
  }),
}));
vi.mock('@alga-psa/integrations/actions/integrations/microsoftActions', () => ({
  getMicrosoftEmailSetupMetadataInternal: vi.fn(),
}));

const vendorTables = {
  google: 'google_email_provider_config',
  microsoft: 'microsoft_email_provider_config',
  imap: 'imap_email_provider_config',
};
const baseTable = 'email_providers';
const providerTables = [baseTable, ...Object.values(vendorTables)];
type Vendor = keyof typeof vendorTables;
type ProviderFixture = {
  id: string;
  name: string;
  vendor: Vendor;
  config: Record<string, unknown> | null;
  active?: boolean;
};
type ProviderQuery = { sql: string; __knexQueryUid: string };

const issuer = 'https://issuer.example.test/token';
const sentinel = 'provider-test-secret-';
const createdAt = new Date('2026-06-01T00:00:00.000Z');
const generation = randomUUID();

const google = (filters: string[] | null) => ({
  client_id: 'google-client',
  client_secret: sentinel + 'google-client',
  project_id: 'watch-project',
  redirect_uri: 'https://app.example.test/google',
  label_filters: filters && JSON.stringify(filters),
  history_id: 'watch-history',
  watch_expiration: createdAt,
});
const microsoft = (filters: string[] | null) => ({
  client_id: 'microsoft-client',
  client_secret: sentinel + 'microsoft-client',
  tenant_id: 'directory',
  redirect_uri: 'https://app.example.test/microsoft',
  folder_filters: filters && JSON.stringify(filters),
  delivery_mode: 'webhook',
  webhook_subscription_id: 'subscription',
  webhook_verification_token: sentinel + 'webhook',
  webhook_expires_at: createdAt,
  webhook_silent_runs: 2,
});
const imap = (filters: string[] | null) => ({
  host: 'imap.example.test',
  port: 993,
  auth_type: 'oauth2',
  username: 'support@example.test',
  oauth_token_url: issuer,
  oauth_credentials_token_url: issuer,
  oauth_client_secret: sentinel + 'imap-client',
  folder_filters: filters && JSON.stringify(filters),
  trusted_authserv_ids: JSON.stringify(['mx.example.test']),
});

const sharedId = randomUUID();
const storedId = randomUUID();
const absentId = randomUUID();
const mismatchedId = randomUUID();
const legacyId = randomUUID();
const eligibleKeys = [
  `imap_refresh_token_${legacyId}`,
  `imap_refresh_token_${absentId}`,
  `imap_refresh_token_${storedId}_${generation}`,
];
const mixed: ProviderFixture[] = [
  { id: sharedId, name: 'Google default', vendor: 'google', config: google(null) },
  { id: randomUUID(), name: 'Microsoft default', vendor: 'microsoft', config: microsoft(null), active: false },
  { id: storedId, name: 'IMAP stored', vendor: 'imap', config: { ...imap(null), credential_generation: generation } },
  { id: randomUUID(), name: 'Google missing', vendor: 'google', config: null },
  { id: randomUUID(), name: 'Microsoft filtered', vendor: 'microsoft', config: microsoft(['Archive']) },
  { id: mismatchedId, name: 'IMAP mismatch', vendor: 'imap', config: {
    ...imap(['INBOX']), oauth_credentials_token_url: 'https://other.example.test/token',
    access_token: sentinel + 'wrong-issuer',
  } },
  { id: randomUUID(), name: 'Google filtered', vendor: 'google', config: google(['IMPORTANT']), active: false },
  { id: absentId, name: 'IMAP absent', vendor: 'imap', config: imap(['Updates']) },
  { id: legacyId, name: 'IMAP legacy', vendor: 'imap', config: {
    ...imap(null), refresh_token: sentinel + 'legacy',
  } },
];

function providerTable({ sql }: ProviderQuery) {
  return providerTables.find((table) => sql.includes(`from "${table}"`));
}

async function measure(db: Knex, failTable?: string) {
  const started: string[] = [];
  const completed: string[] = [];
  const failed: string[] = [];
  const pending = new Map<string, string>();
  let peak = 0;
  const onStart = (query: ProviderQuery) => {
    const table = providerTable(query);
    if (!table) return;
    started.push(table);
    pending.set(query.__knexQueryUid, table);
    peak = Math.max(peak, pending.size);
  };
  const finish = (query: ProviderQuery, outcomes: string[]) => {
    const table = pending.get(query.__knexQueryUid);
    if (table) outcomes.push(table);
    pending.delete(query.__knexQueryUid);
  };
  const onSuccess = (_result: unknown, query: ProviderQuery) => finish(query, completed);
  const onError = (_error: unknown, query: ProviderQuery) => finish(query, failed);
  const execute = db.client._query.bind(db.client);
  const delay = vi.spyOn(db.client, '_query').mockImplementation((connection, value) => {
    const query = value as ProviderQuery;
    const table = providerTable(query);
    if (failTable && table === failTable) {
      return execute(connection, { ...query, sql: query.sql.replace(`from "${table}"`, 'from "missing_provider_fixture"') });
    }
    // Delay actual PostgreSQL execution, so overlap requires multiple acquired pool connections.
    if (table && table !== baseTable) {
      return execute(connection, {
        ...query,
        sql: `select result.* from pg_sleep(0.02) cross join (${query.sql}) as result`,
      });
    }
    return execute(connection, query);
  });
  db.on('query', onStart);
  db.on('query-response', onSuccess);
  db.on('query-error', onError);
  try {
    const result = await getEmailProviders();
    expect(pending.size).toBe(0);
    return { result, started, completed, failed, peak };
  } finally {
    delay.mockRestore();
    db.off('query', onStart);
    db.off('query-response', onSuccess);
    db.off('query-error', onError);
  }
}

describe('getEmailProviders on migrated PostgreSQL', () => {
  const tenants = { empty: randomUUID(), single: randomUUID(), two: randomUUID(), mixed: randomUUID(), large: randomUUID() };
  let fixtureDb: Knex;
  let actionDb: Knex;
  let secretInFlight = 0;
  let secretPeak = 0;

  async function seed(tenant: string, providers: ProviderFixture[]) {
    const db = tenantDb(fixtureDb, tenant);
    await db.unscoped('tenants', 'Create isolated email provider settings test tenant').insert({
      tenant, client_name: 'Email provider settings test', email: `${tenant}@example.test`,
    });
    if (providers.length === 0) return;
    await db.table(baseTable).insert(providers.map((provider, index) => ({
      id: provider.id,
      tenant,
      provider_name: provider.name,
      provider_type: provider.vendor,
      mailbox: `provider-${index}@example.test`,
      is_active: provider.active ?? true,
      status: 'connected',
      created_at: new Date(createdAt.getTime() + index * 60_000),
      updated_at: createdAt,
    })));
    for (const [vendor, table] of Object.entries(vendorTables)) {
      const rows = providers.filter((provider) => provider.vendor === vendor && provider.config).map((provider) => ({
        ...provider.config, tenant, email_provider_id: provider.id, created_at: createdAt, updated_at: createdAt,
      }));
      if (rows.length) await db.table(table).insert(rows);
    }
  }

  beforeAll(async () => {
    fixtureDb = await createTestDbConnection({ recreate: false });
    actionDb = knex({ client: 'pg', connection: fixtureDb.client.config.connection, pool: { min: 0, max: 4 } });
    auth.db = actionDb;
    await seed(tenants.empty, []);
    await seed(tenants.single, [{
      id: sharedId, name: 'Other tenant', vendor: 'google',
      config: { ...google(['OTHER']), client_id: 'other-tenant-client' },
    }]);
    await seed(tenants.two, mixed.slice(0, 2));
    await seed(tenants.mixed, mixed);
    const vendors = Object.keys(vendorTables) as Vendor[];
    const configs = [google(null), microsoft(null), { ...imap(null), oauth_credentials_token_url: null }];
    await seed(tenants.large, Array.from({ length: 120 }, (_, index) => ({
      id: randomUUID(), name: `Large provider ${index}`, vendor: vendors[index % 3], config: configs[index % 3],
    })));
  }, 120_000);

  afterAll(async () => {
    try {
      if (fixtureDb) {
        for (const tenant of Object.values(tenants)) {
          const db = tenantDb(fixtureDb, tenant);
          for (const table of [...Object.values(vendorTables), baseTable]) await db.table(table).delete();
          await db.unscoped('tenants', 'Remove isolated email provider settings test tenant').where({ tenant }).delete();
        }
      }
    } finally {
      await Promise.all([actionDb?.destroy(), fixtureDb?.destroy()]);
    }
  });

  beforeEach(() => {
    auth.tenant = tenants.mixed;
    auth.hasPermission.mockReset().mockResolvedValue(true);
    secretPeak = 0;
    auth.getTenantSecret.mockReset().mockImplementation(async (_tenant, key) => {
      secretPeak = Math.max(secretPeak, ++secretInFlight);
      try {
        await setTimeout(15);
        return key === eligibleKeys[2] ? sentinel + 'stored' : undefined;
      } finally {
        secretInFlight--;
      }
    });
  });

  it.each([
    ['empty', 0, 1],
    ['single', 1, 2],
    ['two', 2, 3],
    ['mixed', mixed.length, 4],
    ['large', 120, 4],
  ] as const)('preserves ordered results within the query budget for %s', async (fixture, count, budget) => {
    auth.tenant = tenants[fixture];
    const { result, started, completed, failed, peak } = await measure(actionDb);
    expect(result.providers).toHaveLength(count);
    expect(started).toHaveLength(budget);
    expect(completed).toStrictEqual(started);
    expect(failed).toStrictEqual([]);
    expect(peak).toBe(1);
    expect(result.providers.every((provider) => provider.tenant === auth.tenant)).toBe(true);
    expect(JSON.stringify(result)).not.toContain(sentinel);
    if (fixture === 'single') {
      expect(result.providers[0].googleConfig).toMatchObject({ client_id: 'other-tenant-client', label_filters: ['OTHER'] });
    }
    if (fixture !== 'mixed') return;

    expect(result.providers.map((provider) => provider.id)).toEqual(mixed.map(({ id }) => id).reverse());
    const byName = Object.fromEntries(result.providers.map((provider) => [provider.providerName, provider]));
    expect(byName['Google missing']).toMatchObject({ googleConfig: undefined, microsoftConfig: undefined, imapConfig: undefined });
    expect(JSON.parse(JSON.stringify(byName['Google missing']))).not.toHaveProperty('googleConfig');
    expect(byName['Google default'].googleConfig).toMatchObject({
      client_id: 'google-client', label_filters: [], history_id: 'watch-history', watch_expiration: createdAt,
    });
    expect(byName['Google filtered'].isActive).toBe(false);
    expect(byName['Google filtered'].googleConfig?.label_filters).toEqual(['IMPORTANT']);
    expect(byName['Microsoft default'].microsoftConfig?.folder_filters).toEqual([]);
    expect(byName['Microsoft filtered'].microsoftConfig).toMatchObject({
      folder_filters: ['Archive'], delivery_mode: 'webhook', webhook_subscription_id: 'subscription',
      webhook_expires_at: createdAt, webhook_silent_runs: 2,
    });
    expect(byName['IMAP stored'].imapConfig).toMatchObject({
      folder_filters: [], trusted_authserv_ids: ['mx.example.test'],
      oauth_authorization_status: 'connected', has_refresh_token: true,
    });
    expect(byName['IMAP mismatch'].imapConfig).toMatchObject({
      folder_filters: ['INBOX'], oauth_authorization_status: 'reauthorization_required',
    });
    expect(byName['IMAP absent'].imapConfig).toMatchObject({
      folder_filters: ['Updates'], oauth_authorization_status: 'not_connected', has_refresh_token: false,
    });
    expect(byName['IMAP legacy'].imapConfig).toMatchObject({
      oauth_authorization_status: 'connected', has_refresh_token: true,
    });
    expect(auth.getTenantSecret.mock.calls).toStrictEqual(eligibleKeys.map((key) => [auth.tenant, key]));
    expect(secretPeak).toBe(1);
  });

  it.each([baseTable, vendorTables.microsoft])('fails the whole list if %s cannot be read', async (table) => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const { result, completed, failed, peak } = await measure(actionDb, table);
      expect(result).toStrictEqual({ providers: [] });
      expect(completed).toStrictEqual(table === baseTable ? [] : [baseTable, vendorTables.google]);
      expect(failed).toStrictEqual([table]);
      expect(peak).toBe(1);
      expect(log).toHaveBeenCalledExactlyOnceWith('Failed to load email providers:', expect.objectContaining({ code: '42P01' }));
      expect(auth.getTenantSecret).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });

  it('fails the whole list if an eligible secret lookup rejects after SQL succeeds', async () => {
    const error = new Error('Secret fixture unavailable');
    auth.getTenantSecret.mockRejectedValueOnce(error);
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const { result, completed, failed } = await measure(actionDb);
      expect(result).toStrictEqual({ providers: [] });
      expect(completed).toHaveLength(4);
      expect(failed).toStrictEqual([]);
      expect(log).toHaveBeenCalledExactlyOnceWith('Failed to load email providers:', error);
      expect(auth.getTenantSecret).toHaveBeenCalledExactlyOnceWith(auth.tenant, eligibleKeys[0]);
    } finally {
      log.mockRestore();
    }
  });

  it('preserves the exact denial response without reading any provider data', async () => {
    auth.hasPermission.mockResolvedValue(false);
    const { result, started, peak } = await measure(actionDb);
    expect(result).toStrictEqual({ providers: [], error: 'Permission denied: Cannot view email providers' });
    expect(started).toStrictEqual([]);
    expect(peak).toBe(0);
    expect(auth.getTenantSecret).not.toHaveBeenCalled();
  });
});
