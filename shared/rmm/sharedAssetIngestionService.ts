import { adoptLegacyAssetMapping } from '../inboundWebhooks/adoptLegacyAssetMapping';
import { inboundAssetMappingNamespace } from '../inboundWebhooks/assetMappingNamespace';
import type { Knex } from 'knex';
import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import logger from '@alga-psa/core/logger';
import { prepareAssetIdentity } from '../services/assetNumbering';
import { applyRmmSignedInUserAssignment } from './autoAssignFromSignedInUser';
import {
  findStrongKeyAssetMatch,
  isPlaceholderAssetSerial,
  normalizeStrongAssetSerial,
  strongAssetTagFromSnapshot,
  upsertRmmAssetExternalMapping,
} from './strongKeyAssetMatcher';
import type {
  NormalizedRmmDeviceType,
  NormalizedRmmExternalDeviceSnapshot,
  NormalizedRmmIngestionResult,
} from './contracts';

type SupportedAssetType = Extract<NormalizedRmmDeviceType, 'workstation' | 'server' | 'network_device' | 'mobile_device' | 'unknown'>;

export interface IngestNormalizedRmmDeviceSnapshotInput {
  tenant: string;
  snapshot: NormalizedRmmExternalDeviceSnapshot;
  /** Set only by the trusted inbound action, from its resolved webhook configuration. */
  webhookSlug?: string;
  /** The inbound delivery being processed; lets a proven legacy mapping be adopted. */
  webhookDeliveryId?: string;
  resolvedClientId?: string | null;
  knex?: Knex;
}

type ExternalMappingRow = {
  id: string;
  alga_entity_id: string;
  external_realm_id?: string | null;
  metadata?: Record<string, unknown> | null;
};

type ExistingAssetRow = {
  asset_id: string;
  asset_type: SupportedAssetType;
  client_id?: string | null;
  agent_status?: string | null;
  last_seen_at?: Date | string | null;
  name?: string | null;
  location?: string | null;
  serial_number?: string | null;
  manufacturer?: string | null;
  model?: string | null;
  warranty_end_date?: Date | string | null;
  status?: string | null;
};

const EXISTING_ASSET_COLUMNS = [
  'asset_id',
  'asset_type',
  'client_id',
  'agent_status',
  'last_seen_at',
  'name',
  'location',
  'serial_number',
  'manufacturer',
  'model',
  'warranty_end_date',
  'status',
] as const;

function hasNonEmptyText(value: unknown): boolean {
  return typeof value === 'string' && value.trim().length > 0;
}

function parseIsoDate(value?: Date | string | null): Date | null {
  if (!value) return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

type DeviceIdentity = Pick<NormalizedRmmExternalDeviceSnapshot,
  'provider' | 'integrationId' | 'externalDeviceId' | 'externalScopeId'>;
type DeviceConnectivity = Pick<NormalizedRmmExternalDeviceSnapshot,
  'agentStatus' | 'lastSeenAt' | 'connectivityObservedAt' | 'connectivityRequestedAt' | 'connectivityConditionKey'>;

function exactAssetMapping(
  db: ReturnType<typeof tenantDb>,
  device: DeviceIdentity,
  // Native integrations key mappings by provider; webhook feeds by their own namespace.
  { integrationType = device.provider as string, forUpdate = false } = {},
) {
  return db.table('tenant_external_entity_mappings')
    .where({
      integration_type: integrationType,
      alga_entity_type: 'asset',
      external_entity_id: device.externalDeviceId,
      external_realm_id: device.externalScopeId,
    })
    .whereNull('deleted_at')
    .modify(query => { if (forUpdate) query.forUpdate(); })
    .first<ExternalMappingRow>('id', 'alga_entity_id', 'external_realm_id', 'metadata');
}

function lockDeviceIntegration(db: ReturnType<typeof tenantDb>, device: Pick<DeviceIdentity, 'integrationId' | 'provider'>) {
  // One integration per tenant/provider. The row lock also serializes the
  // first sync with observations that arrive before the asset mapping exists.
  return db.table('rmm_integrations')
    .where({ integration_id: device.integrationId, provider: device.provider })
    .forUpdate()
    .first('integration_id');
}

/** Serialize inventory and condition writes after fetching provider data. */
export function withRmmDeviceIntegrationLock<T>(
  knex: Knex,
  tenant: string,
  integration: Pick<DeviceIdentity, 'integrationId' | 'provider'>,
  write: (trx: Knex.Transaction) => Promise<T>,
): Promise<T> {
  return withTransaction(knex, async (trx) => {
    if (!await lockDeviceIntegration(tenantDb(trx, tenant), integration)) {
      throw new Error('RMM device observation does not match a configured integration');
    }
    return write(trx);
  });
}

async function loadConditionBoundary(db: ReturnType<typeof tenantDb>, device: DeviceIdentity & DeviceConnectivity) {
  if (!device.connectivityConditionKey) return null;
  const row = await db.table('rmm_condition_states').where({
    integration_id: device.integrationId,
    scope_key: device.externalScopeId,
    subject_key: device.externalDeviceId,
    condition_key: device.connectivityConditionKey,
  }).first('last_observation_at');
  return parseIsoDate(row?.last_observation_at);
}

/** A failed or incomplete site read supplies ordering for absent devices only. */
export function recordMissingRmmDevicePoll(
  knex: Knex,
  tenant: string,
  scope: Omit<DeviceIdentity, 'externalDeviceId'>,
  requestedAt: string,
  seenIds: ReadonlySet<string>,
): Promise<void> {
  return withRmmDeviceIntegrationLock(knex, tenant, scope, async (trx) => {
    const db = tenantDb(trx, tenant);
    const mappings = db.table('tenant_external_entity_mappings');
    const rows = await mappings.where({
      integration_type: scope.provider,
      alga_entity_type: 'asset',
      external_realm_id: scope.externalScopeId,
    }).select('id', 'external_entity_id', 'metadata');
    for (const row of rows) {
      if (seenIds.has(row.external_entity_id)) continue;
      const previous = parseIsoDate(row.metadata?.connectivityRequestedAt ?? row.metadata?.connectivityObservedAt);
      if (previous && previous.toISOString() >= requestedAt) continue;
      await db.table('tenant_external_entity_mappings').where({ id: row.id })
        .update({ metadata: { ...row.metadata, connectivityRequestedAt: requestedAt } });
    }
  });
}

function orderedConnectivityPatch(
  observation: DeviceConnectivity,
  asset?: ExistingAssetRow | null,
  metadata?: ExternalMappingRow['metadata'],
  conditionBoundary?: Date | null,
) {
  const patch: { agent_status?: string; last_seen_at?: Date } = {};
  const observedAt = parseIsoDate(observation.connectivityObservedAt);
  const requestedAt = parseIsoDate(observation.connectivityRequestedAt) ?? observedAt;
  const storedEvidence = metadata?.connectivityObservedAt;
  const storedRequest = metadata?.connectivityRequestedAt;
  let evidenceTime = typeof storedEvidence === 'string' ? parseIsoDate(storedEvidence) : null;
  let requestTime = typeof storedRequest === 'string' ? parseIsoDate(storedRequest) : null;
  const previousRequest = requestTime ?? evidenceTime;
  const boundary = Math.max(previousRequest?.getTime() ?? -Infinity, conditionBoundary?.getTime() ?? -Infinity);
  const requestOrder = requestedAt ? requestedAt.getTime() - boundary : 0;
  const sameStatus = observation.agentStatus === asset?.agent_status;
  const staleEvidence = Boolean(!sameStatus && evidenceTime && observedAt && observedAt <= evidenceTime);
  const newerRequest = requestOrder > 0;

  // Every poll can advance request ordering. Only trusted device evidence
  // can advance the evidence clock or change connectivity.
  if (newerRequest) {
    requestTime = requestedAt;
    if (observation.agentStatus && observedAt && !staleEvidence) {
      if (!evidenceTime || observedAt > evidenceTime) evidenceTime = observedAt;
      if (!sameStatus) patch.agent_status = observation.agentStatus;
    }
  }
  const lastSeenAt = parseIsoDate(observation.lastSeenAt);
  const previousSighting = parseIsoDate(asset?.last_seen_at);
  // A delayed, timestamp-free positive can still report an earlier sighting.
  // A contradictory provider timestamp stays rejected on replay.
  const delayedPollSighting = requestOrder < 0 && observedAt?.getTime() === requestedAt?.getTime();
  // An offline reading's last-seen time is the provider's own history. It says
  // nothing about current state, so it needs no connectivity evidence.
  const sightingAccepted = observation.agentStatus === 'offline' ||
    Boolean(observedAt && (!staleEvidence || delayedPollSighting));
  if (sightingAccepted && lastSeenAt && (!previousSighting || lastSeenAt > previousSighting)) {
    patch.last_seen_at = lastSeenAt;
  }
  return {
    patch,
    requestAdvanced: newerRequest,
    // Leave equal-time replays of an existing condition to the lifecycle.
    // An equal-time sync boundary cannot establish new condition evidence.
    staleForCondition: requestOrder < 0 || (requestOrder === 0 && conditionBoundary?.getTime() !== boundary),
    clocks: {
      connectivityObservedAt: evidenceTime?.toISOString(),
      connectivityRequestedAt: requestTime?.toISOString(),
    },
  };
}

/** Observe a linked device without creating assets or stamping inventory sync. */
export async function observeMappedRmmDevice(
  knex: Knex,
  tenant: string,
  device: DeviceIdentity & DeviceConnectivity,
): Promise<{ conflictsWithCurrentStatus: boolean; staleForCondition: boolean }> {
  return withRmmDeviceIntegrationLock(knex, tenant, device, async (trx) => {
    const db = tenantDb(trx, tenant);
    const mapping = await exactAssetMapping(db, device);
    if (!mapping) return { conflictsWithCurrentStatus: false, staleForCondition: false };
    const asset = await db.table('assets')
      .where({ asset_id: mapping.alga_entity_id })
      .forUpdate()
      .first<ExistingAssetRow>('asset_id', 'agent_status', 'last_seen_at');
    if (!asset) return { conflictsWithCurrentStatus: false, staleForCondition: false };

    const boundary = await loadConditionBoundary(db, device);
    const { patch, requestAdvanced, staleForCondition, clocks } =
      orderedConnectivityPatch(device, asset, mapping.metadata, boundary);
    if (Object.keys(patch).length > 0) {
      await db.table('assets').where({ asset_id: asset.asset_id }).update(patch);
    }
    if (requestAdvanced) {
      await db.table('tenant_external_entity_mappings').where({ id: mapping.id })
        .update({ metadata: { ...mapping.metadata, ...clocks } });
    }
    return {
      staleForCondition,
      conflictsWithCurrentStatus: Boolean(
        device.agentStatus && !patch.agent_status && asset.agent_status && device.agentStatus !== asset.agent_status
      ),
    };
  });
}

function normalizeAssetType(assetType: NormalizedRmmDeviceType): SupportedAssetType {
  if (assetType === 'workstation' || assetType === 'server' || assetType === 'network_device' || assetType === 'mobile_device') {
    return assetType;
  }
  return 'unknown';
}

type ExtensionTable = 'workstation_assets' | 'server_assets' | 'network_device_assets';

const NETWORK_DEVICE_TYPES = new Set(['switch', 'router', 'firewall', 'access_point', 'load_balancer']);

/**
 * Hardware identity columns the provider owns (FR-A3). A thin payload must
 * never blank a value a richer run — or a technician — already filled, so an
 * empty manufacturer/model is omitted from the patch entirely.
 */
function buildHardwareIdentityPatch(
  snapshot: NormalizedRmmExternalDeviceSnapshot
): Record<string, string> {
  const ext = snapshot.extension ?? {};
  const patch: Record<string, string> = {};
  const manufacturer = typeof ext.manufacturer === 'string' ? ext.manufacturer.trim() : '';
  const model = typeof ext.model === 'string' ? ext.model.trim() : '';
  if (manufacturer) patch.manufacturer = manufacturer;
  if (model) patch.model = model;
  return patch;
}

/**
 * assets.warranty_end_date, when the provider reports one. Providers that know
 * nothing about warranties (and a Datto device with the field left blank) send
 * undefined or null and the column is left out of the write entirely, so a
 * manually entered date always survives the sync — manual data wins over an
 * absent RMM value.
 *
 * No warranty-change signal is emitted from here: assetWarrantyEndSource reads
 * assets.warranty_end_date directly and the daily date-trigger scan re-walks
 * the whole 30-day window with per-cycleKey dedupe, so a synced date raises
 * ASSET_WARRANTY_EXPIRING on the next scan without coupling shared/rmm to the
 * event bus.
 */
function buildWarrantyPatch(
  snapshot: NormalizedRmmExternalDeviceSnapshot
): Record<string, Date> {
  const warrantyEndDate = parseIsoDate(snapshot.warrantyEndDate);
  return warrantyEndDate ? { warranty_end_date: warrantyEndDate } : {};
}

/**
 * Non-destructive patch used when an unmapped manual asset is linked for the
 * first time via strong-key auto-matching. Preserves technician-authored fields
 * and custody/lifecycle metadata while attaching RMM identity, connectivity,
 * and missing-only hardware backfill.
 */
function buildStrongKeyAttachPatch(
  existingAsset: ExistingAssetRow,
  snapshot: NormalizedRmmExternalDeviceSnapshot,
  incomingAssetType: SupportedAssetType,
  connectivityPatch: Record<string, unknown>,
  inbound: boolean,
  trx: Knex.Transaction,
): Record<string, unknown> {
  const patch: Record<string, unknown> = {
    rmm_provider: snapshot.provider,
    // Native integration operations use these columns as device identity.
    rmm_device_id: inbound ? null : snapshot.externalDeviceId,
    rmm_organization_id: inbound ? null : snapshot.externalScopeId,
    ...connectivityPatch,
    last_rmm_sync_at: trx.fn.now(),
  };

  if ((!existingAsset.asset_type || existingAsset.asset_type === 'unknown') && incomingAssetType !== 'unknown') {
    patch.asset_type = incomingAssetType;
  }

  if (!hasNonEmptyText(existingAsset.name) && hasNonEmptyText(snapshot.displayName)) {
    patch.name = snapshot.displayName;
  }

  if (!hasNonEmptyText(existingAsset.location) && hasNonEmptyText(snapshot.location)) {
    patch.location = snapshot.location!.trim();
  }

  const existingSerialMissingOrPlaceholder =
    !hasNonEmptyText(existingAsset.serial_number) || isPlaceholderAssetSerial(existingAsset.serial_number);
  if (existingSerialMissingOrPlaceholder && normalizeStrongAssetSerial(snapshot.serialNumber)) {
    patch.serial_number = snapshot.serialNumber!.trim();
  }

  const hardwarePatch = buildHardwareIdentityPatch(snapshot);
  if (!hasNonEmptyText(existingAsset.manufacturer) && hardwarePatch.manufacturer) {
    patch.manufacturer = hardwarePatch.manufacturer;
  }
  if (!hasNonEmptyText(existingAsset.model) && hardwarePatch.model) {
    patch.model = hardwarePatch.model;
  }

  const warrantyPatch = buildWarrantyPatch(snapshot);
  if (!existingAsset.warranty_end_date && warrantyPatch.warranty_end_date) {
    patch.warranty_end_date = warrantyPatch.warranty_end_date;
  }

  return patch;
}

function pickExtensionTable(assetType: SupportedAssetType): ExtensionTable | null {
  if (assetType === 'server') return 'server_assets';
  if (assetType === 'network_device') return 'network_device_assets';
  if (assetType === 'workstation') return 'workstation_assets';
  return null;
}

/** The organization mapping's people mode and client, in one read (FR-D4). */
async function loadScopeMapping(
  trx: Knex.Transaction,
  args: { tenant: string; integrationId: string; externalScopeId: string }
): Promise<{ client_id?: string | null; contact_assignment_mode?: string | null } | null> {
  const db = tenantDb(trx, args.tenant);
  const mapping = await db.table('rmm_organization_mappings')
    .where({
      integration_id: args.integrationId,
      external_organization_id: args.externalScopeId,
    })
    .first<{ client_id?: string | null; contact_assignment_mode?: string | null }>(
      'client_id',
      'contact_assignment_mode'
    );
  return mapping ?? null;
}

/**
 * Writes `network_device_assets`. Providers that emit `network_device` without a
 * `networkDevice` block (NinjaOne, Tanium today) keep their existing behaviour
 * of writing no extension row. A block that is present but has no valid
 * `deviceType` is a provider bug: `device_type` is NOT NULL and there is no
 * honest default, so fail fast and roll the whole snapshot back.
 */
async function upsertNetworkDeviceExtension(
  trx: Knex.Transaction,
  args: { tenant: string; assetId: string; snapshot: NormalizedRmmExternalDeviceSnapshot; }
): Promise<void> {
  const network = args.snapshot.extension?.networkDevice;
  if (!network) return;

  if (!network.deviceType || !NETWORK_DEVICE_TYPES.has(network.deviceType)) {
    throw new Error(
      `Network device snapshot ${args.snapshot.provider}:${args.snapshot.externalDeviceId} is missing a valid deviceType`
    );
  }

  const patch: Record<string, unknown> = { device_type: network.deviceType };
  if (typeof network.managementIp !== 'undefined') patch.management_ip = network.managementIp ?? null;
  if (typeof network.firmwareVersion !== 'undefined') patch.firmware_version = network.firmwareVersion ?? null;
  if (typeof network.portCount !== 'undefined') patch.port_count = network.portCount ?? null;
  if (typeof network.supportsPoe !== 'undefined') patch.supports_poe = network.supportsPoe ?? false;
  if (typeof network.portConfig !== 'undefined') {
    patch.port_config = JSON.stringify(network.portConfig ?? {});
  }

  const db = tenantDb(trx, args.tenant);
  await db.table('network_device_assets')
    .insert({
      tenant: args.tenant,
      asset_id: trx.raw('?::uuid', [args.assetId]),
      ...patch,
    })
    .onConflict(['tenant', 'asset_id'])
    .merge(patch);
}

async function upsertAssetExtension(
  trx: Knex.Transaction,
  args: { tenant: string; assetId: string; assetType: SupportedAssetType; snapshot: NormalizedRmmExternalDeviceSnapshot; }
): Promise<void> {
  const table = pickExtensionTable(args.assetType);
  if (!table) return;

  if (table === 'network_device_assets') {
    await upsertNetworkDeviceExtension(trx, args);
    return;
  }

  const ext = args.snapshot.extension ?? {};
  const patch: Record<string, unknown> = {
    os_type: ext.osType ?? null,
    os_version: ext.osVersion ?? null,
    agent_version: ext.agentVersion ?? null,
    current_user: ext.currentUser ?? null,
    uptime_seconds: ext.uptimeSeconds ?? null,
    lan_ip: ext.lanIp ?? null,
    wan_ip: ext.wanIp ?? null,
    antivirus_status: ext.antivirusStatus ?? null,
    antivirus_product: ext.antivirusProduct ?? null,
    last_reboot_at: parseIsoDate(ext.lastRebootAt),
    pending_patches: ext.pendingPatches ?? null,
    pending_os_patches: ext.pendingOsPatches ?? null,
    pending_software_patches: ext.pendingSoftwarePatches ?? null,
    failed_patches: ext.failedPatches ?? null,
    last_patch_scan_at: parseIsoDate(ext.lastPatchScanAt),
    system_info: ext.systemInfo ? JSON.stringify(ext.systemInfo) : null,
  };

  if (typeof ext.cpuModel !== 'undefined') {
    patch.cpu_model = ext.cpuModel ?? null;
  }

  if (typeof ext.cpuCores !== 'undefined') {
    patch.cpu_cores = ext.cpuCores ?? null;
  }

  if (typeof ext.ramGb !== 'undefined') {
    patch.ram_gb = ext.ramGb ?? null;
  }

  if (typeof ext.memoryUsagePercent !== 'undefined') {
    patch.memory_usage_percent = ext.memoryUsagePercent ?? null;
  }

  if (typeof ext.memoryUsedGb !== 'undefined') {
    patch.memory_used_gb = ext.memoryUsedGb ?? null;
  }

  if (typeof ext.diskUsage !== 'undefined') {
    patch.disk_usage = ext.diskUsage ? JSON.stringify(ext.diskUsage) : null;
  }

  if (typeof ext.installedSoftware !== 'undefined') {
    patch.installed_software = JSON.stringify(ext.installedSoftware ?? []);
  }

  const db = tenantDb(trx, args.tenant);
  await db.table(table)
    .insert({
      tenant: args.tenant,
      asset_id: trx.raw('?::uuid', [args.assetId]),
      ...patch,
    })
    .onConflict(['tenant', 'asset_id'])
    .merge(patch);
}

async function markMappedAssetDeleted(
  trx: Knex.Transaction,
  args: {
    tenant: string;
    integrationType: string;
    mappingId: string;
    assetId: string;
    externalDeviceId: string;
    metadata?: Record<string, unknown>;
    preserveConnectivity?: boolean;
  }
): Promise<NormalizedRmmIngestionResult> {
  const now = new Date().toISOString();
  const db = tenantDb(trx, args.tenant);

  await db.table('assets')
    .where({ asset_id: args.assetId })
    .update({
      // FR-B6: a deleted/tombstoned device is retired; connectivity lives in
      // agent_status.
      status: 'retired',
      ...(args.preserveConnectivity ? {} : { agent_status: 'offline' }),
      last_rmm_sync_at: trx.fn.now(),
      updated_at: now,
    });

  await db.table('tenant_external_entity_mappings')
    .where({ id: args.mappingId, integration_type: args.integrationType })
    .update({
      sync_status: 'error',
      last_synced_at: trx.fn.now(),
      metadata: {
        ...(args.metadata ?? {}),
        deleted: true,
        deletedAt: now,
      },
      updated_at: now,
    });

  return {
    externalDeviceId: args.externalDeviceId,
    assetId: args.assetId,
    action: 'marked_deleted',
  };
}

export async function ingestNormalizedRmmDeviceSnapshot(
  input: IngestNormalizedRmmDeviceSnapshotInput
): Promise<NormalizedRmmIngestionResult> {
  const { tenant, snapshot, webhookSlug } = input;
  const knex = input.knex ?? (await createTenantKnex()).knex;
  const assetType = normalizeAssetType(snapshot.assetType);
  const inbound = webhookSlug !== undefined;
  const integrationType = inbound ? inboundAssetMappingNamespace(webhookSlug) : snapshot.provider;

  return withTransaction(knex, async (trx) => {
    const db = tenantDb(trx, tenant);
    // Ordering applies to native integrations only. A webhook sender controls the
    // snapshot, and its slug is not a configured integration.
    const ordered = !inbound && snapshot.connectivityObservedAt !== undefined;
    if (ordered && !await lockDeviceIntegration(db, snapshot)) {
      throw new Error('RMM device snapshot does not match a configured integration');
    }

    // Before any lookup, so update, delete and tombstone deliveries all see it.
    if (webhookSlug !== undefined && input.webhookDeliveryId) {
      await adoptLegacyAssetMapping(trx, {
        tenant,
        webhookSlug,
        deliveryId: input.webhookDeliveryId,
        externalId: snapshot.externalDeviceId,
        feed: { kind: 'snapshot', provider: snapshot.provider, realm: snapshot.externalScopeId },
      });
    }

    const exactMapping = await exactAssetMapping(db, snapshot, {
      integrationType,
      forUpdate: inbound,
    });

    // Neither webhook feeds nor ordered observations fall back across realms.
    const anyRealmMapping = exactMapping || inbound || ordered
      ? null
      : await db.table('tenant_external_entity_mappings')
          .where({
            integration_type: integrationType,
            alga_entity_type: 'asset',
            external_entity_id: snapshot.externalDeviceId,
          })
          .whereNull('deleted_at')
          .first<ExternalMappingRow>('id', 'alga_entity_id', 'external_realm_id');

    let existingMapping = exactMapping ?? anyRealmMapping;

    if (snapshot.lifecycleState === 'deleted' || snapshot.lifecycleState === 'tombstoned') {
      if (!existingMapping?.alga_entity_id) {
        return {
          externalDeviceId: snapshot.externalDeviceId,
          action: 'skipped',
          error: 'No existing mapping to mark as deleted',
        };
      }

      return markMappedAssetDeleted(trx, {
        tenant,
        integrationType,
        mappingId: existingMapping.id,
        assetId: String(existingMapping.alga_entity_id),
        externalDeviceId: snapshot.externalDeviceId,
        metadata: ordered ? { ...existingMapping.metadata, ...snapshot.metadata } : snapshot.metadata,
        preserveConnectivity: ordered,
      });
    }

    let existingAsset: ExistingAssetRow | null = null;
    let mappingId: string | null = null;

    if (existingMapping?.alga_entity_id) {
      const assets = db.table('assets').where({ asset_id: existingMapping.alga_entity_id });
      if (ordered) assets.forUpdate();
      existingAsset = await assets.first<ExistingAssetRow>(...EXISTING_ASSET_COLUMNS) ?? null;
      mappingId = existingMapping.id;
    }

    if (!existingAsset && !inbound) {
      const assets = db.table('assets')
        .where({
          rmm_provider: snapshot.provider,
          rmm_device_id: snapshot.externalDeviceId,
        });
      if (ordered) assets.where({ rmm_organization_id: snapshot.externalScopeId }).forUpdate();
      existingAsset = await assets.first<ExistingAssetRow>(...EXISTING_ASSET_COLUMNS) ?? null;
    }

    if (!inbound && !ordered && !mappingId && existingAsset?.asset_id) {
      const assetScopedMapping = await db.table('tenant_external_entity_mappings')
        .where({
          integration_type: integrationType,
          alga_entity_type: 'asset',
          alga_entity_id: existingAsset.asset_id,
        })
        .whereNull('deleted_at')
        .first<ExternalMappingRow>('id', 'alga_entity_id', 'external_realm_id');

      if (assetScopedMapping?.id) {
        mappingId = assetScopedMapping.id;
      }
    }

    const lastSeenAt = parseIsoDate(snapshot.lastSeenAt);
    // FR-B6: ingestion owns exactly two lifecycle slugs, `active` and
    // `inactive`, and writes them only on create. `snapshot.status` is a loose
    // `string`, so a provider that invents its own word would otherwise land a
    // slug no asset_statuses row defines; anything else falls back to the
    // connectivity reading instead.
    const snapshotStatus = snapshot.status === 'active' || snapshot.status === 'inactive'
      ? snapshot.status
      : null;
    const assetStatus = snapshotStatus ?? (snapshot.lifecycleState === 'offline' ? 'inactive' : 'active');
    const agentStatus = snapshot.agentStatus ?? (snapshot.lifecycleState === 'offline' ? 'offline' : 'online');
    const scopeMapping = inbound ? null : await loadScopeMapping(trx, {
      tenant,
      integrationId: snapshot.integrationId,
      externalScopeId: snapshot.externalScopeId,
    });
    const resolvedClientId = input.resolvedClientId
      ?? (scopeMapping?.client_id ? String(scopeMapping.client_id) : null);
    const assignmentMode = scopeMapping?.contact_assignment_mode ?? 'suggest';

    let matchedByStrongKey = false;
    if (!existingAsset && resolvedClientId) {
      if (!inbound && !ordered) {
        // Serialize concurrent unmapped syncs/webhooks when an integration row exists.
        await lockDeviceIntegration(db, snapshot);

        const lockedExactMapping = await exactAssetMapping(db, snapshot, {
          integrationType,
          forUpdate: true,
        });
        const lockedMapping = lockedExactMapping ?? await db.table('tenant_external_entity_mappings')
          .where({
            integration_type: integrationType,
            alga_entity_type: 'asset',
            external_entity_id: snapshot.externalDeviceId,
          })
          .whereNull('deleted_at')
          .first<ExternalMappingRow>('id', 'alga_entity_id', 'external_realm_id', 'metadata');

        if (lockedMapping?.alga_entity_id) {
          existingMapping = lockedMapping;
          existingAsset = await db.table('assets')
            .where({ asset_id: lockedMapping.alga_entity_id })
            .forUpdate()
            .first<ExistingAssetRow>(...EXISTING_ASSET_COLUMNS) ?? null;
          mappingId = lockedMapping.id;
        }

        if (!existingAsset) {
          existingAsset = await db.table('assets')
            .where({
              rmm_provider: snapshot.provider,
              rmm_device_id: snapshot.externalDeviceId,
            })
            .forUpdate()
            .first<ExistingAssetRow>(...EXISTING_ASSET_COLUMNS) ?? null;

          if (!mappingId && existingAsset?.asset_id) {
            const assetScopedMapping = await db.table('tenant_external_entity_mappings')
              .where({
                integration_type: integrationType,
                alga_entity_type: 'asset',
                alga_entity_id: existingAsset.asset_id,
              })
              .whereNull('deleted_at')
              .first<ExternalMappingRow>('id', 'alga_entity_id', 'external_realm_id');

            if (assetScopedMapping?.id) {
              mappingId = assetScopedMapping.id;
            }
          }
        }
      }

      if (!existingAsset) {
        const strongMatch = await findStrongKeyAssetMatch(trx, {
          tenant,
          clientId: resolvedClientId,
          integrationType,
          serialNumber: snapshot.serialNumber,
          assetTag: strongAssetTagFromSnapshot(snapshot),
          forUpdate: true,
        });

        if (strongMatch.outcome === 'ambiguous') {
          logger.warn('Skipping RMM strong-key auto-match due to multiple candidate assets', {
            tenant,
            provider: snapshot.provider,
            integrationType,
            externalDeviceId: snapshot.externalDeviceId,
            clientId: resolvedClientId,
            matchKey: strongMatch.matchKey,
            candidateAssetIds: strongMatch.candidateAssetIds,
          });
        } else if (strongMatch.outcome === 'matched') {
          const matchedAsset = await db.table('assets')
            .where({ asset_id: strongMatch.assetId })
            .forUpdate()
            .first<ExistingAssetRow>(...EXISTING_ASSET_COLUMNS);
          if (matchedAsset?.asset_id) {
            existingAsset = matchedAsset;
            matchedByStrongKey = true;
          }
        }
      }
    }

    const connectivity = ordered
      ? orderedConnectivityPatch(snapshot, existingAsset, existingMapping?.metadata, await loadConditionBoundary(db, snapshot))
      : null;
    const connectivityPatch = connectivity?.patch ?? { agent_status: agentStatus, last_seen_at: lastSeenAt };
    const mappingMetadata = { ...snapshot.metadata, ...connectivity?.clocks };

    if (existingAsset?.asset_id) {
      const assetId = String(existingAsset.asset_id);
      const effectiveAssetType: SupportedAssetType = matchedByStrongKey
        ? (!existingAsset.asset_type || existingAsset.asset_type === 'unknown') && assetType !== 'unknown'
          ? assetType
          : (existingAsset.asset_type || assetType)
        : assetType;

      // FR-B6: `status` is the human lifecycle state and is set only on
      // create. Sync owns `agent_status` (connectivity), not `status`, so an
      // MSP's "In repair" survives every run.
      const incomingSerial = hasNonEmptyText(snapshot.serialNumber) ? snapshot.serialNumber! : null;
      const existingSerial = hasNonEmptyText(existingAsset.serial_number) ? existingAsset.serial_number! : null;
      const assetPatch: Record<string, unknown> = matchedByStrongKey
        ? buildStrongKeyAttachPatch(existingAsset, snapshot, assetType, connectivityPatch, inbound, trx)
        : {
            asset_type: assetType,
            name: snapshot.displayName,
            ...(incomingSerial !== null
              ? { serial_number: incomingSerial }
              : existingSerial !== null
                ? {}
                : { serial_number: '' }),
            location: snapshot.location ?? '',
            rmm_provider: snapshot.provider,
            // Native integration operations use these columns as device identity.
            rmm_device_id: inbound ? null : snapshot.externalDeviceId,
            rmm_organization_id: inbound ? null : snapshot.externalScopeId,
            ...connectivityPatch,
            last_rmm_sync_at: trx.fn.now(),
            ...buildHardwareIdentityPatch(snapshot),
            ...buildWarrantyPatch(snapshot),
          };

      // FR-G5: sync no longer re-stamps `client_id` on update. A manual client
      // change on an RMM-synced asset now survives every run, and re-pointing
      // an RMM organization moves its devices immediately through
      // moveRmmOrganizationAssets instead of drifting back on the next sync.
      await db.table('assets')
        .where({ asset_id: assetId })
        .update(assetPatch);

      await upsertAssetExtension(trx, {
        tenant,
        assetId,
        assetType: effectiveAssetType,
        snapshot,
      });

      // FR-D4: assignment from the signed-in user runs after the extension row
      // so the matcher sees the value this run reported.
      // The asset's own client, not the mapping's: sync no longer moves it
      // (FR-G5), so a manually moved device matches against where it is now.
      const assignmentClientId = existingAsset.client_id ? String(existingAsset.client_id) : resolvedClientId;
      if (!inbound && assignmentClientId) {
        await applyRmmSignedInUserAssignment(trx, {
          tenant,
          assetId,
          clientId: assignmentClientId,
          integrationId: snapshot.integrationId,
          provider: snapshot.provider,
          mode: assignmentMode,
          currentUser: snapshot.extension?.currentUser ?? null,
        });
      }

      if (mappingId) {
        await db.table('tenant_external_entity_mappings')
          .where({ id: mappingId, integration_type: integrationType })
          .update({
            external_realm_id: snapshot.externalScopeId,
            sync_status: 'synced',
            last_synced_at: trx.fn.now(),
            metadata: mappingMetadata,
          });
      } else {
        await upsertRmmAssetExternalMapping(trx, {
          tenant,
          integrationType,
          assetId,
          externalDeviceId: snapshot.externalDeviceId,
          externalRealmId: snapshot.externalScopeId,
          metadata: mappingMetadata,
        });
      }

      return {
        externalDeviceId: snapshot.externalDeviceId,
        assetId,
        action: 'updated',
      };
    }

    if (!resolvedClientId) {
      return {
        externalDeviceId: snapshot.externalDeviceId,
        action: 'skipped',
        error: `No mapped client for external scope ${snapshot.externalScopeId}`,
      };
    }

    const now = new Date().toISOString();
    // Provider identity stays in rmm_device_id / tenant_external_entity_mappings.
    // snapshot.assetTag can be a provider key (Level's levelio:<id>), never a
    // physical tag. New discoveries receive the shared tenant sequence.
    const identity = await prepareAssetIdentity(trx, { tenant, clientId: resolvedClientId });
    const [createdAsset] = await db.table('assets')
      .insert({
        tenant,
        asset_type: assetType,
        client_id: resolvedClientId,
        ...identity,
        serial_number: snapshot.serialNumber ?? '',
        name: snapshot.displayName,
        status: assetStatus,
        location: snapshot.location ?? '',
        rmm_provider: snapshot.provider,
        // Native integration operations use these columns as device identity.
        rmm_device_id: inbound ? null : snapshot.externalDeviceId,
        rmm_organization_id: inbound ? null : snapshot.externalScopeId,
        ...connectivityPatch,
        last_rmm_sync_at: now,
        ...buildHardwareIdentityPatch(snapshot),
        ...buildWarrantyPatch(snapshot),
        created_at: now,
        updated_at: now,
      })
      .returning<{ asset_id: string }[]>('asset_id');

    const createdAssetId = String(createdAsset.asset_id);

    await upsertAssetExtension(trx, {
      tenant,
      assetId: createdAssetId,
      assetType,
      snapshot,
    });

    if (!inbound) await applyRmmSignedInUserAssignment(trx, {
      tenant,
      assetId: createdAssetId,
      clientId: resolvedClientId,
      integrationId: snapshot.integrationId,
      provider: snapshot.provider,
      mode: assignmentMode,
      currentUser: snapshot.extension?.currentUser ?? null,
    });

    await db.table('tenant_external_entity_mappings').insert({
      tenant,
      integration_type: integrationType,
      alga_entity_type: 'asset',
      alga_entity_id: createdAssetId,
      external_entity_id: snapshot.externalDeviceId,
      external_realm_id: snapshot.externalScopeId,
      sync_status: 'synced',
      last_synced_at: trx.fn.now(),
      metadata: mappingMetadata,
      created_at: now,
      updated_at: now,
    });

    return {
      externalDeviceId: snapshot.externalDeviceId,
      assetId: createdAssetId,
      action: 'created',
    };
  });
}
