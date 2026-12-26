import { tenantDb } from '@alga-psa/db';
import type { RmmAssetDeviceActions, RmmAssetDeviceRef } from '@alga-psa/integrations/lib/rmm/assetDeviceActions';
import { buildXcitiumClient, syncXcitiumCompany } from './service';
import { xcitiumDeviceSelectionSchema } from './deviceIdentity';
import { XcitiumError } from './contracts';

/** Resolve the stored, tenant-scoped identity before requesting a fresh launch link. */
async function resolveIdentity(ref: RmmAssetDeviceRef) {
  const { knex, integration, client } = await buildXcitiumClient(ref.tenant);
  const db = tenantDb(knex, ref.tenant);
  const asset = await db.table('assets').where({ asset_id: ref.assetId, rmm_provider: 'xcitium', rmm_device_id: ref.deviceId }).first('client_id');
  const identity = await db.table('tenant_external_entity_mappings').where({
    integration_type: 'xcitium', alga_entity_type: 'asset', alga_entity_id: ref.assetId, external_entity_id: ref.deviceId,
  }).first('external_realm_id', 'metadata');
  const selection = xcitiumDeviceSelectionSchema.safeParse({ id: Number(ref.deviceId), uuid: identity?.metadata?.uuid });
  if (!asset || !identity || !selection.success) {
    throw new XcitiumError('Re-import this device to verify its Xcitium identity before using device actions.');
  }
  const mapping = await db.table('rmm_organization_mappings').where({
    integration_id: integration.integration_id, external_organization_id: identity.external_realm_id,
  }).first('mapping_id', 'client_id');
  if (!mapping?.client_id || mapping.client_id !== asset.client_id) {
    throw new XcitiumError('The Xcitium company mapping no longer matches this asset’s client.');
  }
  return { client, selection: selection.data, mappingId: mapping.mapping_id, companyId: Number(identity.external_realm_id) };
}

export const xcitiumAssetDeviceActions: RmmAssetDeviceActions = {
  async refresh(ref) {
    const { mappingId, selection } = await resolveIdentity(ref);
    await syncXcitiumCompany(ref.tenant, mappingId, undefined, selection);
  },
  async remoteControlTypes(ref) {
    try {
      await resolveIdentity(ref); // Local reads only; opening the menu generates no session link.
      return ['splashtop']; // Shared Remote Desktop slot, as used by Datto and Tactical.
    } catch {
      return [];
    }
  },
  async remoteControlUrl(ref, type) {
    if (type !== 'splashtop') return null;
    const { client, companyId, selection } = await resolveIdentity(ref);
    return client.getRemoteControlUrl(companyId, selection);
  },
  async reboot() {
    throw new XcitiumError('Reboot is not supported by the Xcitium integration.');
  },
};
