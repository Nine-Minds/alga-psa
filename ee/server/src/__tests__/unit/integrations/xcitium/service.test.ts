import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  queries: [] as Array<{ tenant: string; table: string; filters: Record<string, unknown>[]; patch?: any }>,
  mapping: { mapping_id: 'mapping', client_id: 'client-a', external_organization_id: '1', contact_assignment_mode: 'off' },
  existingAsset: undefined as any,
  listCompanies: vi.fn(), listDevices: vi.fn(), ingest: vi.fn(), assign: vi.fn(), secret: vi.fn(), createClient: vi.fn(),
  transaction: vi.fn(),
}));
vi.mock('@alga-psa/db', () => {
  const knex = { transaction: (fn: any) => h.transaction(fn), fn: { now: () => 'now' } };
  return {
    createTenantKnex: async () => ({ knex }),
    tenantDb: (_conn: unknown, tenant: string) => ({ table: (table: string) => {
      const record = { tenant, table, filters: [] as Record<string, unknown>[], patch: undefined as any };
      h.queries.push(record);
      const query: any = {
        where: (filter: Record<string, unknown>) => { record.filters.push(filter); return query; },
        forUpdate: () => query,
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
import { buildXcitiumClient, discoverXcitiumCompanies, syncXcitiumCompany } from '../../../../lib/integrations/xcitium/service';

const device = { id: 10, name: 'SYNTHETIC-PC', company: { id: 1 }, owner: { email: 'owner@example.test' } };
beforeEach(() => {
  vi.clearAllMocks(); h.queries = []; h.existingAsset = undefined;
  h.mapping.contact_assignment_mode = 'off'; h.mapping.client_id = 'client-a';
  h.secret.mockResolvedValue('synthetic-token'); h.listDevices.mockResolvedValue([device]);
  h.listCompanies.mockResolvedValue([{ id: 1, name: 'Synthetic company' }]);
  h.ingest.mockResolvedValue({ action: 'created', assetId: 'asset' }); h.assign.mockResolvedValue({ assigned: true });
  h.transaction.mockImplementation(fn => fn({ fn: { now: () => 'now' }, raw: vi.fn() }));
  vi.stubEnv('XCITIUM_API_PREVIEW_ENABLED', 'true');
});
afterEach(() => vi.unstubAllEnvs());

describe('Xcitium manual sync', () => {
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
    expect(await syncXcitiumCompany('tenant-a', 'mapping', 'actor')).toEqual({ imported: 1, assigned: 0 });
    expect(h.listDevices).toHaveBeenCalledWith(1);
    expect(h.ingest).toHaveBeenCalledWith(expect.objectContaining({ tenant: 'tenant-a', resolvedClientId: 'client-a',
      snapshot: expect.objectContaining({ provider: 'xcitium', integrationId: 'integration', externalScopeId: '1' }) }));
    expect(h.queries.filter(q => q.table === 'rmm_organization_mappings')[0].filters).toContainEqual({ integration_id: 'integration', mapping_id: 'mapping' });
    expect(h.assign).not.toHaveBeenCalled();
  });
  it('does not request device inventory for an unmapped company', async () => {
    h.mapping.client_id = '';
    await expect(syncXcitiumCompany('tenant-a', 'mapping', 'actor')).rejects.toThrow('Map this');
    expect(h.listDevices).not.toHaveBeenCalled();
  });
  it('does not write anything on an API or pagination failure', async () => {
    h.listDevices.mockRejectedValue(new Error('partial inventory'));
    await expect(syncXcitiumCompany('tenant-a', 'mapping', 'actor')).rejects.toThrow();
    expect(h.transaction).not.toHaveBeenCalled(); expect(h.ingest).not.toHaveBeenCalled();
    expect(h.queries.every(q => !q.patch)).toBe(true);
  });
  it('aborts if the company is remapped while inventory is fetched', async () => {
    h.listDevices.mockImplementation(async () => { h.mapping.client_id = 'client-b'; return [device]; });
    await expect(syncXcitiumCompany('tenant-a', 'mapping', 'actor')).rejects.toThrow('mapping changed');
    expect(h.ingest).not.toHaveBeenCalled();
  });
  it('preserves serial, location and classified asset type when the API cannot supply them', async () => {
    h.existingAsset = { asset_id: 'asset', client_id: 'client-a', asset_type: 'server', serial_number: 'MANUAL-SERIAL', location: 'Rack 1' };
    await syncXcitiumCompany('tenant-a', 'mapping', 'actor');
    expect(h.ingest.mock.calls[0][0].snapshot).toMatchObject({ assetType: 'server', serialNumber: 'MANUAL-SERIAL', location: 'Rack 1' });
  });
  it('uses guarded assignment only after opt-in, without writing owner as current user', async () => {
    h.mapping.contact_assignment_mode = 'auto';
    expect(await syncXcitiumCompany('tenant-a', 'mapping', 'actor')).toEqual({ imported: 1, assigned: 1 });
    expect(h.assign).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ tenant: 'tenant-a', clientId: 'client-a',
      provider: 'xcitium', currentUser: 'owner@example.test', actorUserId: 'actor' }));
    expect(h.ingest.mock.calls[0][0].snapshot.extension.currentUser).toBeUndefined();
  });
  it('does not reassign an asset manually moved to another client', async () => {
    h.mapping.contact_assignment_mode = 'auto'; h.existingAsset = { asset_id: 'asset', client_id: 'client-b', asset_type: 'server' };
    await syncXcitiumCompany('tenant-a', 'mapping', 'actor');
    expect(h.assign).not.toHaveBeenCalled();
  });
  it('aborts the transaction on ingest failure without recording a successful sync', async () => {
    h.ingest.mockResolvedValue({ action: 'failed' });
    await expect(syncXcitiumCompany('tenant-a', 'mapping', 'actor')).rejects.toThrow('rolled back');
    expect(h.queries.every(q => !q.patch)).toBe(true);
  });
});
