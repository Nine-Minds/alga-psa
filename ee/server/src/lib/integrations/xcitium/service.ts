import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import { getSecretProviderInstance } from '@alga-psa/core/secrets';
import { ingestNormalizedRmmDeviceSnapshot } from '@alga-psa/shared/rmm/sharedAssetIngestionService';
import { applyRmmSignedInUserAssignment } from '@alga-psa/shared/rmm/autoAssignFromSignedInUser';
import { getOpenAssetAssignment } from '@alga-psa/shared/models/assetAssignmentModel';
import { syncAssetSoftwareList } from '@alga-psa/shared/rmm/softwareInventory';
import { mapXcitiumDevice, getXcitiumOsName, carryForwardXcitiumHealth, type XcitiumDeviceHealth } from './mappers';
import { XCITIUM_TOKEN_SECRET, XcitiumError } from './contracts';
import { XcitiumApiClient } from './xcitiumApiClient';
import { xcitiumDeviceSelectionSchema, xcitiumDeviceSelectionsSchema, XCITIUM_IMPORT_BATCH_LIMIT, xcitiumUuid, type XcitiumDeviceSelection } from './deviceIdentity';

export async function buildXcitiumClient(tenant: string) {
  const { knex } = await createTenantKnex();
  // Preserve PostgreSQL's microsecond precision for optimistic concurrency.
  // A JS Date truncates it to milliseconds and cannot round-trip unchanged rows.
  const integration = await tenantDb(knex, tenant).table('rmm_integrations').where({ provider: 'xcitium' })
    .first('*', knex.raw('updated_at::text AS configuration_version'));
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
        .merge({ external_organization_name: company.name, updated_at: new Date().toISOString() });
    }
  });
  return companies.length;
}

/** Import or refresh one identity explicitly selected by an operator. */
export async function syncXcitiumCompany(tenant: string, mappingId: string, actorUserId: string | undefined, selection: XcitiumDeviceSelection) {
  const selected = xcitiumDeviceSelectionSchema.safeParse(selection);
  if (!selected.success) throw new XcitiumError('Enter the test device ID and UUID before importing.');
  return syncXcitiumDeviceBatch(tenant, mappingId, actorUserId, [selected.data]);
}

/** Read all validated company inventory without importing or enrolling anything. */
export async function listXcitiumCompanyDevices(tenant: string, mappingId: string) {
  const { knex, integration, client } = await buildXcitiumClient(tenant);
  const db = tenantDb(knex, tenant);
  const mapping = await db.table('rmm_organization_mappings')
    .where({ integration_id: integration.integration_id, mapping_id: mappingId }).first();
  if (!mapping) throw new XcitiumError('Company mapping not found.');
  const inventory = await client.listDevices(Number(mapping.external_organization_id));
  type ImportedAsset = { asset_id: string; rmm_device_id: string; client_id: string | null };
  const assets: ImportedAsset[] = inventory.length ? await db.table('assets').where({ rmm_provider: 'xcitium' })
    .whereIn('rmm_device_id', inventory.map(device => String(device.id))).select('asset_id', 'rmm_device_id', 'client_id') : [];
  const assetsById = new Map<string, { asset_id: string; client_id: string | null }>(assets.map(asset => [asset.rmm_device_id, asset]));
  return {
    clientId: mapping.client_id as string | null,
    devices: inventory.map(device => {
      const asset = assetsById.get(String(device.id));
      return {
        id: device.id, uuid: device.uuid ?? null, name: device.friendly_name || device.name,
        os: getXcitiumOsName(device) ?? '', online: device.is_online ?? null,
        ownerEmail: device.owner?.email ?? '', deleted: Boolean(device.is_deleted),
        assetId: asset?.asset_id ?? null, differentClient: Boolean(asset && asset.client_id !== mapping.client_id),
      };
    }),
  };
}

/** Validate every selected identity before one atomic import, using a single inventory read. */
export async function syncXcitiumDeviceBatch(
  tenant: string, mappingId: string, actorUserId: string | undefined, selections: XcitiumDeviceSelection[],
  options: { expectedClientId?: string } = {},
) {
  const selected = xcitiumDeviceSelectionsSchema.safeParse(selections);
  if (!selected.success) throw new XcitiumError('Select between 1 and 200 distinct devices to import.');
  const { knex, integration, client } = await buildXcitiumClient(tenant);
  const db = tenantDb(knex, tenant);
  const mapping = await db.table('rmm_organization_mappings')
    .where({ integration_id: integration.integration_id, mapping_id: mappingId }).first();
  if (!mapping?.client_id) throw new XcitiumError('Map this Xcitium company to an Alga client first.');
  if (options.expectedClientId !== undefined && mapping.client_id !== options.expectedClientId) {
    throw new XcitiumError('The company mapping changed. Reload the device list before importing.');
  }
  // The documented API still reads company inventory. Restrict writes to the
  // explicitly selected identity; this is not an upstream permission boundary.
  const inventory = await client.listDevices(Number(mapping.external_organization_id));
  const devices = selected.data.map(selection => {
    const matches = inventory.filter(device => device.id === selection.id);
    const device = matches[0];
    const reportedUuid = xcitiumUuid.safeParse(device?.uuid);
    if (matches.length !== 1 || !reportedUuid.success || reportedUuid.data !== selection.uuid
      || String(device.company.id) !== String(mapping.external_organization_id)) {
      throw new XcitiumError('A selected device ID and UUID were not found together in this company. Reload the device list. No devices were imported.');
    }
    if (options.expectedClientId !== undefined && device.is_deleted) {
      throw new XcitiumError('A selected device was deleted in Xcitium. Reload the device list. No devices were imported.');
    }
    return device;
  });
  // Fetch and validate complete inventories before opening the write transaction.
  // Bounded workers avoid flooding the API when importing a large selection.
  const observedAt = new Date();
  const software = new Map<number, Awaited<ReturnType<XcitiumApiClient['getSoftwareInventory']>>>();
  const health = new Map<number, XcitiumDeviceHealth>();
  let softwareFailed = 0;
  let healthFailed = 0;
  let nextDevice = 0;
  await Promise.all(Array.from({ length: Math.min(4, devices.length) }, async () => {
    while (nextDevice < devices.length) {
      const device = devices[nextDevice++];
      if (device.is_deleted) continue;
      const identity = { id: device.id, uuid: device.uuid! };
      const reads: XcitiumDeviceHealth = {};
      health.set(device.id, reads);
      try {
        reads.summary = await client.getDeviceSummary(identity);
      } catch {
        // Software and security status are not read for an unverified identity.
        softwareFailed++; healthFailed++;
        continue;
      }
      try {
        software.set(device.id, await client.getSoftwareInventory(identity, reads.summary));
      } catch {
        softwareFailed++;
      }
      try {
        reads.security = await client.getSecurityStatus(device.id);
      } catch {
        healthFailed++;
      }
    }
  }));
  return withTransaction(knex, async trx => {
    const scoped = tenantDb(trx, tenant);
    const current = await scoped.table('rmm_organization_mappings')
      .where({ integration_id: integration.integration_id, mapping_id: mappingId }).forUpdate().first();
    if (!current || current.client_id !== mapping.client_id) throw new XcitiumError('The company mapping changed. Please retry the sync.');
    let imported = 0;
    let assigned = 0;
    for (const device of devices) {
      const reads = health.get(device.id) ?? {};
      const snapshot = mapXcitiumDevice(device, integration.integration_id, reads);
      const existing = await scoped.table('assets').where({ rmm_provider: 'xcitium', rmm_device_id: String(device.id) })
        .first('asset_id', 'asset_type', 'client_id', 'serial_number', 'location');
      if (options.expectedClientId !== undefined && existing && existing.client_id !== current.client_id) {
        throw new XcitiumError('A selected device belongs to another Alga client. Review its asset mapping before importing.');
      }
      // Ingestion clears absent serial/location values, so preserve local fallbacks.
      if (existing) {
        snapshot.serialNumber ??= existing.serial_number;
        snapshot.location = existing.location;
        if (snapshot.assetType === 'unknown') snapshot.assetType = existing.asset_type;
      }
      // Deleted devices are only marked deleted; their extension row is not rewritten.
      const extensionTable = existing?.asset_type === 'server' ? 'server_assets'
        : existing?.asset_type === 'workstation' ? 'workstation_assets' : undefined;
      if (extensionTable && !device.is_deleted && (!reads.summary || !reads.security)) {
        const stored = await scoped.table(extensionTable).where({ asset_id: existing.asset_id })
          .first('last_reboot_at', 'antivirus_status', 'system_info');
        if (stored) {
          carryForwardXcitiumHealth(snapshot, stored, { summary: !reads.summary, security: !reads.security }, device.is_online === true);
        }
      }
      const trackAssignment = Boolean(snapshot.extension?.currentUser) && !device.is_deleted
        && current.contact_assignment_mode === 'auto';
      const previousAssignment = trackAssignment && existing?.asset_id
        ? await getOpenAssetAssignment(trx, tenant, existing.asset_id) : null;
      const result = await ingestNormalizedRmmDeviceSnapshot({
        tenant, knex: trx, resolvedClientId: current.client_id,
        snapshot,
      });
      if (result.action === 'failed') throw new XcitiumError('A device could not be imported. The company sync was rolled back.');
      const inventory = software.get(device.id);
      if (result.assetId && inventory !== undefined && (result.action === 'created' || result.action === 'updated')) {
        await syncAssetSoftwareList(trx, tenant, result.assetId, inventory, observedAt, { source: 'xcitium' });
      }
      if (result.action === 'created' || result.action === 'updated') imported++;
      if (trackAssignment && result.assetId && (result.action === 'created' || result.action === 'updated')) {
        // Shared ingestion owns signed-in-user assignment; only observe its result.
        const assignment = await getOpenAssetAssignment(trx, tenant, result.assetId);
        if (assignment?.source === 'rmm' && assignment.contact_name_id !== previousAssignment?.contact_name_id) assigned++;
      }
      if (result.assetId && (!existing || existing.client_id === current.client_id)
        && !snapshot.extension?.currentUser && !device.is_deleted && device.owner?.email && current.contact_assignment_mode === 'auto') {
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
    return { imported, assigned, softwareFailed, healthFailed };
  });
}

/** Scheduled refresh is restricted to identities already imported by an operator.
 * Discovering or mapping a company never imports its other devices implicitly.
 */
export async function syncXcitiumImportedDevices(tenant: string, integrationId: string) {
  const { knex, integration } = await buildXcitiumClient(tenant);
  if (integration.integration_id !== integrationId) throw new XcitiumError('Xcitium integration changed.');
  const db = tenantDb(knex, tenant);
  const mappings = await db.table('rmm_organization_mappings')
    .where({ integration_id: integrationId }).whereNotNull('client_id')
    .select('mapping_id', 'external_organization_id');
  let devicesProcessed = 0;
  for (const mapping of mappings) {
    const identities = await db.table('tenant_external_entity_mappings').where({
      integration_type: 'xcitium', alga_entity_type: 'asset', external_realm_id: mapping.external_organization_id,
    }).select('external_entity_id', 'metadata');
    // Validate the scope before processing any member of it.
    const selections = identities.map((identity: { external_entity_id: string; metadata?: { uuid?: string } }) => {
      const selected = xcitiumDeviceSelectionSchema.safeParse({ id: Number(identity.external_entity_id), uuid: identity.metadata?.uuid });
      if (!selected.success) throw new XcitiumError('Re-import existing Xcitium devices to record their UUIDs before enabling scheduled sync.');
      return selected.data;
    });
    for (let offset = 0; offset < selections.length; offset += XCITIUM_IMPORT_BATCH_LIMIT) {
      const result = await syncXcitiumDeviceBatch(tenant, mapping.mapping_id, undefined,
        selections.slice(offset, offset + XCITIUM_IMPORT_BATCH_LIMIT));
      devicesProcessed += result.imported;
    }
  }
  return { devicesProcessed };
}
