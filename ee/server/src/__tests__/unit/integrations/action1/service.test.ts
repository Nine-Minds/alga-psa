import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  queries: [] as Array<{ tenant: string; table: string; filters: Record<string, unknown>[]; patch?: any }>,
  integration: {} as any,
  mappings: [] as any[],
  identities: [] as any[],
  assets: [] as any[],
  secret: vi.fn(), createClient: vi.fn(), transaction: vi.fn(),
  listOrganizations: vi.fn(), listEndpoints: vi.fn(), getEndpoint: vi.fn(), getInstalledSoftware: vi.fn(),
  ingest: vi.fn(), syncSoftware: vi.fn(async (..._args: unknown[]) => ({ applied: true })),
}));

vi.mock('@alga-psa/db', () => {
  const rowsFor = (table: string): any[] => ({
    rmm_integrations: [h.integration],
    rmm_organization_mappings: h.mappings,
    tenant_external_entity_mappings: h.identities,
    assets: h.assets,
  }[table] ?? []);
  const knex = {
    transaction: (fn: any) => h.transaction(fn),
    fn: { now: () => 'now' },
    raw: vi.fn((sql: string) => sql),
  };
  return {
    createTenantKnex: async () => ({ knex }),
    runWithTenant: async (_tenant: string, fn: any) => fn(),
    tenantDb: (_conn: unknown, tenant: string) => ({
      table: (table: string) => {
        const record = { tenant, table, filters: [] as Record<string, unknown>[], patch: undefined as any };
        h.queries.push(record);
        const notNull: string[] = [];
        const matches = () => rowsFor(table).filter(row =>
          record.filters.every(filter => Object.entries(filter).every(([key, value]) => row[key] === value))
          && notNull.every(column => row[column] != null));
        const query: any = {
          where: (filter: Record<string, unknown>) => { record.filters.push(filter); return query; },
          whereNotNull: (column: string) => { notNull.push(column); return query; },
          forUpdate: () => query,
          orderBy: () => query,
          // Copies: a row mutated by a later step must not change what an
          // earlier read already handed out.
          select: async () => matches().map(row => ({ ...row })),
          first: async () => { const [row] = matches(); return row ? { ...row } : undefined; },
          update: async (patch: unknown) => { record.patch = patch; return 1; },
          insert: (patch: unknown) => { record.patch = patch; return query; },
          onConflict: () => query,
          merge: async (patch: unknown) => { record.patch = { insert: record.patch, merge: patch }; },
        };
        return query;
      },
    }),
  };
});
vi.mock('@alga-psa/core/secrets', () => ({ getSecretProviderInstance: async () => ({ getTenantSecret: h.secret }) }));
vi.mock('../../../../lib/integrations/action1/action1ApiClient', () => ({
  Action1ApiClient: class {
    constructor(input: unknown) { h.createClient(input); }
    regionOrigin = 'https://app.action1.com';
    listOrganizations = h.listOrganizations;
    listEndpoints = h.listEndpoints;
    getEndpoint = h.getEndpoint;
    getInstalledSoftware = h.getInstalledSoftware;
  },
}));
vi.mock('@alga-psa/shared/rmm/sharedAssetIngestionService', () => ({ ingestNormalizedRmmDeviceSnapshot: h.ingest }));
vi.mock('@alga-psa/shared/rmm/softwareInventory', () => ({ syncAssetSoftwareList: h.syncSoftware }));

import {
  buildAction1Client, clearAction1ClientCache, discoverAction1Organizations, refreshAction1Endpoint,
  runAction1DeviceSync,
} from '../../../../lib/integrations/action1/service';
import { action1DeviceSyncStrategy } from '../../../../lib/integrations/action1/deviceSyncStrategy';
import { Action1Error } from '../../../../lib/integrations/action1/contracts';

const mapping = (id: string, organizationId: string, clientId: string | null = 'client-a') => ({
  mapping_id: id, integration_id: 'integration-1', external_organization_id: organizationId,
  external_organization_name: `Org ${organizationId}`, client_id: clientId, contact_assignment_mode: 'off',
});
const endpoint = (id: string, organizationId = 'org-1', extra: Record<string, unknown> = {}) => ({
  id, name: `PC-${id}`, organization_id: organizationId, OS: 'Windows 11 Pro', status: 'Connected',
  last_seen: '2026-12-01_09-30-00', ...extra,
});
const identity = (endpointId: string, organizationId = 'org-1', metadata: Record<string, unknown> = {}) => ({
  id: `mapping-row-${endpointId}`, integration_type: 'action1', alga_entity_type: 'asset',
  alga_entity_id: `asset-${endpointId}`, external_entity_id: endpointId, external_realm_id: organizationId, metadata,
});

beforeEach(() => {
  vi.clearAllMocks();
  // The client is cached per tenant for the life of the process, so each
  // scenario starts from a cold cache.
  clearAction1ClientCache();
  h.queries = [];
  h.integration = {
    integration_id: 'integration-1', provider: 'action1', instance_url: 'https://app.action1.com',
    is_active: true, settings: JSON.stringify({ deviceSync: { enabled: true } }),
    configuration_version: '2026-12-01 09:00:00.123456+00',
  };
  h.mappings = [mapping('mapping-1', 'org-1')];
  h.identities = [];
  h.assets = [];
  h.secret.mockImplementation(async (_tenant: string, name: string) => (name === 'action1_client_id' ? 'synthetic-id' : 'synthetic-secret'));
  h.listOrganizations.mockResolvedValue([{ id: 'org-1', name: 'Synthetic organization' }]);
  h.listEndpoints.mockResolvedValue([endpoint('endpoint-1')]);
  h.getInstalledSoftware.mockResolvedValue([]);
  h.ingest.mockImplementation(async ({ snapshot }: any) => ({ action: 'created', assetId: `asset-${snapshot.externalDeviceId}` }));
  h.transaction.mockImplementation((fn: any) => fn({ fn: { now: () => 'now' }, raw: vi.fn() }));
});

describe('Action1 client construction', () => {
  it('builds the client from the saved region and both tenant secrets', async () => {
    const built = await buildAction1Client('tenant-a');
    expect(h.secret).toHaveBeenCalledWith('tenant-a', 'action1_client_id');
    expect(h.secret).toHaveBeenCalledWith('tenant-a', 'action1_client_secret');
    expect(h.createClient).toHaveBeenCalledWith({
      region: 'na', clientId: 'synthetic-id', clientSecret: 'synthetic-secret', requestsPerMinute: 20,
    });
    expect(built.settings).toMatchObject({ requestsPerMinute: 20, softwarePerRun: 50, includePatchCounts: true, consoleDeepLinkFallback: false });
  });
  it.each(['action1_client_id', 'action1_client_secret'])('refuses to build a client without %s', async missing => {
    h.secret.mockImplementation(async (_tenant: string, name: string) => (name === missing ? null : 'present'));
    await expect(buildAction1Client('tenant-a')).rejects.toThrow('Save the Action1 region, client ID and client secret first.');
    expect(h.createClient).not.toHaveBeenCalled();
  });
  it('refuses to build a client for an unknown stored region', async () => {
    h.integration.instance_url = 'https://app.evil.example';
    await expect(buildAction1Client('tenant-a')).rejects.toThrow('Save the Action1 region');
  });
  /**
   * The token cache and the throttle live on the client, so a client per call
   * would mean a device sync, an alert poll and a technician's refresh each
   * counting from zero against the enterprise's 30 per minute.
   */
  it('reuses one client per tenant across calls, and keeps tenants apart', async () => {
    const first = await buildAction1Client('tenant-a');
    const second = await buildAction1Client('tenant-a');
    expect(second.client).toBe(first.client);
    expect(h.createClient).toHaveBeenCalledTimes(1);
    // Each call still reads the live integration row and settings.
    expect(second.integration).not.toBe(first.integration);

    const other = await buildAction1Client('tenant-b');
    expect(other.client).not.toBe(first.client);
    expect(h.createClient).toHaveBeenCalledTimes(2);
    expect(await (await buildAction1Client('tenant-a')).client).toBe(first.client);
  });
  it.each([
    ['a rotated secret', () => { h.secret.mockImplementation(async (_t: string, name: string) => (name === 'action1_client_id' ? 'synthetic-id' : 'rotated-secret')); }],
    ['a saved configuration', () => { h.integration.configuration_version = '2026-12-02 10:00:00.000000+00'; }],
    ['a changed region', () => { h.integration.instance_url = 'https://app.eu.action1.com'; }],
    ['a changed request ceiling', () => { h.integration.settings = { action1: { requestsPerMinute: 30 } }; }],
  ])('builds a new client after %s', async (_label, change) => {
    const first = await buildAction1Client('tenant-a');
    change();
    const second = await buildAction1Client('tenant-a');
    expect(second.client).not.toBe(first.client);
    expect(h.createClient).toHaveBeenCalledTimes(2);
  });
  it('reads the clamped per-run tunables from settings', async () => {
    h.integration.settings = { action1: { requestsPerMinute: 100, softwarePerRun: 10, includePatchCounts: false } };
    expect((await buildAction1Client('tenant-a')).settings).toMatchObject({
      requestsPerMinute: 30, softwarePerRun: 10, includePatchCounts: false,
    });
  });
});

describe('Action1 organization discovery', () => {
  it('inserts organizations unmapped, with sync and ticket creation off', async () => {
    expect(await discoverAction1Organizations('tenant-a')).toBe(1);
    const write = h.queries.find(query => query.table === 'rmm_organization_mappings' && query.patch)?.patch;
    expect(write.insert).toMatchObject({
      tenant: 'tenant-a', integration_id: 'integration-1', external_organization_id: 'org-1',
      external_organization_name: 'Synthetic organization', auto_sync_assets: false, auto_create_tickets: false,
      contact_assignment_mode: 'off',
    });
  });
  it('updates a renamed organization without touching its client mapping', async () => {
    h.listOrganizations.mockResolvedValue([{ id: 'org-1', name: 'Renamed organization' }]);
    await discoverAction1Organizations('tenant-a');
    const write = h.queries.find(query => query.table === 'rmm_organization_mappings' && query.patch)?.patch;
    expect(Object.keys(write.merge).sort()).toEqual(['external_organization_name', 'updated_at']);
    expect(write.merge.external_organization_name).toBe('Renamed organization');
  });
  it('aborts discovery when the region changed while the list was read', async () => {
    h.listOrganizations.mockImplementation(async () => { h.integration.instance_url = 'https://app.eu.action1.com'; return [{ id: 'org-1', name: 'Synthetic' }]; });
    await expect(discoverAction1Organizations('tenant-a')).rejects.toThrow('region changed');
    expect(h.queries.every(query => query.table !== 'rmm_organization_mappings' || !query.patch)).toBe(true);
  });
  it('never creates a client or enables sync', async () => {
    await discoverAction1Organizations('tenant-a');
    expect(h.queries.some(query => query.table === 'clients' && query.patch)).toBe(false);
    expect(h.ingest).not.toHaveBeenCalled();
  });
});

describe('Action1 device sync', () => {
  it('lists every mapped organization in one walk of all, grouped by organization', async () => {
    h.mappings = [mapping('mapping-1', 'org-1'), mapping('mapping-2', 'org-2', 'client-b')];
    h.listEndpoints.mockResolvedValue([endpoint('endpoint-1', 'org-1'), endpoint('endpoint-2', 'org-2')]);
    const result = await runAction1DeviceSync('tenant-a');
    expect(h.listEndpoints).toHaveBeenCalledTimes(1);
    expect(h.listEndpoints).toHaveBeenCalledWith('all', { includePatchCounts: true });
    expect(result).toMatchObject({ organizations: 2, created: 2, failed: 0 });
    expect(h.ingest.mock.calls.map(call => [call[0].snapshot.externalScopeId, call[0].resolvedClientId]))
      .toEqual([['org-1', 'client-a'], ['org-2', 'client-b']]);
  });
  it('falls back to one walk per organization when all answers without organization ids', async () => {
    h.mappings = [mapping('mapping-1', 'org-1'), mapping('mapping-2', 'org-2', 'client-b')];
    h.listEndpoints.mockImplementation(async (orgId: string) => (orgId === 'all'
      ? [{ id: 'endpoint-9', name: 'PC-9' }]
      : [endpoint(`endpoint-${orgId}`, orgId)]));
    const result = await runAction1DeviceSync('tenant-a');
    expect(h.listEndpoints.mock.calls.map(call => call[0])).toEqual(['all', 'org-1', 'org-2']);
    expect(result).toMatchObject({ created: 2 });
  });
  it('falls back to one walk per organization when the all walk fails', async () => {
    h.listEndpoints.mockImplementation(async (orgId: string) => {
      if (orgId === 'all') throw new Error('all is unavailable');
      return [endpoint('endpoint-1', 'org-1')];
    });
    expect(await runAction1DeviceSync('tenant-a')).toMatchObject({ created: 1 });
  });
  it('syncs the other organizations when one per-organization walk fails', async () => {
    h.mappings = [mapping('mapping-1', 'org-1'), mapping('mapping-2', 'org-2', 'client-b')];
    h.listEndpoints.mockImplementation(async (orgId: string) => {
      if (orgId === 'all' || orgId === 'org-1') throw new Error('that walk is unavailable');
      return [endpoint('endpoint-2', 'org-2')];
    });
    const result = await runAction1DeviceSync('tenant-a');
    expect(result).toMatchObject({ created: 1 });
    expect(result.errors[0]).toContain('Org org-1');
    expect(h.ingest.mock.calls.map(call => call[0].snapshot.externalDeviceId)).toEqual(['endpoint-2']);
    const patch = h.queries.find(query => query.table === 'rmm_integrations' && query.patch)?.patch;
    expect(patch).toMatchObject({ sync_status: 'failed' });
  });
  it('carries on past a mapping whose Action1 organization was deleted', async () => {
    // Discovery keeps the mapping of a removed organization — its assets are
    // still the client's — so its permanent 404 must not wedge every run of
    // the fallback path and stop the scheduled sync advancing its cursor.
    h.mappings = [mapping('mapping-1', 'org-gone'), mapping('mapping-2', 'org-2', 'client-b')];
    h.listEndpoints.mockImplementation(async (orgId: string) => {
      if (orgId === 'all') throw new Action1Error('all is unavailable', 500);
      if (orgId === 'org-gone') throw new Action1Error('Action1 could not find the requested organization or endpoint.', 404);
      return [endpoint('endpoint-2', 'org-2')];
    });
    const result = await runAction1DeviceSync('tenant-a');
    expect(result).toMatchObject({ created: 1, failed: 0, errors: [] });
    const patch = h.queries.find(query => query.table === 'rmm_integrations' && query.patch)?.patch;
    expect(patch).toMatchObject({ sync_status: 'completed', sync_error: null });
    await expect(action1DeviceSyncStrategy.syncDevicesIncremental({
      tenantId: 'tenant-a', integrationId: 'integration-1', since: new Date(0),
    })).resolves.toMatchObject({ devicesProcessed: 1 });
  });
  it('still fails the run when a live organization refuses the listing', async () => {
    h.mappings = [mapping('mapping-1', 'org-gone'), mapping('mapping-2', 'org-2', 'client-b')];
    h.listEndpoints.mockImplementation(async (orgId: string) => {
      if (orgId === 'all') throw new Action1Error('all is unavailable', 500);
      if (orgId === 'org-gone') throw new Action1Error('Action1 could not find the requested organization or endpoint.', 404);
      throw new Action1Error('Action1 rejected the request.', 403);
    });
    const result = await runAction1DeviceSync('tenant-a');
    expect(result.errors[0]).toContain('Org org-2');
  });
  it('discards endpoints of unmapped organizations before any write', async () => {
    h.listEndpoints.mockResolvedValue([endpoint('endpoint-1', 'org-1'), endpoint('endpoint-rogue', 'org-unmapped')]);
    await runAction1DeviceSync('tenant-a');
    expect(h.ingest).toHaveBeenCalledTimes(1);
    expect(h.ingest.mock.calls[0][0].snapshot.externalDeviceId).toBe('endpoint-1');
  });
  it('ignores an organization whose mapping has no client', async () => {
    h.mappings = [mapping('mapping-1', 'org-1', null)];
    expect(await runAction1DeviceSync('tenant-a')).toMatchObject({ organizations: 0, created: 0 });
    expect(h.listEndpoints).not.toHaveBeenCalled();
    expect(h.ingest).not.toHaveBeenCalled();
  });
  it('writes nothing and rejects when the listing walk cannot be validated', async () => {
    h.listEndpoints.mockRejectedValue(new Error('Action1 repeated an item while paging.'));
    await expect(runAction1DeviceSync('tenant-a')).rejects.toThrow();
    expect(h.ingest).not.toHaveBeenCalled();
    expect(h.queries.every(query => !query.patch)).toBe(true);
  });
  it('aborts an organization whose client changed between listing and ingest', async () => {
    h.listEndpoints.mockImplementation(async () => {
      h.mappings = [mapping('mapping-1', 'org-1', 'client-b')];
      return [endpoint('endpoint-1', 'org-1')];
    });
    const result = await runAction1DeviceSync('tenant-a');
    expect(result).toMatchObject({ created: 0, failed: 1 });
    expect(result.errors[0]).toContain('mapping changed');
    expect(h.ingest).not.toHaveBeenCalled();
  });
  it('re-checks the mapping under an advisory lock inside its own transaction', async () => {
    const locks: unknown[][] = [];
    h.transaction.mockImplementation((fn: any) => fn({ fn: { now: () => 'now' }, raw: (sql: string, bindings: unknown[]) => { locks.push(bindings); return sql; } }));
    h.mappings = [mapping('mapping-1', 'org-1'), mapping('mapping-2', 'org-2', 'client-b')];
    h.listEndpoints.mockResolvedValue([endpoint('endpoint-1', 'org-1'), endpoint('endpoint-2', 'org-2')]);
    await runAction1DeviceSync('tenant-a');
    expect(locks).toEqual(expect.arrayContaining([
      ['tenant-a:action1:mapping:mapping-1'], ['tenant-a:action1:mapping:mapping-2'],
    ]));
  });
  it('preserves an existing serial, location and classified asset type', async () => {
    h.assets = [{ asset_id: 'asset-endpoint-1', rmm_provider: 'action1', rmm_device_id: 'endpoint-1', asset_type: 'server',
      client_id: 'client-a', serial_number: 'MANUAL-SERIAL', location: 'Rack 1' }];
    h.listEndpoints.mockResolvedValue([endpoint('endpoint-1', 'org-1', { OS: 'Ubuntu 24.04 LTS' })]);
    await runAction1DeviceSync('tenant-a');
    expect(h.ingest.mock.calls[0][0].snapshot).toMatchObject({
      serialNumber: 'MANUAL-SERIAL', location: 'Rack 1', assetType: 'server',
    });
  });
  it('prefers the reported serial over the stored one', async () => {
    h.assets = [{ asset_id: 'asset-endpoint-1', rmm_provider: 'action1', rmm_device_id: 'endpoint-1', asset_type: 'workstation',
      client_id: 'client-a', serial_number: 'MANUAL-SERIAL', location: null }];
    h.listEndpoints.mockResolvedValue([endpoint('endpoint-1', 'org-1', { serial: 'ACTION1-SERIAL' })]);
    await runAction1DeviceSync('tenant-a');
    expect(h.ingest.mock.calls[0][0].snapshot.serialNumber).toBe('ACTION1-SERIAL');
  });
  it('leaves an asset missing from the listing untouched rather than deleting it', async () => {
    h.assets = [{ asset_id: 'asset-gone', rmm_provider: 'action1', rmm_device_id: 'endpoint-gone', asset_type: 'workstation', client_id: 'client-a', serial_number: null, location: null }];
    h.identities = [identity('endpoint-gone')];
    await runAction1DeviceSync('tenant-a');
    expect(h.ingest.mock.calls.map(call => call[0].snapshot.externalDeviceId)).toEqual(['endpoint-1']);
    expect(h.ingest.mock.calls.every(call => call[0].snapshot.lifecycleState !== 'deleted')).toBe(true);
    expect(h.queries.some(query => query.table === 'assets' && query.patch)).toBe(false);
  });
  it('records the run outcome on the integration row', async () => {
    await runAction1DeviceSync('tenant-a');
    const patch = h.queries.find(query => query.table === 'rmm_integrations' && query.patch)?.patch;
    expect(patch).toMatchObject({ sync_status: 'completed', sync_error: null });
  });
  it('rejects a run for a different integration', async () => {
    await expect(runAction1DeviceSync('tenant-a', { integrationId: 'other' })).rejects.toThrow('integration changed');
    expect(h.listEndpoints).not.toHaveBeenCalled();
  });
  it('omits the count fields when includePatchCounts is off', async () => {
    h.integration.settings = { action1: { includePatchCounts: false } };
    h.listEndpoints.mockResolvedValue([endpoint('endpoint-1', 'org-1', { missing_updates: { critical: 3, other: 1 } })]);
    await runAction1DeviceSync('tenant-a');
    expect(h.listEndpoints).toHaveBeenCalledWith('all', { includePatchCounts: false });
    expect(h.ingest.mock.calls[0][0].snapshot.extension.pendingPatches).toBeUndefined();
  });
  it('keeps every query scoped to the acting tenant', async () => {
    h.mappings = [mapping('mapping-1', 'org-1'), mapping('mapping-2', 'org-2', 'client-b')];
    h.listEndpoints.mockResolvedValue([endpoint('endpoint-1', 'org-1'), endpoint('endpoint-2', 'org-2')]);
    await runAction1DeviceSync('tenant-a');
    expect(h.queries.length).toBeGreaterThan(4);
    expect(h.queries.every(query => query.tenant === 'tenant-a')).toBe(true);
  });
});

describe('Action1 incremental sync', () => {
  it('skips an unchanged endpoint last seen before the cursor and ingests a new one', async () => {
    h.listEndpoints.mockResolvedValue([endpoint('endpoint-1', 'org-1'), endpoint('endpoint-2', 'org-1')]);
    await runAction1DeviceSync('tenant-a');
    const hash = h.ingest.mock.calls[0][0].snapshot.metadata.syncHash;
    expect(hash).toMatch(/^[0-9a-f]{32}$/);

    h.ingest.mockClear();
    h.identities = [identity('endpoint-1', 'org-1', { syncHash: hash })];
    h.assets = [{ asset_id: 'asset-endpoint-1', rmm_provider: 'action1', rmm_device_id: 'endpoint-1', asset_type: 'workstation', client_id: 'client-a', serial_number: null, location: null }];
    const result = await runAction1DeviceSync('tenant-a', { since: new Date('2026-12-02T00:00:00Z') });
    expect(result).toMatchObject({ skipped: 1, created: 1 });
    expect(h.ingest.mock.calls.map(call => call[0].snapshot.externalDeviceId)).toEqual(['endpoint-2']);
  });
  it('re-ingests an endpoint whose stored hash no longer matches', async () => {
    h.identities = [identity('endpoint-1', 'org-1', { syncHash: 'stale-hash' })];
    const result = await runAction1DeviceSync('tenant-a', { since: new Date('2026-12-02T00:00:00Z') });
    expect(result).toMatchObject({ skipped: 0, created: 1 });
  });
  it('re-ingests an endpoint seen after the cursor', async () => {
    h.listEndpoints.mockResolvedValue([endpoint('endpoint-1', 'org-1')]);
    await runAction1DeviceSync('tenant-a');
    const hash = h.ingest.mock.calls[0][0].snapshot.metadata.syncHash;
    h.ingest.mockClear();
    h.identities = [identity('endpoint-1', 'org-1', { syncHash: hash })];
    expect(await runAction1DeviceSync('tenant-a', { since: new Date('2026-11-01T00:00:00Z') })).toMatchObject({ created: 1, skipped: 0 });
  });
  it('throws from the scheduled strategy when an organization failed, so the cursor stays put', async () => {
    h.listEndpoints.mockImplementation(async () => {
      h.mappings = [mapping('mapping-1', 'org-1', 'client-b')];
      return [endpoint('endpoint-1', 'org-1')];
    });
    await expect(action1DeviceSyncStrategy.syncDevicesIncremental({
      tenantId: 'tenant-a', integrationId: 'integration-1', since: new Date('2026-12-01T00:00:00Z'),
    })).rejects.toThrow('Action1 device sync failed');
  });
  it('throws from the scheduled strategy when one organization could not be listed', async () => {
    h.mappings = [mapping('mapping-1', 'org-1'), mapping('mapping-2', 'org-2', 'client-b')];
    h.listEndpoints.mockImplementation(async (orgId: string) => {
      if (orgId === 'all' || orgId === 'org-1') throw new Error('that walk is unavailable');
      return [endpoint('endpoint-2', 'org-2')];
    });
    await expect(action1DeviceSyncStrategy.syncDevicesIncremental({
      tenantId: 'tenant-a', integrationId: 'integration-1', since: new Date('2026-12-01T00:00:00Z'),
    })).rejects.toThrow('Action1 device sync failed');
    expect(h.ingest).toHaveBeenCalledTimes(1);
  });
  it('reports processed devices from the scheduled strategy on success', async () => {
    expect(await action1DeviceSyncStrategy.syncDevicesIncremental({
      tenantId: 'tenant-a', integrationId: 'integration-1', since: new Date('2026-12-01T00:00:00Z'),
    })).toEqual({ devicesProcessed: 1 });
  });
});

describe('Action1 software rotation', () => {
  const manyEndpoints = (count: number) => Array.from({ length: count }, (_, index) => endpoint(`endpoint-${String(index).padStart(3, '0')}`, 'org-1'));

  it('pulls software for at most softwarePerRun endpoints', async () => {
    h.listEndpoints.mockResolvedValue(manyEndpoints(120));
    const result = await runAction1DeviceSync('tenant-a');
    expect(h.getInstalledSoftware).toHaveBeenCalledTimes(50);
    expect(result).toMatchObject({ created: 120, softwareSynced: 50, softwareFailed: 0 });
  });
  /**
   * The budget a request-bound caller gets. 200 endpoints at the scheduled
   * rotation's 50 software calls would be 150 seconds of throttled requests on
   * top of the listing, which is past the proxy budget of the server action an
   * admin is waiting on.
   */
  it('pulls software for at most softwareLimit endpoints on a request-bound sync', async () => {
    h.listEndpoints.mockResolvedValue(manyEndpoints(200));
    const result = await runAction1DeviceSync('tenant-a', { softwareLimit: 3 });
    expect(h.getInstalledSoftware).toHaveBeenCalledTimes(3);
    expect(result).toMatchObject({ created: 200, softwareSynced: 3 });
  });
  it('never raises the rotation above softwarePerRun', async () => {
    h.integration.settings = { action1: { softwarePerRun: 2 } };
    h.listEndpoints.mockResolvedValue(manyEndpoints(200));
    await runAction1DeviceSync('tenant-a', { softwareLimit: 25 });
    expect(h.getInstalledSoftware).toHaveBeenCalledTimes(2);
  });
  it('takes never-synced endpoints first, then the oldest softwareSyncedAt', async () => {
    h.integration.settings = { action1: { softwarePerRun: 2 } };
    h.listEndpoints.mockResolvedValue([endpoint('endpoint-a'), endpoint('endpoint-b'), endpoint('endpoint-c')]);
    h.identities = [
      identity('endpoint-a', 'org-1', { softwareSyncedAt: '2026-12-01T00:00:00.000Z' }),
      identity('endpoint-b', 'org-1', { softwareSyncedAt: '2026-11-01T00:00:00.000Z' }),
    ];
    await runAction1DeviceSync('tenant-a');
    expect(h.getInstalledSoftware.mock.calls.map(call => call[1])).toEqual(['endpoint-c', 'endpoint-b']);
  });
  it('reconciles software rows into the shared inventory and stamps softwareSyncedAt', async () => {
    h.getInstalledSoftware.mockResolvedValue([{ Name: 'Synthetic App', Vendor: 'Test', Version: '1.2', 'Install Location': 'C:\\Apps' }]);
    h.identities = [identity('endpoint-1', 'org-1', { syncHash: 'stale' })];
    await runAction1DeviceSync('tenant-a');
    expect(h.syncSoftware).toHaveBeenCalledWith(expect.anything(), 'tenant-a', 'asset-endpoint-1',
      [{ name: 'Synthetic App', version: '1.2', publisher: 'Test', installPath: 'C:\\Apps' }], expect.any(Date), { source: 'action1' });
    const stamp = h.queries.filter(query => query.table === 'tenant_external_entity_mappings' && query.patch).pop()?.patch;
    expect(stamp.metadata).toMatchObject({ syncHash: 'stale' });
    expect(typeof stamp.metadata.softwareSyncedAt).toBe('string');
  });
  it('counts a failed software call and still completes the device sync', async () => {
    h.getInstalledSoftware.mockRejectedValue(new Error('Action1 rate limited this request.'));
    const result = await runAction1DeviceSync('tenant-a');
    expect(result).toMatchObject({ created: 1, failed: 0, softwareSynced: 0, softwareFailed: 1 });
    expect(h.syncSoftware).not.toHaveBeenCalled();
    expect(h.queries.some(query => query.table === 'tenant_external_entity_mappings' && query.patch)).toBe(false);
  });
  it('pulls no software at all when the rotation is switched off', async () => {
    h.integration.settings = { action1: { softwarePerRun: 0 } };
    await runAction1DeviceSync('tenant-a');
    expect(h.getInstalledSoftware).not.toHaveBeenCalled();
  });
  it('carries an existing softwareSyncedAt through the next ingest', async () => {
    h.identities = [identity('endpoint-1', 'org-1', { softwareSyncedAt: '2026-11-01T00:00:00.000Z', syncHash: 'stale' })];
    await runAction1DeviceSync('tenant-a');
    expect(h.ingest.mock.calls[0][0].snapshot.metadata).toMatchObject({ softwareSyncedAt: '2026-11-01T00:00:00.000Z' });
  });
});

describe('Action1 single endpoint refresh', () => {
  const input = { mappingId: 'mapping-1', organizationId: 'org-1', endpointId: 'endpoint-1', assetId: 'asset-endpoint-1', clientId: 'client-a' };
  beforeEach(() => { h.getEndpoint.mockResolvedValue(endpoint('endpoint-1', 'org-1')); });

  it('re-reads one endpoint and always pulls its software', async () => {
    h.getInstalledSoftware.mockResolvedValue([{ Name: 'Synthetic App' }]);
    expect(await refreshAction1Endpoint('tenant-a', input)).toEqual({ refreshed: true, softwareFailed: 0 });
    expect(h.getEndpoint).toHaveBeenCalledWith('org-1', 'endpoint-1', { includePatchCounts: true });
    expect(h.getInstalledSoftware).toHaveBeenCalledTimes(1);
    expect(h.syncSoftware).toHaveBeenCalledWith(expect.anything(), 'tenant-a', 'asset-endpoint-1',
      [{ name: 'Synthetic App', version: null, publisher: null, installPath: null }], expect.any(Date), { source: 'action1' });
  });
  it('reads the local state of this endpoint only, not the whole tenant', async () => {
    await refreshAction1Endpoint('tenant-a', input);
    const reads = h.queries.filter(query =>
      (query.table === 'tenant_external_entity_mappings' || query.table === 'assets') && !query.patch);
    expect(reads.length).toBeGreaterThan(0);
    expect(reads.every(query => query.filters.some(filter =>
      filter.external_entity_id === 'endpoint-1' || filter.rmm_device_id === 'endpoint-1'))).toBe(true);
  });
  it('rejects an endpoint that moved to another organization', async () => {
    h.getEndpoint.mockResolvedValue(endpoint('endpoint-1', 'org-2'));
    await expect(refreshAction1Endpoint('tenant-a', input)).rejects.toThrow('moved to another Action1 organization');
    expect(h.ingest).not.toHaveBeenCalled();
  });
  it('keeps the asset when the software read fails', async () => {
    h.getInstalledSoftware.mockRejectedValue(new Error('unavailable'));
    expect(await refreshAction1Endpoint('tenant-a', input)).toEqual({ refreshed: true, softwareFailed: 1 });
    expect(h.ingest).toHaveBeenCalledTimes(1);
  });
});
