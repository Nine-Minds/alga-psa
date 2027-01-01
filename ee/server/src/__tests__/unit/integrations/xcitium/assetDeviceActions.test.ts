import { beforeEach, describe, expect, it, vi } from 'vitest';
const h = vi.hoisted(() => ({
  asset: { client_id: 'client-a' } as any,
  identity: { external_realm_id: '3', metadata: { uuid: '11111111-1111-4111-8111-111111111111' } } as any,
  mapping: { mapping_id: 'mapping', client_id: 'client-a' } as any,
  filters: [] as any[], remote: vi.fn(), sync: vi.fn(),
}));
vi.mock('@alga-psa/db', () => ({ tenantDb: (_knex: unknown, tenant: string) => ({ table: (table: string) => ({
  where: (filter: unknown) => { h.filters.push({ tenant, table, filter }); return { first: async () =>
    table === 'assets' ? h.asset : table === 'tenant_external_entity_mappings' ? h.identity : h.mapping }; },
}) }) }));
vi.mock('../../../../lib/integrations/xcitium/service', () => ({
  buildXcitiumClient: async () => ({ knex: {}, integration: { integration_id: 'integration' }, client: { getRemoteControlUrl: h.remote } }),
  syncXcitiumCompany: h.sync,
}));
import { xcitiumAssetDeviceActions as actions } from '../../../../lib/integrations/xcitium/assetDeviceActions';
const ref = { tenant: 'tenant-a', assetId: 'asset-a', deviceId: '969', assetName: 'Synthetic device' };
beforeEach(() => {
  vi.clearAllMocks(); h.filters = [];
  h.asset = { client_id: 'client-a' }; h.mapping = { mapping_id: 'mapping', client_id: 'client-a' };
  h.identity = { external_realm_id: '3', metadata: { uuid: '11111111-1111-4111-8111-111111111111' } };
  h.remote.mockResolvedValue('crcc://synthetic');
});
describe('Xcitium asset actions', () => {
  it('offers remote desktop without an upstream request', async () => {
    expect(await actions.remoteControlTypes!(ref)).toEqual(['splashtop']);
    expect(h.remote).not.toHaveBeenCalled();
  });
  it('resolves identity from tenant-scoped records and sends the exact stored UUID', async () => {
    expect(await actions.remoteControlUrl!(ref, 'splashtop')).toBe('crcc://synthetic');
    expect(h.remote).toHaveBeenCalledWith(3, { id: 969, uuid: h.identity.metadata.uuid });
    expect(h.filters.every(item => item.tenant === 'tenant-a')).toBe(true);
    expect(h.filters).toContainEqual({ tenant: 'tenant-a', table: 'tenant_external_entity_mappings', filter: {
      integration_type: 'xcitium', alga_entity_type: 'asset', alga_entity_id: 'asset-a', external_entity_id: '969',
    } });
  });
  it.each(['missing-uuid', 'missing-asset', 'moved-client', 'unmapped'])('refuses remote access for %s', async failure => {
    if (failure === 'missing-uuid') h.identity.metadata = {};
    if (failure === 'missing-asset') h.asset = undefined;
    if (failure === 'moved-client') h.asset.client_id = 'other-client';
    if (failure === 'unmapped') h.mapping.client_id = null;
    expect(await actions.remoteControlTypes!(ref)).toEqual([]);
    await expect(actions.remoteControlUrl!(ref, 'splashtop')).rejects.toThrow();
    expect(h.remote).not.toHaveBeenCalled();
  });
  it('refreshes only the stored identity', async () => {
    await actions.refresh(ref);
    expect(h.sync).toHaveBeenCalledWith('tenant-a', 'mapping', undefined, { id: 969, uuid: h.identity.metadata.uuid });
  });
  it('does not offer scripts, reboot, or other remote protocols', async () => {
    expect(actions.runScript).toBeUndefined();
    await expect(actions.reboot(ref)).rejects.toThrow('not supported');
    expect(await actions.remoteControlUrl!(ref, 'shell')).toBeNull();
    expect(h.remote).not.toHaveBeenCalled();
  });
});
