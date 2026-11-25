import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  queries: [] as Array<{ tenant: string; table: string; filters: Record<string, unknown>[]; patch?: any }>,
  mapping: { mapping_id: 'mapping', client_id: 'client-a', external_organization_id: '1', contact_assignment_mode: 'off', auto_sync_assets: false },
  assets: [] as any[], existingAsset: undefined as any, identities: [] as any[],
  listCompanies: vi.fn(), listDevices: vi.fn(), ingest: vi.fn(), assign: vi.fn(), secret: vi.fn(), createClient: vi.fn(),
  transaction: vi.fn(),
}));
vi.mock('@alga-psa/db', () => {
  const knex = { transaction: (fn: any) => h.transaction(fn), fn: { now: () => 'now' }, raw: vi.fn() };
  return {
    createTenantKnex: async () => ({ knex }),
    tenantDb: (_conn: unknown, tenant: string) => ({ table: (table: string) => {
      const record = { tenant, table, filters: [] as Record<string, unknown>[], patch: undefined as any };
      h.queries.push(record);
      const query: any = {
        where: (filter: Record<string, unknown>) => { record.filters.push(filter); return query; },
        forUpdate: () => query,
        whereNotNull: () => query,
        whereIn: (_column: string, values: unknown[]) => { record.filters.push({ deviceIds: values }); return query; },
        select: async () => table === 'rmm_organization_mappings' ? (h.mapping.auto_sync_assets ? [{ ...h.mapping }] : []) : table === 'assets' ? h.assets : h.identities,
        first: async () => table === 'rmm_integrations' ? { integration_id: 'integration', instance_url: 'example-msp.itsm-us1.comodo.com' }
          : table === 'assets' ? h.existingAsset : { ...h.mapping },
        update: async (patch: unknown) => { record.patch = patch; },
        insert: (patch: unknown) => { record.patch = patch; return query; },
        onConflict: () => query,
        merge: async (patch: unknown) => { record.patch = { insert: record.patch, merge: patch }; },
      };
      return query;
    } }),
  };
});
vi.mock('@alga-psa/core/secrets', () => ({ getSecretProviderInstance: async () => ({ getTenantSecret: h.secret }) }));
vi.mock('../../../../lib/integrations/xcitium/xcitiumApiClient', () => ({
  XcitiumApiClient: class { constructor(input: unknown) { h.createClient(input); } listCompanies = h.listCompanies; listDevices = h.listDevices; },
}));
vi.mock('@alga-psa/shared/rmm/sharedAssetIngestionService', () => ({ ingestNormalizedRmmDeviceSnapshot: h.ingest }));
vi.mock('@alga-psa/shared/rmm/autoAssignFromSignedInUser', () => ({ applyRmmSignedInUserAssignment: h.assign }));
import { buildXcitiumClient, discoverXcitiumCompanies, syncXcitiumCompany, syncXcitiumImportedDevices, syncXcitiumDeviceBatch, listXcitiumCompanyDevices } from '../../../../lib/integrations/xcitium/service';

const selection = { id: 10, uuid: '11111111-1111-4111-8111-111111111111' };
const device = { ...selection, name: 'SYNTHETIC-PC', company: { id: 1 }, owner: { email: 'owner@example.test' } };
beforeEach(() => {
  vi.clearAllMocks(); h.queries = []; h.existingAsset = undefined; h.assets = [];
  h.mapping.auto_sync_assets = false; h.identities = [];
  h.mapping.contact_assignment_mode = 'off'; h.mapping.client_id = 'client-a';
  h.secret.mockResolvedValue('synthetic-token'); h.listDevices.mockResolvedValue([device]);
  h.listCompanies.mockResolvedValue([{ id: 1, name: 'Synthetic company' }]);
  h.ingest.mockResolvedValue({ action: 'created', assetId: 'asset' }); h.assign.mockResolvedValue({ assigned: true });
  h.transaction.mockImplementation(fn => fn({ fn: { now: () => 'now' }, raw: vi.fn() }));
  vi.stubEnv('XCITIUM_API_PREVIEW_ENABLED', 'true');
});
afterEach(() => vi.unstubAllEnvs());

describe('Xcitium manual sync', () => {
  it('imports only the selected device from a company containing other devices', async () => {
    h.listDevices.mockResolvedValue([{ ...device, id: 11 }, device, { ...device, id: 12 }]);
    expect(await syncXcitiumCompany('tenant-a', 'mapping', 'actor', selection)).toEqual({ imported: 1, assigned: 0 });
    expect(h.ingest).toHaveBeenCalledTimes(1);
    expect(h.ingest.mock.calls[0][0].snapshot.externalDeviceId).toBe('10');
  });
  it.each([undefined, {}, { id: 10 }, { ...selection, id: 0 }, { ...selection, uuid: 'invalid' }])('rejects missing or invalid selection before API access', async input => {
    await expect(syncXcitiumCompany('tenant-a', 'mapping', 'actor', input as any)).rejects.toThrow('ID and UUID');
    expect(h.createClient).not.toHaveBeenCalled(); expect(h.listDevices).not.toHaveBeenCalled();
    expect(h.ingest).not.toHaveBeenCalled();
  });
  it.each([
    { devices: [] },
    { devices: [{ ...device, id: 11 }] },
    { devices: [{ ...device, uuid: '22222222-2222-4222-8222-222222222222' }] },
    { devices: [{ ...device, uuid: undefined }] },
    { devices: [{ ...device, company: { id: 2 } }] },
    { devices: [device, device] },
  ])('rejects absent, mismatched, foreign or duplicate identities before writes', async ({ devices }) => {
    h.listDevices.mockResolvedValue(devices);
    await expect(syncXcitiumCompany('tenant-a', 'mapping', 'actor', selection)).rejects.toThrow('not found together');
    expect(h.transaction).not.toHaveBeenCalled(); expect(h.ingest).not.toHaveBeenCalled();
    expect(h.queries.every(q => !q.patch)).toBe(true);
  });
  it('matches UUIDs with braces and uppercase characters', async () => {
    const uuid = 'abcdef12-abcd-4bcd-8bcd-abcdef123456';
    h.listDevices.mockResolvedValue([{ ...device, uuid: `{${uuid.toUpperCase()}}` }]);
    expect(await syncXcitiumCompany('tenant-a', 'mapping', 'actor', { id: 10, uuid })).toEqual({ imported: 1, assigned: 0 });
  });
  it('blocks API access by default before reading secrets or constructing the client', async () => {
    vi.stubEnv('XCITIUM_API_PREVIEW_ENABLED', '');
    await expect(buildXcitiumClient('tenant-a')).rejects.toThrow('disabled');
    expect(h.secret).not.toHaveBeenCalled(); expect(h.createClient).not.toHaveBeenCalled();
  });
  it('discovers companies without enabling sync, creating clients, or replacing existing mappings', async () => {
    await discoverXcitiumCompanies('tenant-a');
    const write = h.queries.find(q => q.patch)?.patch;
    expect(write.insert).toMatchObject({ tenant: 'tenant-a', auto_sync_assets: false, auto_create_tickets: false, contact_assignment_mode: 'off' });
    expect(Object.keys(write.merge).sort()).toEqual(['external_organization_name', 'updated_at']);
    expect(h.queries.every(q => q.tenant === 'tenant-a')).toBe(true);
  });
  it('only imports a selected mapping in this tenant and integration', async () => {
    expect(await syncXcitiumCompany('tenant-a', 'mapping', 'actor', selection)).toEqual({ imported: 1, assigned: 0 });
    expect(h.listDevices).toHaveBeenCalledWith(1);
    expect(h.ingest).toHaveBeenCalledWith(expect.objectContaining({ tenant: 'tenant-a', resolvedClientId: 'client-a',
      snapshot: expect.objectContaining({ provider: 'xcitium', integrationId: 'integration', externalScopeId: '1' }) }));
    expect(h.queries.filter(q => q.table === 'rmm_organization_mappings')[0].filters).toContainEqual({ integration_id: 'integration', mapping_id: 'mapping' });
    expect(h.assign).not.toHaveBeenCalled();
  });
  it('does not request device inventory for an unmapped company', async () => {
    h.mapping.client_id = '';
    await expect(syncXcitiumCompany('tenant-a', 'mapping', 'actor', selection)).rejects.toThrow('Map this');
    expect(h.listDevices).not.toHaveBeenCalled();
  });
  it('does not write anything on an API or pagination failure', async () => {
    h.listDevices.mockRejectedValue(new Error('partial inventory'));
    await expect(syncXcitiumCompany('tenant-a', 'mapping', 'actor', selection)).rejects.toThrow();
    expect(h.transaction).not.toHaveBeenCalled(); expect(h.ingest).not.toHaveBeenCalled();
    expect(h.queries.every(q => !q.patch)).toBe(true);
  });
  it('aborts if the company is remapped while inventory is fetched', async () => {
    h.listDevices.mockImplementation(async () => { h.mapping.client_id = 'client-b'; return [device]; });
    await expect(syncXcitiumCompany('tenant-a', 'mapping', 'actor', selection)).rejects.toThrow('mapping changed');
    expect(h.ingest).not.toHaveBeenCalled();
  });
  it('preserves serial, location and classified asset type when the API cannot supply them', async () => {
    h.existingAsset = { asset_id: 'asset', client_id: 'client-a', asset_type: 'server', serial_number: 'MANUAL-SERIAL', location: 'Rack 1' };
    await syncXcitiumCompany('tenant-a', 'mapping', 'actor', selection);
    expect(h.ingest.mock.calls[0][0].snapshot).toMatchObject({ assetType: 'server', serialNumber: 'MANUAL-SERIAL', location: 'Rack 1' });
  });
  it('uses guarded assignment only after opt-in, without writing owner as current user', async () => {
    h.mapping.contact_assignment_mode = 'auto';
    expect(await syncXcitiumCompany('tenant-a', 'mapping', 'actor', selection)).toEqual({ imported: 1, assigned: 1 });
    expect(h.assign).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ tenant: 'tenant-a', clientId: 'client-a',
      provider: 'xcitium', currentUser: 'owner@example.test', actorUserId: 'actor' }));
    expect(h.ingest.mock.calls[0][0].snapshot.extension.currentUser).toBeUndefined();
  });
  it('does not reassign an asset manually moved to another client', async () => {
    h.mapping.contact_assignment_mode = 'auto'; h.existingAsset = { asset_id: 'asset', client_id: 'client-b', asset_type: 'server' };
    await syncXcitiumCompany('tenant-a', 'mapping', 'actor', selection);
    expect(h.assign).not.toHaveBeenCalled();
  });
  it('aborts the transaction on ingest failure without recording a successful sync', async () => {
    h.ingest.mockResolvedValue({ action: 'failed' });
    await expect(syncXcitiumCompany('tenant-a', 'mapping', 'actor', selection)).rejects.toThrow('rolled back');
    expect(h.queries.every(q => !q.patch)).toBe(true);
  });
});

describe('Xcitium scheduled refresh scope', () => {
  it('does nothing until a company opts in', async () => {
    expect(await syncXcitiumImportedDevices('tenant-a', 'integration')).toEqual({ devicesProcessed: 0 });
    expect(h.listDevices).not.toHaveBeenCalled();
  });
  it('refreshes imported UUIDs without importing other company devices', async () => {
    h.mapping.auto_sync_assets = true;
    h.identities = [{ external_entity_id: '10', metadata: { uuid: selection.uuid } }];
    h.listDevices.mockResolvedValue([device, { ...device, id: 11 }]);
    expect(await syncXcitiumImportedDevices('tenant-a', 'integration')).toEqual({ devicesProcessed: 1 });
    expect(h.ingest).toHaveBeenCalledTimes(1);
    expect(h.ingest.mock.calls[0][0].snapshot.externalDeviceId).toBe('10');
  });
  it('fails before any import if a stored UUID is missing', async () => {
    h.mapping.auto_sync_assets = true;
    h.identities = [{ external_entity_id: '10', metadata: { uuid: selection.uuid } }, { external_entity_id: '11', metadata: {} }];
    await expect(syncXcitiumImportedDevices('tenant-a', 'integration')).rejects.toThrow('Re-import');
    expect(h.listDevices).not.toHaveBeenCalled(); expect(h.ingest).not.toHaveBeenCalled();
  });
  it('does not advance a successful result when inventory retrieval fails', async () => {
    h.mapping.auto_sync_assets = true;
    h.identities = [{ external_entity_id: '10', metadata: { uuid: selection.uuid } }];
    h.listDevices.mockRejectedValue(new Error('unavailable'));
    await expect(syncXcitiumImportedDevices('tenant-a', 'integration')).rejects.toThrow('unavailable');
    expect(h.ingest).not.toHaveBeenCalled();
  });
  it('rejects a job for a different integration', async () => {
    await expect(syncXcitiumImportedDevices('tenant-a', 'other-integration')).rejects.toThrow('changed');
    expect(h.listDevices).not.toHaveBeenCalled();
  });
});

describe('Xcitium inventory browser and selected import', () => {
  it('lists inventory and import status without writes or enrollment secrets', async () => {
    h.listDevices.mockResolvedValue([{ ...device, mdm_token: 'secret', unexpected: 'private' }]);
    h.assets = [{ asset_id: 'asset', rmm_device_id: '10', client_id: 'client-a' }];
    const result = await listXcitiumCompanyDevices('tenant-a', 'mapping');
    expect(result).toMatchObject({ clientId: 'client-a', devices: [{ id: 10, name: 'SYNTHETIC-PC', assetId: 'asset', differentClient: false }] });
    expect(JSON.stringify(result)).not.toMatch(/secret|private|mdm_token/);
    expect(h.ingest).not.toHaveBeenCalled(); expect(h.transaction).not.toHaveBeenCalled();
  });
  it('imports multiple selections with one inventory read and one transaction', async () => {
    h.listDevices.mockResolvedValue([device, { ...device, id: 11 }, { ...device, id: 12 }]);
    expect(await syncXcitiumDeviceBatch('tenant-a', 'mapping', 'actor', [selection, { ...selection, id: 11 }], { expectedClientId: 'client-a' }))
      .toEqual({ imported: 2, assigned: 0 });
    expect(h.listDevices).toHaveBeenCalledTimes(1); expect(h.transaction).toHaveBeenCalledTimes(1);
    expect(h.ingest.mock.calls.map(call => call[0].snapshot.externalDeviceId)).toEqual(['10', '11']);
  });
  it.each([[], [selection, selection], Array.from({ length: 201 }, (_, i) => ({ ...selection, id: i + 1 }))])('rejects invalid batch bounds before upstream access', async selections => {
    await expect(syncXcitiumDeviceBatch('tenant-a', 'mapping', 'actor', selections)).rejects.toThrow('200');
    expect(h.listDevices).not.toHaveBeenCalled(); expect(h.ingest).not.toHaveBeenCalled();
  });
  it('validates the entire selected batch before importing the first device', async () => {
    h.listDevices.mockResolvedValue([device, { ...device, id: 11, uuid: '22222222-2222-4222-8222-222222222222' }]);
    await expect(syncXcitiumDeviceBatch('tenant-a', 'mapping', 'actor', [selection, { ...selection, id: 11 }])).rejects.toThrow('not found together');
    expect(h.transaction).not.toHaveBeenCalled(); expect(h.ingest).not.toHaveBeenCalled();
  });
  it('rejects a stale client mapping from the browser', async () => {
    await expect(syncXcitiumDeviceBatch('tenant-a', 'mapping', 'actor', [selection], { expectedClientId: 'old-client' })).rejects.toThrow('mapping changed');
    expect(h.listDevices).not.toHaveBeenCalled(); expect(h.ingest).not.toHaveBeenCalled();
  });
  it('refuses to import an asset already mapped to a different client', async () => {
    h.existingAsset = { asset_id: 'asset', client_id: 'other-client' };
    await expect(syncXcitiumDeviceBatch('tenant-a', 'mapping', 'actor', [selection], { expectedClientId: 'client-a' })).rejects.toThrow('another Alga client');
    expect(h.ingest).not.toHaveBeenCalled();
  });
});

it('refreshes multiple imported devices together on the shared schedule', async () => {
  h.mapping.auto_sync_assets = true;
  h.identities = [10, 11].map(id => ({ external_entity_id: String(id), metadata: { uuid: selection.uuid } }));
  h.listDevices.mockResolvedValue([device, { ...device, id: 11 }, { ...device, id: 12 }]);
  expect(await syncXcitiumImportedDevices('tenant-a', 'integration')).toEqual({ devicesProcessed: 2 });
  expect(h.listDevices).toHaveBeenCalledTimes(1);
  expect(h.ingest.mock.calls.map(call => call[0].snapshot.externalDeviceId)).toEqual(['10', '11']);
});
