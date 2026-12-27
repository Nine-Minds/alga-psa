import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  queries: [] as Array<{ tenant: string; table: string; filters: Record<string, unknown>[]; patch?: any }>,
  mapping: { integration_id: 'integration', mapping_id: 'mapping', client_id: 'client-a', external_organization_id: '1', contact_assignment_mode: 'off', auto_sync_assets: false },
  assets: [] as any[], existingAsset: undefined as any, identities: [] as any[],
  software: vi.fn(), syncSoftware: vi.fn(), listCompanies: vi.fn(), listDevices: vi.fn(), ingest: vi.fn(), assign: vi.fn(), secret: vi.fn(), createClient: vi.fn(),
  transaction: vi.fn(), openAssignment: vi.fn(), summary: vi.fn(), security: vi.fn(), storedExtension: undefined as any,
}));
vi.mock('@alga-psa/db', () => {
  const knex = { transaction: (fn: any) => h.transaction(fn), fn: { now: () => 'now' }, raw: vi.fn() };
  return {
    createTenantKnex: async () => ({ knex }),
    registerAfterCommit: vi.fn(),
    withTransaction: (conn: any, cb: (tx: any) => Promise<any>) => conn.transaction(cb),
    tenantDb: (_conn: unknown, tenant: string) => ({ table: (table: string) => {
      const record = { tenant, table, filters: [] as Record<string, unknown>[], patch: undefined as any };
      h.queries.push(record);
      const nonNullColumns: string[] = [];
      const query: any = {
        where: (filter: Record<string, unknown>) => { record.filters.push(filter); return query; },
        forUpdate: () => query,
        whereNotNull: (column: string) => { nonNullColumns.push(column); return query; },
        whereIn: (_column: string, values: unknown[]) => { record.filters.push({ deviceIds: values }); return query; },
        select: async () => table === 'rmm_organization_mappings'
          ? [{ ...h.mapping }].filter(row => record.filters.every(filter => Object.entries(filter).every(([key, value]) => row[key as keyof typeof row] === value))
            && nonNullColumns.every(column => row[column as keyof typeof row] != null))
          : table === 'assets' ? h.assets : h.identities,
        first: async () => table === 'rmm_integrations' ? { integration_id: 'integration', instance_url: 'example-msp.itsm-us1.comodo.com' }
          : table === 'assets' ? h.existingAsset : table.endsWith('_assets') ? h.storedExtension : { ...h.mapping },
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
  XcitiumApiClient: class { constructor(input: unknown) { h.createClient(input); } listCompanies = h.listCompanies; listDevices = h.listDevices; getSoftwareInventory = h.software;
    getDeviceSummary = h.summary; getSecurityStatus = h.security; },
}));
vi.mock('@alga-psa/shared/rmm/sharedAssetIngestionService', () => ({ ingestNormalizedRmmDeviceSnapshot: h.ingest }));
vi.mock('@alga-psa/shared/models/assetAssignmentModel', () => ({ getOpenAssetAssignment: h.openAssignment }));
vi.mock('@alga-psa/shared/rmm/softwareInventory', () => ({ syncAssetSoftwareList: h.syncSoftware }));
vi.mock('@alga-psa/shared/rmm/autoAssignFromSignedInUser', () => ({ applyRmmSignedInUserAssignment: h.assign }));
import { buildXcitiumClient, discoverXcitiumCompanies, syncXcitiumCompany, syncXcitiumImportedDevices, syncXcitiumDeviceBatch, listXcitiumCompanyDevices } from '../../../../lib/integrations/xcitium/service';

const selection = { id: 10, uuid: '11111111-1111-4111-8111-111111111111' };
const device = { ...selection, name: 'SYNTHETIC-PC', company: { id: 1 }, owner: { email: 'owner@example.test' } };
const security = { antivirusInstalled: true, antivirus: 'active', firewall: 'active', containment: 'not_active', malware: 'none_detected',
  virusDb: 'complete', lastScanState: 'complete', lastScanAt: '2026-12-01T00:00:00.000Z' };
beforeEach(() => {
  vi.clearAllMocks(); h.openAssignment.mockReset().mockResolvedValue(null); h.software.mockReset(); h.software.mockResolvedValue(undefined); h.syncSoftware.mockReset(); h.queries = []; h.existingAsset = undefined; h.assets = [];
  h.mapping.auto_sync_assets = false; h.identities = []; h.storedExtension = undefined;
  h.summary.mockReset().mockImplementation(async ({ id, uuid }) => ({ id, uuid, osType: 3, rebootRequired: false,
    lastRebootAt: '2026-12-01T00:00:00.000Z', lastRebootReason: 'Synthetic reason' }));
  h.security.mockReset().mockResolvedValue(security);
  h.mapping.contact_assignment_mode = 'off'; h.mapping.client_id = 'client-a';
  h.secret.mockResolvedValue('synthetic-token'); h.listDevices.mockResolvedValue([device]);
  h.listCompanies.mockResolvedValue([{ id: 1, name: 'Synthetic company' }]);
  h.ingest.mockResolvedValue({ action: 'created', assetId: 'asset' }); h.assign.mockResolvedValue({ assigned: true });
  h.transaction.mockImplementation(fn => fn({ fn: { now: () => 'now' }, raw: vi.fn() }));
});

describe('Xcitium manual sync', () => {
  it('imports only the selected device from a company containing other devices', async () => {
    h.listDevices.mockResolvedValue([{ ...device, id: 11 }, device, { ...device, id: 12 }]);
    expect(await syncXcitiumCompany('tenant-a', 'mapping', 'actor', selection)).toEqual({ imported: 1, assigned: 0, softwareFailed: 0, healthFailed: 0 });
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
    expect(await syncXcitiumCompany('tenant-a', 'mapping', 'actor', { id: 10, uuid })).toEqual({ imported: 1, assigned: 0, softwareFailed: 0, healthFailed: 0 });
  });
  it('builds the client from the saved host and tenant token', async () => {
    await buildXcitiumClient('tenant-a');
    expect(h.secret).toHaveBeenCalledWith('tenant-a', 'xcitium_api_token');
    expect(h.createClient).toHaveBeenCalledWith({ instanceUrl: 'example-msp.itsm-us1.comodo.com', token: 'synthetic-token' });
  });
  it('requires a saved token before constructing the client', async () => {
    h.secret.mockResolvedValue(null);
    await expect(buildXcitiumClient('tenant-a')).rejects.toThrow('Save the Xcitium host and API token first.');
    expect(h.createClient).not.toHaveBeenCalled();
  });
  it('discovers companies without enabling sync, creating clients, or replacing existing mappings', async () => {
    await discoverXcitiumCompanies('tenant-a');
    const write = h.queries.find(q => q.patch)?.patch;
    expect(write.insert).toMatchObject({ tenant: 'tenant-a', auto_sync_assets: false, auto_create_tickets: false, contact_assignment_mode: 'off' });
    expect(Object.keys(write.merge).sort()).toEqual(['external_organization_name', 'updated_at']);
    expect(h.queries.every(q => q.tenant === 'tenant-a')).toBe(true);
  });
  it('only imports a selected mapping in this tenant and integration', async () => {
    expect(await syncXcitiumCompany('tenant-a', 'mapping', 'actor', selection)).toEqual({ imported: 1, assigned: 0, softwareFailed: 0, healthFailed: 0 });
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
  it('repairs an existing Unknown asset using the readable Windows Server OS name', async () => {
    h.existingAsset = { asset_id: 'asset', client_id: 'client-a', asset_type: 'unknown' };
    h.listDevices.mockResolvedValue([{ ...device, os_name: 'Microsoft Windows Server 2022 Standard', os_version: '10.0.20348' }]);
    await syncXcitiumCompany('tenant-a', 'mapping', 'actor', selection);
    expect(h.ingest.mock.calls[0][0].snapshot).toMatchObject({ assetType: 'server', extension: { osType: 'Microsoft Windows Server 2022 Standard' } });
  });
  it('prefers the reported serial and preserves the existing location', async () => {
    h.existingAsset = { asset_id: 'asset', client_id: 'client-a', asset_type: 'workstation', serial_number: 'LOCAL-SERIAL', location: 'Room 2' };
    h.listDevices.mockResolvedValue([{ ...device, hardware: { serial_number: 'XCITIUM-SERIAL' } }]);
    await syncXcitiumCompany('tenant-a', 'mapping', 'actor', selection);
    expect(h.ingest.mock.calls[0][0].snapshot).toMatchObject({ serialNumber: 'XCITIUM-SERIAL', location: 'Room 2' });
  });
  it('reconciles complete software inventory into the shared catalog in the same transaction', async () => {
    h.software.mockResolvedValue([{ name: 'Synthetic Application', version: '1.2', publisher: 'Test' }]);
    await syncXcitiumCompany('tenant-a', 'mapping', 'actor', selection);
    expect(h.software).toHaveBeenCalledWith(selection, expect.objectContaining({ id: 10, uuid: selection.uuid }));
    expect(h.syncSoftware).toHaveBeenCalledWith(
      h.ingest.mock.calls[0][0].knex, 'tenant-a', 'asset',
      [{ name: 'Synthetic Application', version: '1.2', publisher: 'Test' }],
      expect.any(Date), { source: 'xcitium' },
    );
  });
  it('imports the device and preserves existing inventory when its software read fails', async () => {
    h.software.mockRejectedValue(new Error('Incomplete software inventory'));
    expect(await syncXcitiumCompany('tenant-a', 'mapping', 'actor', selection)).toEqual({ imported: 1, assigned: 0, softwareFailed: 1, healthFailed: 0 });
    expect(h.ingest).toHaveBeenCalledTimes(1); expect(h.syncSoftware).not.toHaveBeenCalled();
  });
  it('does not clear software for an unsupported platform', async () => {
    expect(await syncXcitiumCompany('tenant-a', 'mapping', 'actor', selection)).toMatchObject({ softwareFailed: 0, healthFailed: 0 });
    expect(h.syncSoftware).not.toHaveBeenCalled();
  });
  it('imports a mixed batch and syncs only successful software reads, including empty inventory', async () => {
    h.listDevices.mockResolvedValue([device, { ...device, id: 11 }, { ...device, id: 12 }]);
    h.software.mockImplementation(async ({ id }) => {
      if (id === 10) throw new Error('Software unavailable');
      return id === 11 ? [] : [{ name: 'Synthetic Application' }];
    });
    h.ingest.mockImplementation(async ({ snapshot }) => ({ action: 'updated', assetId: `asset-${snapshot.externalDeviceId}` }));
    expect(await syncXcitiumDeviceBatch('tenant-a', 'mapping', 'actor', [selection, { ...selection, id: 11 }, { ...selection, id: 12 }]))
      .toEqual({ imported: 3, assigned: 0, softwareFailed: 1, healthFailed: 0 });
    expect(h.ingest).toHaveBeenCalledTimes(3);
    expect(h.syncSoftware).toHaveBeenCalledTimes(2);
    expect(h.syncSoftware).toHaveBeenCalledWith(expect.anything(), 'tenant-a', 'asset-11', [], expect.any(Date), { source: 'xcitium' });
    expect(h.syncSoftware).toHaveBeenCalledWith(
      expect.anything(), 'tenant-a', 'asset-12', [{ name: 'Synthetic Application' }],
      expect.any(Date), { source: 'xcitium' },
    );
  });
  it('does not read software or assign contacts for deleted devices', async () => {
    h.mapping.contact_assignment_mode = 'auto';
    h.listDevices.mockResolvedValue([{ ...device, is_deleted: true, logged_in_user: 'HOST\\user' }]);
    h.ingest.mockResolvedValue({ action: 'marked_deleted', assetId: 'asset' });
    expect(await syncXcitiumCompany('tenant-a', 'mapping', 'actor', selection)).toEqual({ imported: 0, assigned: 0, softwareFailed: 0, healthFailed: 0 });
    expect(h.software).not.toHaveBeenCalled(); expect(h.assign).not.toHaveBeenCalled();
    expect(h.summary).not.toHaveBeenCalled(); expect(h.security).not.toHaveBeenCalled();
    expect(h.openAssignment).not.toHaveBeenCalled();
  });
  it('reconciles verified empty inventory and rolls back catalog failures', async () => {
    h.software.mockResolvedValue([]);
    h.syncSoftware.mockRejectedValue(new Error('Catalog write failed'));
    await expect(syncXcitiumCompany('tenant-a', 'mapping', 'actor', selection)).rejects.toThrow('Catalog write');
    expect(h.syncSoftware).toHaveBeenCalledWith(expect.anything(), 'tenant-a', 'asset', [], expect.any(Date), { source: 'xcitium' });
    expect(h.queries.every(q => !q.patch)).toBe(true);
  });
  it('uses guarded assignment only after opt-in, without writing owner as current user', async () => {
    h.mapping.contact_assignment_mode = 'auto';
    expect(await syncXcitiumCompany('tenant-a', 'mapping', 'actor', selection)).toEqual({ imported: 1, assigned: 1, softwareFailed: 0, healthFailed: 0 });
    expect(h.assign).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ tenant: 'tenant-a', clientId: 'client-a',
      provider: 'xcitium', currentUser: 'owner@example.test', actorUserId: 'actor' }));
    expect(h.ingest.mock.calls[0][0].snapshot.extension.currentUser).toBeUndefined();
  });
  it.each([undefined, null, '', '   '])('falls back to owner email for an absent signed-in user: %s', async logged_in_user => {
    h.mapping.contact_assignment_mode = 'auto';
    h.listDevices.mockResolvedValue([{ ...device, logged_in_user }]);
    expect(await syncXcitiumCompany('tenant-a', 'mapping', 'actor', selection)).toMatchObject({ assigned: 1 });
    expect(h.assign).toHaveBeenCalledTimes(1);
    expect(h.assign).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ currentUser: device.owner.email }));
  });
  it('does not count an owner fallback that leaves the assignment unchanged', async () => {
    h.mapping.contact_assignment_mode = 'auto'; h.assign.mockResolvedValue({ assigned: false });
    expect(await syncXcitiumCompany('tenant-a', 'mapping', 'actor', selection)).toMatchObject({ assigned: 0 });
  });
  it.each([
    { before: null, after: { source: 'rmm', contact_name_id: 'contact-a' }, assigned: 1 },
    { before: { source: 'rmm', contact_name_id: 'contact-a' }, after: { source: 'rmm', contact_name_id: 'contact-b' }, assigned: 1 },
    { before: { source: 'rmm', contact_name_id: 'contact-a' }, after: { source: 'rmm', contact_name_id: 'contact-a' }, assigned: 0 },
    { before: { source: 'manual', contact_name_id: 'contact-a' }, after: { source: 'manual', contact_name_id: 'contact-a' }, assigned: 0 },
    { before: null, after: null, assigned: 0 },
  ])('counts shared ingestion assignment changes without assigning again: %s', async ({ before, after, assigned }) => {
    h.mapping.contact_assignment_mode = 'auto';
    h.existingAsset = { asset_id: 'asset', client_id: 'client-a', asset_type: 'workstation' };
    h.listDevices.mockResolvedValue([{ ...device, logged_in_user: 'HOST\\user' }]);
    h.openAssignment.mockResolvedValueOnce(before).mockResolvedValueOnce(after);
    h.ingest.mockResolvedValue({ action: 'updated', assetId: 'asset' });
    expect(await syncXcitiumCompany('tenant-a', 'mapping', 'actor', selection)).toMatchObject({ assigned });
    expect(h.ingest.mock.calls[0][0].snapshot.extension.currentUser).toBe('HOST\\user');
    expect(h.openAssignment).toHaveBeenCalledTimes(2);
    expect(h.assign).not.toHaveBeenCalled();
  });
  it('counts a signed-in-user assignment on a new asset', async () => {
    h.mapping.contact_assignment_mode = 'auto';
    h.listDevices.mockResolvedValue([{ ...device, logged_in_user: 'user@example.test' }]);
    h.openAssignment.mockResolvedValue({ source: 'rmm', contact_name_id: 'contact-a' });
    expect(await syncXcitiumCompany('tenant-a', 'mapping', 'actor', selection)).toMatchObject({ assigned: 1 });
    expect(h.openAssignment).toHaveBeenCalledTimes(1); expect(h.assign).not.toHaveBeenCalled();
  });
  it.each(['off', 'suggest'])('leaves signed-in-user assignment to ingestion in %s mode', async mode => {
    h.mapping.contact_assignment_mode = mode;
    h.listDevices.mockResolvedValue([{ ...device, logged_in_user: 'user@example.test' }]);
    expect(await syncXcitiumCompany('tenant-a', 'mapping', 'actor', selection)).toMatchObject({ assigned: 0 });
    expect(h.openAssignment).not.toHaveBeenCalled(); expect(h.assign).not.toHaveBeenCalled();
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
  it('does nothing for a mapped company without imported devices', async () => {
    expect(await syncXcitiumImportedDevices('tenant-a', 'integration')).toEqual({ devicesProcessed: 0 });
    expect(h.listDevices).not.toHaveBeenCalled();
  });
  it.each([false, true])('refreshes imported UUIDs regardless of the legacy auto-sync flag (%s), without importing other devices', async autoSync => {
    h.mapping.auto_sync_assets = autoSync;
    h.identities = [{ external_entity_id: '10', metadata: { uuid: selection.uuid } }];
    h.listDevices.mockResolvedValue([device, { ...device, id: 11 }]);
    expect(await syncXcitiumImportedDevices('tenant-a', 'integration')).toEqual({ devicesProcessed: 1 });
    expect(h.ingest).toHaveBeenCalledTimes(1);
    expect(h.ingest.mock.calls[0][0].snapshot.externalDeviceId).toBe('10');
  });
  it('skips unmapped companies even when they have imported devices', async () => {
    h.mapping.client_id = null as any;
    h.identities = [{ external_entity_id: '10', metadata: { uuid: selection.uuid } }];
    expect(await syncXcitiumImportedDevices('tenant-a', 'integration')).toEqual({ devicesProcessed: 0 });
    expect(h.listDevices).not.toHaveBeenCalled(); expect(h.ingest).not.toHaveBeenCalled();
    expect(h.queries.some(query => query.table === 'tenant_external_entity_mappings')).toBe(false);
  });
  it('fails before any import if a stored UUID is missing', async () => {
    h.identities = [{ external_entity_id: '10', metadata: { uuid: selection.uuid } }, { external_entity_id: '11', metadata: {} }];
    await expect(syncXcitiumImportedDevices('tenant-a', 'integration')).rejects.toThrow('Re-import');
    expect(h.listDevices).not.toHaveBeenCalled(); expect(h.ingest).not.toHaveBeenCalled();
  });
  it('does not advance a successful result when inventory retrieval fails', async () => {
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
      .toEqual({ imported: 2, assigned: 0, softwareFailed: 0, healthFailed: 0 });
    expect(h.listDevices).toHaveBeenCalledTimes(1); expect(h.transaction).toHaveBeenCalledTimes(1);
    expect(h.ingest.mock.calls.map(call => call[0].snapshot.externalDeviceId)).toEqual(['10', '11']);
  });
  it.each([[[]], [[selection, selection]], [Array.from({ length: 201 }, (_, i) => ({ ...selection, id: i + 1 }))]])('rejects invalid batch bounds before upstream access', async selections => {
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
  h.identities = [10, 11].map(id => ({ external_entity_id: String(id), metadata: { uuid: selection.uuid } }));
  h.listDevices.mockResolvedValue([device, { ...device, id: 11 }, { ...device, id: 12 }]);
  expect(await syncXcitiumImportedDevices('tenant-a', 'integration')).toEqual({ devicesProcessed: 2 });
  expect(h.listDevices).toHaveBeenCalledTimes(1);
  expect(h.ingest.mock.calls.map(call => call[0].snapshot.externalDeviceId)).toEqual(['10', '11']);
});

it('returns a readable operating-system name in the device browser', async () => {
  h.listDevices.mockResolvedValue([{ ...device, os_name: 'Microsoft Windows 11 Pro (x64)', os_version: '10.0.26200' }]);
  expect((await listXcitiumCompanyDevices('tenant-a', 'mapping')).devices[0].os).toBe('Microsoft Windows 11 Pro (x64)');
});

describe('Xcitium reboot and security status sync', () => {
  const stored = { last_reboot_at: new Date('2026-11-01T00:00:00Z'), antivirus_status: 'at_risk',
    system_info: { rebootRequired: true, lastRebootReason: 'Stored reason', antivirusState: 'not_active', malwareStatus: 'requires_attention',
      firewallStatus: 'error', containmentStatus: 'active', virusDbState: 'failed', lastScanState: 'failed', lastScanAt: '2026-10-01T00:00:00.000Z',
      patchesStatusRaw: 9 } };
  const existing = { asset_id: 'asset', client_id: 'client-a', asset_type: 'workstation' };
  const ext = () => h.ingest.mock.calls[0][0].snapshot.extension;
  beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date('2026-12-08T00:00:00Z')); });
  afterEach(() => { vi.useRealTimers(); });

  it('maps fresh reboot and security reads with one summary request per device', async () => {
    h.listDevices.mockResolvedValue([{ ...device, is_online: true, is_ces_installed: true }, { ...device, id: 11 }, { ...device, id: 12 }]);
    h.ingest.mockImplementation(async ({ snapshot }) => ({ action: 'updated', assetId: `asset-${snapshot.externalDeviceId}` }));
    expect(await syncXcitiumDeviceBatch('tenant-a', 'mapping', 'actor', [selection, { ...selection, id: 11 }, { ...selection, id: 12 }]))
      .toMatchObject({ imported: 3, healthFailed: 0 });
    expect(h.summary).toHaveBeenCalledTimes(3);
    expect(h.summary.mock.calls.map(([call]) => call.id).sort()).toEqual([10, 11, 12]);
    expect(h.security).toHaveBeenCalledTimes(3);
    for (const [, summary] of h.software.mock.calls) expect(summary).toMatchObject({ osType: 3 });
    expect(ext()).toMatchObject({ lastRebootAt: '2026-12-01T00:00:00.000Z', antivirusStatus: 'active', antivirusProduct: 'Xcitium Client Security',
      systemInfo: { rebootRequired: false, lastRebootReason: 'Synthetic reason', malwareStatus: 'none_detected', containmentStatus: 'not_active' } });
    expect(ext().uptimeSeconds).toBe(7 * 86400);
    expect(h.queries.some(q => q.table.endsWith('_assets'))).toBe(false);
  });
  it('keeps stored values and skips dependent reads when the summary fails', async () => {
    h.existingAsset = existing; h.storedExtension = stored;
    h.listDevices.mockResolvedValue([{ ...device, is_online: true }]);
    h.summary.mockRejectedValue(new Error('HTTP 500'));
    expect(await syncXcitiumCompany('tenant-a', 'mapping', 'actor', selection)).toEqual({ imported: 1, assigned: 0, softwareFailed: 1, healthFailed: 1 });
    expect(h.software).not.toHaveBeenCalled(); expect(h.security).not.toHaveBeenCalled();
    expect(h.queries.find(q => q.table === 'workstation_assets')?.filters).toContainEqual({ asset_id: 'asset' });
    expect(ext()).toMatchObject({ lastRebootAt: '2026-11-01T00:00:00.000Z', antivirusStatus: 'at_risk',
      systemInfo: { rebootRequired: true, lastRebootReason: 'Stored reason', malwareStatus: 'requires_attention', lastScanAt: '2026-10-01T00:00:00.000Z' } });
    expect(ext().uptimeSeconds).toBe(37 * 86400);
    expect(ext().systemInfo.patchesStatusRaw).toBeUndefined();
  });
  it('keeps only the stored security values when the security read fails', async () => {
    h.existingAsset = { ...existing, asset_type: 'server' }; h.storedExtension = { ...stored, system_info: JSON.stringify(stored.system_info) };
    h.security.mockRejectedValue(new Error('count 0'));
    expect(await syncXcitiumCompany('tenant-a', 'mapping', 'actor', selection)).toMatchObject({ softwareFailed: 0, healthFailed: 1 });
    expect(h.queries.some(q => q.table === 'server_assets')).toBe(true);
    expect(ext()).toMatchObject({ lastRebootAt: '2026-12-01T00:00:00.000Z', antivirusStatus: 'at_risk',
      systemInfo: { rebootRequired: false, lastRebootReason: 'Synthetic reason', firewallStatus: 'error', virusDbState: 'failed' } });
    expect(ext().uptimeSeconds).toBeUndefined();
  });
  it('isolates one device failure in a batch without failing the others', async () => {
    h.existingAsset = existing; h.storedExtension = stored;
    h.listDevices.mockResolvedValue([device, { ...device, id: 11 }]);
    h.security.mockImplementation(async id => { if (id === 10) throw new Error('invalid body'); return security; });
    h.ingest.mockImplementation(async ({ snapshot }) => ({ action: 'updated', assetId: `asset-${snapshot.externalDeviceId}` }));
    expect(await syncXcitiumDeviceBatch('tenant-a', 'mapping', 'actor', [selection, { ...selection, id: 11 }]))
      .toEqual({ imported: 2, assigned: 0, softwareFailed: 0, healthFailed: 1 });
    const [first, second] = h.ingest.mock.calls.map(call => call[0].snapshot.extension);
    expect(first.antivirusStatus).toBe('at_risk');
    expect(second.antivirusStatus).toBe('active');
  });
  it('leaves health unset for a new asset whose reads failed', async () => {
    h.summary.mockRejectedValue(new Error('identity'));
    expect(await syncXcitiumCompany('tenant-a', 'mapping', 'actor', selection)).toMatchObject({ imported: 1, healthFailed: 1 });
    expect(ext()).toMatchObject({ lastRebootAt: undefined, uptimeSeconds: undefined, antivirusStatus: undefined });
    expect(h.queries.some(q => q.table.endsWith('_assets'))).toBe(false);
  });
});
