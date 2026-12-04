import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  deniedPermissions: [] as string[], allowed: true, mapping: undefined as any, mappings: [] as any[],
  existing: undefined as any, secrets: {} as Record<string, string | null>,
  version: '2026-12-01 09:00:00.123456+00', updateCount: 1,
  writes: [] as any[], filters: [] as any[], locks: [] as unknown[][],
  tier: vi.fn(), query: vi.fn(), getSecret: vi.fn(), setSecret: vi.fn(),
  build: vi.fn(), discover: vi.fn(), sync: vi.fn(), move: vi.fn(),
}));

vi.mock('@alga-psa/auth', () => ({ withAuth: (handler: any) => handler }));
vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: async (_user: unknown, resource: string, operation: string) =>
    h.allowed && !h.deniedPermissions.includes(`${resource}:${operation}`),
}));
vi.mock('server/src/lib/tier-gating/assertTierAccess', () => ({ assertTierAccess: h.tier }));
vi.mock('@alga-psa/core/secrets', () => ({ getSecretProviderInstance: async () => ({ getTenantSecret: h.getSecret, setTenantSecret: h.setSecret }) }));
vi.mock('@alga-psa/shared/rmm/moveRmmOrganizationAssets', () => ({ moveRmmOrganizationAssets: h.move }));
// The client/asset-scope kernel is infrastructure; these tests cover this
// module's own hasPermission boundary, not the kernel's scope narrowing.
vi.mock('@alga-psa/authorization/clientScopeAuthorization', () => ({ createClientScopeContext: async () => ({ permits: async () => h.allowed }) }));
vi.mock('@alga-psa/authorization/assetReadAuthorization', () => ({
  createAssetReadContext: async () => ({}),
  isAssetClientReadAllowed: async () => h.allowed,
  isAssetClientActionAllowed: async () => h.allowed,
}));
vi.mock('../../../../lib/integrations/action1/service', () => ({
  ACTION1_PROVIDER: 'action1',
  buildAction1Client: h.build,
  discoverAction1Organizations: h.discover,
  runAction1DeviceSync: h.sync,
}));
vi.mock('@alga-psa/db', () => {
  const knex: any = { fn: { now: () => 'now' }, raw: (sql: string, bindings: unknown[]) => { h.locks.push(bindings); return sql; } };
  knex.transaction = async (fn: any) => fn(knex);
  return {
    createTenantKnex: async () => ({ knex }),
    tenantDb: (_knex: unknown, tenant: string) => ({
      table: (table: string) => {
        h.query(tenant, table);
        const query: any = {
          where: (filter: any) => { h.filters.push({ tenant, table, filter }); return query; },
          whereNotNull: () => query,
          forUpdate: () => query,
          orderBy: async () => h.mappings,
          // Chainable and awaitable: callers either await select() directly
          // or chain orderBy() after it.
          select: () => Object.assign(Promise.resolve(h.mappings), { orderBy: async () => h.mappings }),
          first: async () => (table === 'rmm_integrations' ? h.existing
            : table === 'rmm_organization_mappings' ? h.mapping
            : table === 'clients' ? { client_id: 'client-a' } : undefined),
          insert: (patch: any) => { h.writes.push({ tenant, table, patch }); return query; },
          update: async (patch: any) => {
            h.writes.push({ tenant, table, patch });
            // PostgreSQL compares the full timestamp, unlike the Date pg returns.
            if (table === 'rmm_integrations' && patch.is_active === true
              && !h.filters.some(entry => entry.filter.updated_at === h.version)) return 0;
            return h.updateCount;
          },
          onConflict: () => query,
          merge: async () => undefined,
        };
        return query;
      },
    }),
  };
});

import {
  disconnectAction1, getAction1Settings, saveAction1Configuration, syncAction1Devices,
  syncAction1Organizations, testAction1Connection, updateAction1Mapping,
} from '../../../../lib/actions/integrations/action1Actions';

const user = { user_id: 'actor' };
const context = { tenant: 'tenant-a' };
// withAuth is replaced with its authenticated callback for these tests.
const invoke = (action: unknown, ...args: unknown[]) => (action as any)(user, context, ...args);
const UUID_A = '11111111-1111-4111-8111-111111111111';
const UUID_B = '22222222-2222-4222-8222-222222222222';
const UUID_C = '33333333-3333-4333-8333-333333333333';

beforeEach(() => {
  vi.clearAllMocks();
  h.allowed = true; h.deniedPermissions = []; h.mapping = undefined; h.mappings = []; h.existing = undefined;
  h.updateCount = 1; h.writes = []; h.filters = []; h.locks = [];
  h.secrets = { action1_client_id: 'STORED-CLIENT-ID', action1_client_secret: 'STORED-CLIENT-SECRET' };
  h.getSecret.mockImplementation(async (_tenant: string, name: string) => h.secrets[name] ?? null);
  h.setSecret.mockImplementation(async (_tenant: string, name: string, value: string | null) => { h.secrets[name] = value; });
  h.build.mockResolvedValue({
    knex: { fn: { now: () => 'now' } },
    integration: { integration_id: 'integration-1', instance_url: 'https://app.action1.com', configuration_version: h.version },
    settings: { requestsPerMinute: 20 },
    client: { listOrganizations: async () => [{ id: 'org-1', name: 'Synthetic organization' }] },
  });
  h.sync.mockResolvedValue({ organizations: 1, devicesProcessed: 2, created: 1, updated: 1, skipped: 0, failed: 0, softwareSynced: 1, softwareFailed: 0, errors: [] });
  h.discover.mockResolvedValue(3);
});

describe('Action1 settings actions', () => {
  it.each([getAction1Settings, saveAction1Configuration, testAction1Connection, syncAction1Organizations,
    syncAction1Devices, updateAction1Mapping, disconnectAction1])('denies an unauthorized caller before any database, secret or API access', async action => {
    h.allowed = false;
    expect(await invoke(action)).toEqual({ success: false, error: 'Forbidden' });
    expect(h.query).not.toHaveBeenCalled();
    expect(h.getSecret).not.toHaveBeenCalled();
    expect(h.setSecret).not.toHaveBeenCalled();
    expect(h.build).not.toHaveBeenCalled();
    expect(h.discover).not.toHaveBeenCalled();
    expect(h.sync).not.toHaveBeenCalled();
    // The tier gate runs ahead of the permission check on every action.
    expect(h.tier).toHaveBeenCalled();
  });
  it.each([getAction1Settings, saveAction1Configuration, testAction1Connection, syncAction1Organizations,
    syncAction1Devices, updateAction1Mapping, disconnectAction1])('asserts the ADVANCED_ASSETS tier', async action => {
    h.tier.mockRejectedValueOnce(new Error('Tier required'));
    await expect(invoke(action)).rejects.toThrow('Tier required');
  });
  it('returns region and credential presence, never the credential values', async () => {
    h.existing = { integration_id: 'integration-1', instance_url: 'https://app.eu.action1.com', is_active: true };
    const result = await invoke(getAction1Settings);
    expect(result).toMatchObject({ success: true, data: { isActive: true, region: 'eu', hasClientId: true, hasClientSecret: true } });
    expect(JSON.stringify(result)).not.toMatch(/STORED-CLIENT-ID|STORED-CLIENT-SECRET/);
    expect(h.getSecret).toHaveBeenCalledWith('tenant-a', 'action1_client_id');
    expect(h.getSecret).toHaveBeenCalledWith('tenant-a', 'action1_client_secret');
  });
  it('reports a missing secret as absent', async () => {
    h.secrets.action1_client_secret = null;
    expect(await invoke(getAction1Settings)).toMatchObject({ data: { hasClientId: true, hasClientSecret: false, region: null } });
  });
});

describe('Action1 credential save', () => {
  it('stores both credentials under an advisory lock without making a request or activating anything', async () => {
    const result = await invoke(saveAction1Configuration, { region: 'eu', clientId: 'NEW-ID', clientSecret: 'NEW-SECRET' });
    expect(result.success).toBe(true);
    expect(h.locks).toContainEqual(['tenant-a:action1:configuration']);
    expect(h.setSecret).toHaveBeenCalledWith('tenant-a', 'action1_client_id', 'NEW-ID');
    expect(h.setSecret).toHaveBeenCalledWith('tenant-a', 'action1_client_secret', 'NEW-SECRET');
    const write = h.writes[0].patch;
    expect(write).toMatchObject({ tenant: 'tenant-a', provider: 'action1', instance_url: 'https://app.eu.action1.com', is_active: false });
    expect(JSON.parse(write.settings)).toMatchObject({ deviceSync: { enabled: false }, alertPolling: { enabled: false } });
    expect(JSON.stringify(h.writes)).not.toContain('NEW-SECRET');
    expect(h.build).not.toHaveBeenCalled();
    expect(h.sync).not.toHaveBeenCalled();
  });
  it('keeps the stored credentials when both fields are blank', async () => {
    expect((await invoke(saveAction1Configuration, { region: 'na', clientId: '', clientSecret: '' })).success).toBe(true);
    expect(h.setSecret).not.toHaveBeenCalled();
  });
  it.each([
    { region: 'mars' }, { region: '' }, { region: 'https://app.evil.example' },
  ])('refuses an unknown region before touching secrets: %s', async input => {
    expect(await invoke(saveAction1Configuration, { ...input, clientId: 'id', clientSecret: 'secret' })).toMatchObject({ success: false });
    expect(h.getSecret).not.toHaveBeenCalled();
    expect(h.setSecret).not.toHaveBeenCalled();
    expect(h.writes).toEqual([]);
  });
  it('refuses to change the region once an organization is mapped', async () => {
    h.existing = { integration_id: 'integration-1', instance_url: 'https://app.action1.com' };
    h.mapping = { mapping_id: 'mapping-1' };
    const result = await invoke(saveAction1Configuration, { region: 'eu', clientId: 'NEW-ID', clientSecret: 'NEW-SECRET' });
    expect(result).toMatchObject({ success: false, error: expect.stringContaining('region cannot change') });
    expect(h.writes.some(write => write.table === 'rmm_integrations')).toBe(false);
  });
  it('requires new credentials when the region changes before any mapping exists', async () => {
    h.existing = { integration_id: 'integration-1', instance_url: 'https://app.action1.com' };
    expect(await invoke(saveAction1Configuration, { region: 'eu' })).toMatchObject({
      success: false, error: expect.stringContaining('Enter a new client ID and secret'),
    });
  });
  it('restores the previous credentials when the save fails', async () => {
    h.existing = { integration_id: 'integration-1', instance_url: 'https://app.action1.com' };
    h.mapping = { mapping_id: 'mapping-1' };
    await invoke(saveAction1Configuration, { region: 'eu', clientId: 'NEW-ID', clientSecret: 'NEW-SECRET' });
    expect(h.secrets).toMatchObject({ action1_client_id: 'STORED-CLIENT-ID', action1_client_secret: 'STORED-CLIENT-SECRET' });
  });
  it.each(['has space', 'tab\tseparated', 'ümlaut'])('rejects an unusable credential value %s', async value => {
    expect(await invoke(saveAction1Configuration, { region: 'na', clientId: value, clientSecret: value }))
      .toMatchObject({ success: false, error: expect.stringContaining('valid Action1') });
  });
});

describe('Action1 connection test', () => {
  it('activates an unchanged configuration with microsecond precision and enables no schedule', async () => {
    expect(await invoke(testAction1Connection)).toMatchObject({ success: true, data: { reachable: true } });
    expect(h.writes[0].patch).toEqual({ is_active: true, connected_at: 'now', updated_at: 'now' });
  });
  it('does not reactivate a configuration changed during the request', async () => {
    h.updateCount = 0;
    h.build.mockResolvedValue({
      knex: { fn: { now: () => 'now' } },
      integration: { integration_id: 'integration-1', instance_url: 'https://app.action1.com', configuration_version: 'stale' },
      settings: {}, client: { listOrganizations: async () => [] },
    });
    expect(await invoke(testAction1Connection)).toMatchObject({ success: false, error: expect.stringContaining('changed during') });
  });
  it('leaves the integration inactive when Action1 rejects the credentials', async () => {
    h.build.mockRejectedValue(Object.assign(new Error('Action1 rejected the client ID or secret.'), { name: 'Action1Error' }));
    expect(await invoke(testAction1Connection)).toMatchObject({ success: false });
    expect(h.writes).toEqual([]);
  });
  it('sanitizes an unexpected failure', async () => {
    h.build.mockRejectedValue(new Error('STORED-CLIENT-SECRET leaked through a stack'));
    expect(await invoke(testAction1Connection)).toEqual({ success: false, error: 'The Action1 operation failed. Please try again.' });
  });
});

describe('Action1 organization mapping and sync', () => {
  it('discovers organizations through the service', async () => {
    expect(await invoke(syncAction1Organizations)).toEqual({ success: true, data: { organizations: 3 } });
  });
  it('reports created, updated and failed counts from a manual sync', async () => {
    h.existing = { integration_id: 'integration-1' };
    h.mappings = [{ client_id: UUID_C }];
    expect(await invoke(syncAction1Devices)).toMatchObject({
      success: true, data: { created: 1, updated: 1, failed: 0, softwareSynced: 1, softwareFailed: 0 },
    });
  });
  it.each(['asset:create', 'asset:update'])('requires %s in addition to settings access for a manual sync', async permission => {
    h.existing = { integration_id: 'integration-1' };
    h.deniedPermissions = [permission];
    expect(await invoke(syncAction1Devices)).toMatchObject({ success: false, error: expect.stringContaining('Permission denied') });
    expect(h.sync).not.toHaveBeenCalled();
  });
  it('moves assets when a mapped organization is pointed at another client', async () => {
    h.existing = { integration_id: 'integration-1' };
    h.mapping = { mapping_id: UUID_A, client_id: UUID_B, external_organization_id: 'org-1' };
    const result = await invoke(updateAction1Mapping, { mappingId: UUID_A, clientId: UUID_C, assignByUser: true, expectedClientId: UUID_B });
    expect(result).toMatchObject({ success: true });
    expect(h.move).toHaveBeenCalledWith(expect.anything(), 'tenant-a', expect.objectContaining({
      integrationId: 'integration-1', provider: 'action1', externalOrganizationId: 'org-1', newClientId: UUID_C, actorUserId: 'actor',
    }));
  });
  it('does not overwrite a mapping changed while the new-client form was open', async () => {
    h.existing = { integration_id: 'integration-1' };
    h.mapping = { mapping_id: UUID_A, client_id: UUID_B };
    expect(await invoke(updateAction1Mapping, { mappingId: UUID_A, clientId: null, assignByUser: false, expectedClientId: null }))
      .toMatchObject({ success: false, error: expect.stringContaining('mapping changed') });
    expect(h.writes).toEqual([]);
    expect(h.move).not.toHaveBeenCalled();
  });
  it('requires asset update to move a mapped organization', async () => {
    h.deniedPermissions = ['asset:update'];
    h.existing = { integration_id: 'integration-1' };
    h.mapping = { mapping_id: UUID_A, client_id: UUID_B, external_organization_id: 'org-1' };
    expect(await invoke(updateAction1Mapping, { mappingId: UUID_A, clientId: UUID_C, assignByUser: false, expectedClientId: UUID_B }))
      .toMatchObject({ success: false, error: expect.stringContaining('Cannot move assets') });
    expect(h.move).not.toHaveBeenCalled();
  });
});

describe('Action1 disconnect', () => {
  it('removes both credentials and deactivates the integration without deleting assets', async () => {
    expect((await invoke(disconnectAction1)).success).toBe(true);
    expect(h.setSecret).toHaveBeenCalledWith('tenant-a', 'action1_client_id', null);
    expect(h.setSecret).toHaveBeenCalledWith('tenant-a', 'action1_client_secret', null);
    expect(h.writes).toEqual([{ tenant: 'tenant-a', table: 'rmm_integrations', patch: { is_active: false, connected_at: null, updated_at: 'now' } }]);
    expect(h.filters).toContainEqual({ tenant: 'tenant-a', table: 'rmm_integrations', filter: { provider: 'action1' } });
  });
});

it('keeps every query scoped to the acting tenant', async () => {
  h.existing = { integration_id: 'integration-1', instance_url: 'https://app.action1.com', is_active: true };
  h.mappings = [{ client_id: UUID_C }];
  await invoke(getAction1Settings);
  await invoke(syncAction1Devices);
  expect(h.query.mock.calls.length).toBeGreaterThan(2);
  expect(h.query.mock.calls.every(call => call[0] === 'tenant-a')).toBe(true);
});
