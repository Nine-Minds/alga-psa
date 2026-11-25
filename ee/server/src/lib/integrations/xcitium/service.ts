import { createTenantKnex, tenantDb } from '@alga-psa/db';
import { getSecretProviderInstance } from '@alga-psa/core/secrets';
import { ingestNormalizedRmmDeviceSnapshot } from '@alga-psa/shared/rmm/sharedAssetIngestionService';
import { applyRmmSignedInUserAssignment } from '@alga-psa/shared/rmm/autoAssignFromSignedInUser';
import { mapXcitiumDevice } from './mappers';
import { assertXcitiumPreviewEnabled, XCITIUM_TOKEN_SECRET, XcitiumError } from './contracts';
import { XcitiumApiClient } from './xcitiumApiClient';
import { xcitiumDeviceSelectionSchema, xcitiumUuid, type XcitiumDeviceSelection } from './deviceIdentity';

export async function buildXcitiumClient(tenant: string) {
  assertXcitiumPreviewEnabled();
  const { knex } = await createTenantKnex();
  const integration = await tenantDb(knex, tenant).table('rmm_integrations').where({ provider: 'xcitium' }).first();
  const secrets = await getSecretProviderInstance();
  const token = await secrets.getTenantSecret(tenant, XCITIUM_TOKEN_SECRET);
  if (!integration?.instance_url || !token) throw new XcitiumError('Save the Xcitium host and API token first.');
  return { knex, integration, client: new XcitiumApiClient({ instanceUrl: integration.instance_url, token }) };
}

export async function discoverXcitiumCompanies(tenant: string) {
  const { knex, integration, client } = await buildXcitiumClient(tenant);
  const companies = await client.listCompanies();
  await knex.transaction(async trx => {
    await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [`${tenant}:xcitium:configuration`]);
    const db = tenantDb(trx, tenant);
    const current = await db.table('rmm_integrations').where({ provider: 'xcitium' }).first('instance_url');
    if (current?.instance_url !== integration.instance_url) throw new XcitiumError('The Xcitium host changed. Please retry company discovery.');
    for (const company of companies) {
      await db.table('rmm_organization_mappings').insert({
        tenant, integration_id: integration.integration_id,
        external_organization_id: String(company.id), external_organization_name: company.name,
        auto_sync_assets: false, auto_create_tickets: false, contact_assignment_mode: 'off',
      }).onConflict(['tenant', 'integration_id', 'external_organization_id'])
        .merge({ external_organization_name: company.name, updated_at: trx.fn.now() });
    }
  });
  return companies.length;
}

/** Manual test-device import only. No scheduler is registered by this preview. */
export async function syncXcitiumCompany(tenant: string, mappingId: string, actorUserId: string, selection: XcitiumDeviceSelection) {
  const selected = xcitiumDeviceSelectionSchema.safeParse(selection);
  if (!selected.success) throw new XcitiumError('Enter the test device ID and UUID before importing.');
  const { knex, integration, client } = await buildXcitiumClient(tenant);
  const db = tenantDb(knex, tenant);
  const mapping = await db.table('rmm_organization_mappings')
    .where({ integration_id: integration.integration_id, mapping_id: mappingId }).first();
  if (!mapping?.client_id) throw new XcitiumError('Map this Xcitium company to an Alga client first.');
  // The documented API still reads company inventory. Restrict writes to the
  // explicitly selected identity; this is not an upstream permission boundary.
  const inventory = await client.listDevices(Number(mapping.external_organization_id));
  const devices = inventory.filter(device => device.id === selected.data.id);
  const reportedUuid = xcitiumUuid.safeParse(devices[0]?.uuid);
  if (devices.length !== 1 || !reportedUuid.success || reportedUuid.data !== selected.data.uuid
    || String(devices[0].company.id) !== String(mapping.external_organization_id)) {
    throw new XcitiumError('The selected device ID and UUID were not found together in this company. No devices were imported.');
  }
  return knex.transaction(async trx => {
    const scoped = tenantDb(trx, tenant);
    const current = await scoped.table('rmm_organization_mappings')
      .where({ integration_id: integration.integration_id, mapping_id: mappingId }).forUpdate().first();
    if (!current || current.client_id !== mapping.client_id) throw new XcitiumError('The company mapping changed. Please retry the sync.');
    let imported = 0;
    let assigned = 0;
    for (const device of devices) {
      const snapshot = mapXcitiumDevice(device, integration.integration_id);
      const existing = await scoped.table('assets').where({ rmm_provider: 'xcitium', rmm_device_id: String(device.id) })
        .first('asset_id', 'asset_type', 'client_id', 'serial_number', 'location');
      // Public v1 has neither serial nor location; preserve technician-entered
      // values because shared ingestion treats omitted values as empty strings.
      if (existing) {
        snapshot.serialNumber = existing.serial_number;
        snapshot.location = existing.location;
        if (snapshot.assetType === 'unknown') snapshot.assetType = existing.asset_type;
      }
      const result = await ingestNormalizedRmmDeviceSnapshot({
        tenant, knex: trx, resolvedClientId: current.client_id,
        snapshot,
      });
      if (result.action === 'failed') throw new XcitiumError('A device could not be imported. The company sync was rolled back.');
      if (result.action === 'created' || result.action === 'updated') imported++;
      if (result.assetId && (!existing || existing.client_id === current.client_id)
        && !device.is_deleted && device.owner?.email && current.contact_assignment_mode === 'auto') {
        // Reuse the assignment guards (manual ownership and shared workspaces
        // win). This identity is used ONLY for assignment, never current_user.
        const assignment = await applyRmmSignedInUserAssignment(trx, {
          tenant, assetId: result.assetId, clientId: current.client_id,
          integrationId: integration.integration_id, provider: 'xcitium', mode: 'auto',
          currentUser: device.owner.email, actorUserId,
        });
        if (assignment.assigned) assigned++;
      }
    }
    await scoped.table('rmm_organization_mappings').where({ mapping_id: mappingId })
      .update({ last_synced_at: trx.fn.now(), updated_at: trx.fn.now() });
    await scoped.table('rmm_integrations').where({ integration_id: integration.integration_id })
      .update({ last_sync_at: trx.fn.now(), sync_status: 'completed', sync_error: null, updated_at: trx.fn.now() });
    return { imported, assigned };
  });
}
