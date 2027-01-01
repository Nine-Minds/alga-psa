import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  deniedPermissions: [] as string[], allowed: true, scopeAllowed: true, mapping: undefined as any, mappings: [] as any[],
  existing: undefined as any, secrets: {} as Record<string, string | null>,
  version: '2026-12-01 09:00:00.123456+00', updateCount: 1,
  writes: [] as any[], filters: [] as any[], locks: [] as unknown[][],
  tier: vi.fn(), query: vi.fn(), getSecret: vi.fn(), setSecret: vi.fn(),
  build: vi.fn(), discover: vi.fn(), sync: vi.fn(), move: vi.fn(), reconcile: vi.fn(),
  clearClientCache: vi.fn(),
  registerFetcher: vi.fn(), reconcileAlerts: vi.fn(),
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (handler: any) => handler,
  getApiKeyUserOverride: () => undefined,
  hasPermission: async (_user: unknown, resource: string, operation: string) =>
    h.allowed && !h.deniedPermissions.includes(`${resource}:${operation}`),
}));
vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: async (_user: unknown, resource: string, operation: string) =>
    h.allowed && !h.deniedPermissions.includes(`${resource}:${operation}`),
}));
vi.mock('server/src/lib/tier-gating/assertTierAccess', () => ({ assertTierAccess: h.tier }));
vi.mock('@alga-psa/core/secrets', () => ({ getSecretProviderInstance: async () => ({ getTenantSecret: h.getSecret, setTenantSecret: h.setSecret }) }));
vi.mock('@alga-psa/shared/rmm/moveRmmOrganizationAssets', () => ({
  moveRmmOrganizationAssets: h.move,
  findRmmOrganizationAssetIds: async () => [],
}));
// The client/asset-scope kernel is infrastructure; these tests cover this
// module's own hasPermission boundary, not the kernel's scope narrowing.
vi.mock('@alga-psa/authorization/clientScopeAuthorization', () => ({ createClientScopeContext: async () => ({ permits: async () => h.allowed }) }));
vi.mock('@alga-psa/authorization/assetReadAuthorization', () => ({
  createAssetReadContext: async () => ({
    subject: {}, requestCache: {},
    authorizationKernel: { authorizeResource: async () => ({ allowed: h.allowed && h.scopeAllowed }) },
  }),
  isAssetActionAllowed: async () => h.allowed,
  isAssetClientReadAllowed: async () => h.allowed,
  isAssetClientActionAllowed: async () => h.allowed,
}));
// The schedule reconciler is the shared control loop; these tests only assert
// that the actions that change desired state ask it to converge.
vi.mock('@alga-psa/jobs/handlers/rmmAlertPollingHandlers', () => ({ reconcileRmmPollingSchedules: h.reconcile }));
vi.mock('server/src/lib/jobs/initializeJobRunner', () => ({ initializeJobRunner: async () => ({}) }));
// The shared condition pipeline has its own suite; here only the on-demand
// action's guards and the one cycle it asks for are under test.
vi.mock('@alga-psa/shared/rmm/alerts', () => ({
  registerRmmAlertFetcher: h.registerFetcher, runRmmAlertReconciliation: h.reconcileAlerts,
}));
vi.mock('@alga-psa/integrations/lib/rmm/alerts/pipelineDeps', () => ({ buildRmmAlertPipelineDeps: () => ({}) }));
vi.mock('../../../../lib/integrations/action1/alerts/reconciliationFetcher', () => ({ action1AlertFetcher: { fetchActiveAlerts: vi.fn() } }));
vi.mock('../../../../lib/integrations/action1/service', () => ({
  ACTION1_PROVIDER: 'action1',
  buildAction1Client: h.build,
  clearAction1ClientCache: h.clearClientCache,
  discoverAction1Organizations: h.discover,
  runAction1DeviceSync: h.sync,
}));
vi.mock('@alga-psa/db', () => {
  const knex: any = { fn: { now: () => 'now' }, raw: (sql: string, bindings: unknown[]) => { h.locks.push(bindings); return sql; } };
  knex.transaction = async (fn: any) => fn(knex);
  return {
    createTenantKnex: async () => ({ knex }),
    registerAfterCommit: vi.fn(),
    withTransaction: async (conn: any, cb: (tx: any) => Promise<any>) => conn.transaction(cb),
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
  runAction1AlertCheck, syncAction1Organizations, testAction1Connection, updateAction1AlertSettings,
  updateAction1Mapping,
} from '../../../../lib/actions/integrations/action1Actions';
import {
  ACTION1_INLINE_SOFTWARE_LIMIT, ACTION1_SOFTWARE_PER_RUN_DEFAULT,
} from '../../../../lib/integrations/action1/contracts';

const user = { user_id: 'actor' };
const context = { tenant: 'tenant-a' };
// withAuth is replaced with its authenticated callback for these tests.
const invoke = (action: unknown, ...args: unknown[]) => (action as any)(user, context, ...args);
const UUID_A = '11111111-1111-4111-8111-111111111111';
const UUID_B = '22222222-2222-4222-8222-222222222222';
const UUID_C = '33333333-3333-4333-8333-333333333333';

beforeEach(() => {
  vi.clearAllMocks();
  h.allowed = true; h.scopeAllowed = true; h.deniedPermissions = []; h.mapping = undefined; h.mappings = []; h.existing = undefined;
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
    syncAction1Devices, updateAction1Mapping, updateAction1AlertSettings, runAction1AlertCheck,
    disconnectAction1])('denies an unauthorized caller before any database, secret or API access', async action => {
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
    syncAction1Devices, updateAction1Mapping, updateAction1AlertSettings, runAction1AlertCheck,
    disconnectAction1])('asserts the ADVANCED_ASSETS tier', async action => {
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
  /** A manual sync is a request an admin waits on: the software rotation is
   * capped so it cannot outlive the proxy, and the cap is reported. */
  it('caps the inline software pull on a manual sync', async () => {
    h.existing = { integration_id: 'integration-1' };
    h.mappings = [{ client_id: UUID_C }];
    const result = await invoke(syncAction1Devices);
    expect(h.sync).toHaveBeenCalledWith('tenant-a', { softwareLimit: ACTION1_INLINE_SOFTWARE_LIMIT });
    expect(ACTION1_INLINE_SOFTWARE_LIMIT).toBeLessThan(ACTION1_SOFTWARE_PER_RUN_DEFAULT);
    expect(result).toMatchObject({ success: true, data: { softwareLimit: ACTION1_INLINE_SOFTWARE_LIMIT } });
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
  it('answers a mapping outside the caller scope like a missing one and writes nothing', async () => {
    h.existing = { integration_id: 'integration-1' };
    h.scopeAllowed = false;
    h.mapping = { mapping_id: UUID_A, client_id: UUID_B, external_organization_id: 'org-1' };
    const input = { mappingId: UUID_A, clientId: UUID_C, assignByUser: false };
    const excluded = await invoke(updateAction1Mapping, input);
    h.mapping = undefined;
    expect(excluded).toEqual({ success: false, error: 'Mapping not found' });
    expect(await invoke(updateAction1Mapping, input)).toEqual(excluded);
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

describe('Action1 condition alert signals', () => {
  const ON = { enabled: true, graceMinutes: 60 };
  const OFF = { enabled: false, graceMinutes: 60 };

  it('turns the shared alert polling on so the reconciliation job can run at all', async () => {
    h.existing = { integration_id: 'integration-1', settings: { deviceSync: { enabled: true, intervalMinutes: 60 }, alertPolling: { enabled: false } } };
    expect((await invoke(updateAction1AlertSettings, { signals: { ENDPOINT_OFFLINE: ON } })).success).toBe(true);
    const settings = JSON.parse(h.writes[0].patch.settings);
    // Both the schedule reconciler and the job handler gate on this flag; the
    // seeded `false` would otherwise make every signal permanently inert.
    expect(settings.alertPolling.enabled).toBe(true);
    expect(settings.action1.alerts.ENDPOINT_OFFLINE).toEqual(ON);
    // The device-sync block is the other owner of this column and is untouched.
    expect(settings.deviceSync).toEqual({ enabled: true, intervalMinutes: 60 });
    expect(h.locks).toContainEqual(['tenant-a:action1:configuration']);
    expect(h.reconcile).toHaveBeenCalled();
  });
  it('keeps polling on while any other signal is still enabled', async () => {
    h.existing = { integration_id: 'integration-1', settings: { action1: { alerts: { REBOOT_REQUIRED: ON } } } };
    await invoke(updateAction1AlertSettings, { signals: { ENDPOINT_OFFLINE: OFF } });
    expect(JSON.parse(h.writes[0].patch.settings).alertPolling.enabled).toBe(true);
  });
  it('retires polling when the last signal is switched off', async () => {
    h.existing = { integration_id: 'integration-1', settings: { alertPolling: { enabled: true, intervalMinutes: 20, lastPolledAt: '2026-12-01T00:00:00.000Z' }, action1: { alerts: { ENDPOINT_OFFLINE: ON } } } };
    await invoke(updateAction1AlertSettings, { signals: { ENDPOINT_OFFLINE: OFF } });
    const polling = JSON.parse(h.writes[0].patch.settings).alertPolling;
    expect(polling.enabled).toBe(false);
    // Merged, not replaced: the cadence and last-run marker survive.
    expect(polling).toMatchObject({ intervalMinutes: 20, lastPolledAt: '2026-12-01T00:00:00.000Z' });
  });
  it('refuses a grace period outside the supported range before writing', async () => {
    h.existing = { integration_id: 'integration-1', settings: {} };
    expect(await invoke(updateAction1AlertSettings, { signals: { ENDPOINT_OFFLINE: { enabled: true, graceMinutes: 99999 } } }))
      .toMatchObject({ success: false });
    expect(h.writes).toEqual([]);
  });
  it('fails when Action1 is not configured', async () => {
    expect(await invoke(updateAction1AlertSettings, { signals: { ENDPOINT_OFFLINE: ON } }))
      .toMatchObject({ success: false, error: expect.stringContaining('not configured') });
  });
});

describe('Action1 on-demand condition check', () => {
  const withSignal = (enabled: boolean) => ({
    integration_id: 'integration-1', is_active: true,
    settings: { action1: { alerts: { ENDPOINT_OFFLINE: { enabled, graceMinutes: 0 } } } },
  });

  it('counts the tickets it opened, not the conditions it recorded', async () => {
    h.existing = withSignal(true);
    // Three conditions ingested, two of them with no rule to ticket them, and
    // two recoveries. Recovery is a reset event the fetcher reports, so it
    // lands in `resolved`; the stale pass this provider never uses stays zero.
    h.reconcileAlerts.mockResolvedValue({
      ingested: 3, ticketed: 1, recordedWithoutTicket: 2, resolved: 2, resetsSynthesized: 0, warnings: [], remoteActive: 3,
    });
    expect(await invoke(runAction1AlertCheck)).toEqual({
      success: true, data: { opened: 1, recorded: 2, resolved: 2, warnings: 0 },
    });
    expect(h.registerFetcher).toHaveBeenCalledWith('action1', expect.anything());
    // The retry is what makes this the admin's way out of a condition that was
    // recorded before any rule existed.
    expect(h.reconcileAlerts).toHaveBeenCalledWith(expect.anything(), {
      tenantId: 'tenant-a', integrationId: 'integration-1', provider: 'action1', retryUnticketed: true,
    });
  });
  it('refuses before the connection has been tested', async () => {
    h.existing = { ...withSignal(true), is_active: false };
    expect(await invoke(runAction1AlertCheck)).toMatchObject({ success: false, error: expect.stringContaining('Test the Action1 connection') });
    expect(h.reconcileAlerts).not.toHaveBeenCalled();
  });
  it('refuses while every signal is off rather than polling for nothing', async () => {
    h.existing = withSignal(false);
    expect(await invoke(runAction1AlertCheck)).toMatchObject({ success: false, error: expect.stringContaining('at least one condition signal') });
    expect(h.reconcileAlerts).not.toHaveBeenCalled();
  });
  it('fails when Action1 is not configured', async () => {
    expect(await invoke(runAction1AlertCheck)).toMatchObject({ success: false, error: expect.stringContaining('not configured') });
  });
  it('sanitizes a provider failure', async () => {
    h.existing = withSignal(true);
    h.reconcileAlerts.mockRejectedValue(new Error('STORED-CLIENT-SECRET leaked through a stack'));
    expect(await invoke(runAction1AlertCheck)).toEqual({ success: false, error: 'The Action1 operation failed. Please try again.' });
  });
});

describe('Action1 disconnect', () => {
  it('removes both credentials and deactivates the integration without deleting assets', async () => {
    expect((await invoke(disconnectAction1)).success).toBe(true);
    expect(h.setSecret).toHaveBeenCalledWith('tenant-a', 'action1_client_id', null);
    expect(h.setSecret).toHaveBeenCalledWith('tenant-a', 'action1_client_secret', null);
    expect(h.writes).toEqual([{ tenant: 'tenant-a', table: 'rmm_integrations', patch: { is_active: false, connected_at: null, updated_at: 'now' } }]);
    expect(h.filters).toContainEqual({ tenant: 'tenant-a', table: 'rmm_integrations', filter: { provider: 'action1' } });
    // No cached client may keep holding this tenant's bearer token.
    expect(h.clearClientCache).toHaveBeenCalledWith('tenant-a');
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
