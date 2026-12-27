import { createHash } from 'node:crypto';
import { createTenantKnex, tenantDb } from '@alga-psa/db';
import { getSecretProviderInstance } from '@alga-psa/core/secrets';
import { ingestNormalizedRmmDeviceSnapshot } from '@alga-psa/shared/rmm/sharedAssetIngestionService';
import { syncAssetSoftwareList } from '@alga-psa/shared/rmm/softwareInventory';
import type { NormalizedRmmExternalDeviceSnapshot } from '@alga-psa/shared/rmm/contracts';
import {
  ACTION1_CLIENT_ID_SECRET, ACTION1_CLIENT_SECRET_SECRET, Action1Error, action1RegionForOrigin,
  parseAction1Settings, type Action1Endpoint, type Action1Settings,
} from './contracts';
import { Action1ApiClient } from './action1ApiClient';
import { mapAction1Endpoint } from './mappers';

export const ACTION1_PROVIDER = 'action1';

export interface Action1SyncResult {
  organizations: number;
  devicesProcessed: number;
  created: number;
  updated: number;
  skipped: number;
  failed: number;
  softwareSynced: number;
  softwareFailed: number;
  errors: string[];
}

interface Action1MappingRow {
  mapping_id: string;
  external_organization_id: string;
  external_organization_name: string | null;
  client_id: string | null;
  contact_assignment_mode: string | null;
}

export interface Action1DeviceState {
  mappingRowId: string;
  assetId: string | null;
  syncHash: string | null;
  softwareSyncedAt: string | null;
  metadata: Record<string, unknown>;
}

/**
 * One API client per tenant per process, so the bearer token and the throttle
 * really do last as long as the process says they do: a device sync, an alert
 * poll and a technician's refresh share one token and one request budget
 * instead of each counting from zero against the enterprise's 30 per minute.
 *
 * The key is everything that would change the connection — the region, the
 * integration row's version, the throttle setting and the credentials
 * themselves — so rotating a secret or switching region builds a new client on
 * the next call rather than reusing a stale one. One entry per tenant: a newer
 * key replaces the older client.
 */
const action1Clients = new Map<string, { key: string; client: Action1ApiClient }>();

export function clearAction1ClientCache(tenant?: string): void {
  if (tenant) action1Clients.delete(tenant);
  else action1Clients.clear();
}

export async function buildAction1Client(tenant: string) {
  const { knex } = await createTenantKnex();
  // updated_at::text preserves PostgreSQL's microseconds for the optimistic
  // concurrency check a connection test makes; a JS Date truncates them.
  const integration = await tenantDb(knex, tenant).table('rmm_integrations').where({ provider: ACTION1_PROVIDER })
    .first('*', knex.raw('updated_at::text AS configuration_version'));
  const secrets = await getSecretProviderInstance();
  const [clientId, clientSecret] = await Promise.all([
    secrets.getTenantSecret(tenant, ACTION1_CLIENT_ID_SECRET),
    secrets.getTenantSecret(tenant, ACTION1_CLIENT_SECRET_SECRET),
  ]);
  const region = action1RegionForOrigin(integration?.instance_url);
  if (!region || !clientId || !clientSecret) throw new Action1Error('Save the Action1 region, client ID and client secret first.');
  const settings = parseAction1Settings(integration.settings);
  const key = createHash('sha256').update(JSON.stringify([
    integration.instance_url, integration.configuration_version ?? null, settings.requestsPerMinute, clientId, clientSecret,
  ])).digest('hex');
  const cached = action1Clients.get(tenant);
  let client = cached?.key === key ? cached.client : null;
  if (!client) {
    client = new Action1ApiClient({ region, clientId, clientSecret, requestsPerMinute: settings.requestsPerMinute });
    action1Clients.set(tenant, { key, client });
  }
  return { knex, integration, settings, region, client };
}

/**
 * Pages the organization list into rmm_organization_mappings. Never creates a
 * client, never enables sync, and rediscovery only refreshes names so an
 * existing client mapping survives.
 */
export async function discoverAction1Organizations(tenant: string): Promise<number> {
  const { knex, integration, client } = await buildAction1Client(tenant);
  const organizations = await client.listOrganizations({ priority: 'interactive' });
  await knex.transaction(async trx => {
    await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [`${tenant}:action1:configuration`]);
    const db = tenantDb(trx, tenant);
    const current = await db.table('rmm_integrations').where({ provider: ACTION1_PROVIDER }).first('instance_url');
    if (current?.instance_url !== integration.instance_url) throw new Action1Error('The Action1 region changed. Please retry organization discovery.');
    const now = new Date().toISOString();
    for (const organization of organizations) {
      await db.table('rmm_organization_mappings').insert({
        tenant, integration_id: integration.integration_id,
        external_organization_id: organization.id, external_organization_name: organization.name,
        auto_sync_assets: false, auto_create_tickets: false, contact_assignment_mode: 'off',
      }).onConflict(['tenant', 'integration_id', 'external_organization_id'])
        .merge({ external_organization_name: organization.name, updated_at: now });
    }
  });
  return organizations.length;
}

/**
 * One device sync run.
 *
 * Endpoints come from a single `/endpoints/managed/all` walk grouped by
 * organization, falling back to one walk per mapped organization when `all`
 * answers without organization ids. Endpoints of unmapped organizations are
 * discarded before any write, and each organization ingests in its own
 * transaction that re-checks its client under an advisory lock.
 *
 * Action1 has no server-side delta, so "incremental" is the same walk with
 * ingest skipped for endpoints last seen before the cursor whose stored sync
 * hash is unchanged. An endpoint missing from a listing is left alone: absence
 * is never a deletion.
 *
 * `softwareLimit` caps this run's software rotation below
 * `settings.softwarePerRun`. A request-bound caller — the settings card's
 * "Sync endpoints now" — passes a small one so the action answers inside the
 * proxy budget; the scheduled job passes none and rotates the full
 * `softwarePerRun`.
 */
export async function runAction1DeviceSync(
  tenant: string,
  options: { integrationId?: string; since?: Date; softwareLimit?: number } = {},
): Promise<Action1SyncResult> {
  const { knex, integration, settings, client } = await buildAction1Client(tenant);
  if (options.integrationId && integration.integration_id !== options.integrationId) {
    throw new Action1Error('The Action1 integration changed. Please retry the sync.');
  }
  const db = tenantDb(knex, tenant);
  const mappings: Action1MappingRow[] = await db.table('rmm_organization_mappings')
    .where({ integration_id: integration.integration_id }).whereNotNull('client_id')
    .select('mapping_id', 'external_organization_id', 'external_organization_name', 'client_id', 'contact_assignment_mode');
  const result: Action1SyncResult = {
    organizations: mappings.length, devicesProcessed: 0, created: 0, updated: 0, skipped: 0,
    failed: 0, softwareSynced: 0, softwareFailed: 0, errors: [],
  };
  if (!mappings.length) return result;

  const listing = await listAction1Endpoints(client, mappings, settings);
  const byOrganization = listing.grouped;
  result.errors.push(...listing.errors);
  const state = await loadAction1DeviceState(db);
  const assets = await loadAction1Assets(db);
  const ingested: Array<{ endpoint: Action1Endpoint; assetId: string; mapping: Action1MappingRow }> = [];

  for (const mapping of mappings) {
    const endpoints = byOrganization.get(mapping.external_organization_id) ?? [];
    if (!endpoints.length) continue;
    try {
      const outcome = await knex.transaction(async trx => {
        // Re-check under lock: a mapping repointed between listing and write
        // would otherwise file endpoints under the wrong client.
        await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [`${tenant}:action1:mapping:${mapping.mapping_id}`]);
        const scoped = tenantDb(trx, tenant);
        const current = await scoped.table('rmm_organization_mappings')
          .where({ integration_id: integration.integration_id, mapping_id: mapping.mapping_id }).forUpdate().first();
        if (!current?.client_id || current.client_id !== mapping.client_id) {
          throw new Action1Error('An Action1 organization mapping changed during the sync. Please retry.');
        }
        const written: typeof ingested = [];
        let created = 0;
        let updated = 0;
        let skipped = 0;
        for (const endpoint of endpoints) {
          const snapshot = mapAction1Endpoint(endpoint, integration.integration_id, {
            organizationId: mapping.external_organization_id, includePatchCounts: settings.includePatchCounts,
          });
          const previous = state.get(endpoint.id);
          // Hashed before the local carry-forward below, so the fingerprint
          // covers what Action1 reported and the mapping context, not values
          // Alga already holds.
          const hash = action1SnapshotSyncHash(snapshot, mapping);
          if (shouldSkipAction1Endpoint({ snapshot, previous, hash, since: options.since })) {
            skipped++;
            continue;
          }
          const existingAsset = assets.get(endpoint.id);
          // Ingestion clears an absent serial and location, so carry the local
          // values forward, and never downgrade a classified asset type.
          if (existingAsset) {
            snapshot.serialNumber ??= existingAsset.serial_number;
            snapshot.location = existingAsset.location;
            if (snapshot.assetType === 'unknown' && existingAsset.asset_type) snapshot.assetType = existingAsset.asset_type;
          }
          snapshot.metadata = {
            syncHash: hash,
            // Kept for the console deep link, which must filter on the name
            // Action1 knows, not on an asset a technician may have renamed.
            deviceName: snapshot.displayName,
            ...(previous?.softwareSyncedAt ? { softwareSyncedAt: previous.softwareSyncedAt } : {}),
          };
          const ingestion = await ingestNormalizedRmmDeviceSnapshot({
            tenant, knex: trx, resolvedClientId: mapping.client_id, snapshot,
          });
          if (ingestion.action === 'failed') throw new Action1Error('An Action1 endpoint could not be imported. This organization was rolled back.');
          if (ingestion.action === 'created') created++;
          if (ingestion.action === 'updated') updated++;
          if (ingestion.assetId) written.push({ endpoint, assetId: ingestion.assetId, mapping });
        }
        await scoped.table('rmm_organization_mappings').where({ mapping_id: mapping.mapping_id })
          .update({ last_synced_at: trx.fn.now(), updated_at: trx.fn.now() });
        return { created, updated, skipped, written };
      });
      result.created += outcome.created;
      result.updated += outcome.updated;
      result.skipped += outcome.skipped;
      result.devicesProcessed += outcome.created + outcome.updated;
      ingested.push(...outcome.written);
    } catch (error) {
      result.failed += endpoints.length;
      result.errors.push(error instanceof Action1Error ? error.message : 'An Action1 organization failed to sync.');
    }
  }

  const softwarePerRun = Math.min(settings.softwarePerRun, options.softwareLimit ?? settings.softwarePerRun);
  const rotation = await syncAction1SoftwareRotation(tenant, knex, client, ingested, assets, state, softwarePerRun);
  result.softwareSynced = rotation.synced;
  result.softwareFailed = rotation.failed;

  const incomplete = result.failed > 0 || result.errors.length > 0;
  await db.table('rmm_integrations').where({ integration_id: integration.integration_id }).update({
    last_sync_at: knex.fn.now(),
    sync_status: incomplete ? 'failed' : 'completed',
    sync_error: incomplete ? result.errors[0] ?? 'Action1 sync failed.' : null,
    updated_at: knex.fn.now(),
  });
  return result;
}

/** Re-read one endpoint and refresh its asset and software inventory. */
export async function refreshAction1Endpoint(
  tenant: string,
  input: { mappingId: string; organizationId: string; endpointId: string; assetId: string; clientId: string },
): Promise<{ refreshed: boolean; softwareFailed: number }> {
  const { knex, integration, settings, client } = await buildAction1Client(tenant);
  const endpoint = await client.getEndpoint(input.organizationId, input.endpointId, { includePatchCounts: settings.includePatchCounts });
  if (endpoint.organization_id && endpoint.organization_id !== input.organizationId) {
    throw new Action1Error('This endpoint has moved to another Action1 organization. Re-map the organization before refreshing.');
  }
  const db = tenantDb(knex, tenant);
  const snapshot = mapAction1Endpoint(endpoint, integration.integration_id, {
    organizationId: input.organizationId, includePatchCounts: settings.includePatchCounts,
  });
  const mapping = await db.table('rmm_organization_mappings')
    .where({ integration_id: integration.integration_id, mapping_id: input.mappingId }).first();
  const previous = (await loadAction1DeviceState(db, endpoint.id)).get(endpoint.id);
  const syncHash = action1SnapshotSyncHash(snapshot,
    { client_id: input.clientId, contact_assignment_mode: mapping?.contact_assignment_mode ?? null });
  const existingAsset = (await loadAction1Assets(db, endpoint.id)).get(endpoint.id);
  if (existingAsset) {
    snapshot.serialNumber ??= existingAsset.serial_number;
    snapshot.location = existingAsset.location;
    if (snapshot.assetType === 'unknown' && existingAsset.asset_type) snapshot.assetType = existingAsset.asset_type;
  }
  snapshot.metadata = {
    syncHash,
    deviceName: snapshot.displayName,
    ...(previous?.softwareSyncedAt ? { softwareSyncedAt: previous.softwareSyncedAt } : {}),
  };
  const outcome = await ingestNormalizedRmmDeviceSnapshot({ tenant, knex, resolvedClientId: input.clientId, snapshot });
  if (outcome.action === 'failed') throw new Action1Error('Action1 could not refresh this asset. Please try again.');
  // An on-demand refresh always pulls software; a failure leaves the existing
  // inventory in place rather than failing the refresh.
  let softwareFailed = 0;
  if (outcome.assetId) {
    try {
      await ingestAction1Software(tenant, knex, client, {
        organizationId: input.organizationId, endpointId: endpoint.id, assetId: outcome.assetId, priority: 'interactive',
      });
    } catch {
      softwareFailed = 1;
    }
  }
  return { refreshed: outcome.action !== 'skipped', softwareFailed };
}

/**
 * One walk of `all` is 1 call per 100 endpoints for the whole enterprise; the
 * per-organization fallback costs at least one call each. Endpoints whose
 * organization has no client mapping are dropped here, before any write.
 */
async function listAction1Endpoints(
  client: Action1ApiClient, mappings: Action1MappingRow[], settings: Action1Settings,
): Promise<{ grouped: Map<string, Action1Endpoint[]>; errors: string[] }> {
  const mapped = new Set(mappings.map(mapping => mapping.external_organization_id));
  const grouped = new Map<string, Action1Endpoint[]>();
  const add = (organizationId: string | undefined, endpoint: Action1Endpoint) => {
    if (!organizationId || !mapped.has(organizationId)) return;
    const bucket = grouped.get(organizationId);
    if (bucket) bucket.push(endpoint);
    else grouped.set(organizationId, [endpoint]);
  };
  let all: Action1Endpoint[] | null = null;
  try {
    all = await client.listEndpoints('all', { includePatchCounts: settings.includePatchCounts });
  } catch {
    all = null;
  }
  // `all` is only usable if it actually labels endpoints with an organization.
  if (all && (all.length === 0 || all.some(endpoint => endpoint.organization_id))) {
    for (const endpoint of all) add(endpoint.organization_id, endpoint);
    return { grouped, errors: [] };
  }
  // A forbidden or broken organization must not stop the others: its listing
  // is reported and the run carries on. Only a listing that fails everywhere
  // fails the run.
  const errors: string[] = [];
  let listed = 0;
  let firstFailure: unknown = null;
  for (const mapping of mappings) {
    try {
      const endpoints = await client.listEndpoints(mapping.external_organization_id, { includePatchCounts: settings.includePatchCounts });
      for (const endpoint of endpoints) add(mapping.external_organization_id, endpoint);
      listed++;
    } catch (error) {
      // An organization deleted in Action1 answers 404 forever. Discovery keeps
      // its mapping (its assets are still the client's), so reporting it as a
      // failure would wedge every scheduled run on this fallback path and stop
      // the delta cursor advancing. It contributes no endpoints; that is all.
      if (error instanceof Action1Error && error.status === 404) {
        listed++;
        continue;
      }
      if (!firstFailure) firstFailure = error;
      errors.push(`Action1 could not list the endpoints of ${mapping.external_organization_name}.`);
    }
  }
  if (!listed && firstFailure) throw firstFailure;
  return { grouped, errors };
}

/** `externalEntityId` narrows the read to one endpoint, which is what a single
 * refresh needs; a sync reads the whole provider's state once. */
async function loadAction1DeviceState(
  db: ReturnType<typeof tenantDb>, externalEntityId?: string,
): Promise<Map<string, Action1DeviceState>> {
  const rows: Array<{ id: string; alga_entity_id: string | null; external_entity_id: string; metadata: unknown }> = await db
    .table('tenant_external_entity_mappings')
    .where({
      integration_type: ACTION1_PROVIDER, alga_entity_type: 'asset',
      ...(externalEntityId ? { external_entity_id: externalEntityId } : {}),
    })
    .select('id', 'alga_entity_id', 'external_entity_id', 'metadata');
  return new Map(rows.map(row => {
    const metadata = (row.metadata && typeof row.metadata === 'object' ? row.metadata : {}) as Record<string, unknown>;
    return [row.external_entity_id, {
      mappingRowId: row.id,
      assetId: row.alga_entity_id ?? null,
      syncHash: typeof metadata.syncHash === 'string' ? metadata.syncHash : null,
      softwareSyncedAt: typeof metadata.softwareSyncedAt === 'string' ? metadata.softwareSyncedAt : null,
      metadata,
    }];
  }));
}

async function loadAction1Assets(db: ReturnType<typeof tenantDb>, deviceId?: string) {
  const rows: Array<{ asset_id: string; rmm_device_id: string; asset_type: NormalizedRmmExternalDeviceSnapshot['assetType'];
    client_id: string | null; serial_number: string | null; location: string | null }> = await db.table('assets')
    .where({ rmm_provider: ACTION1_PROVIDER, ...(deviceId ? { rmm_device_id: deviceId } : {}) })
    .select('asset_id', 'rmm_device_id', 'asset_type', 'client_id', 'serial_number', 'location');
  return new Map(rows.map(row => [row.rmm_device_id, row]));
}

/** Incremental runs skip an endpoint only when there is an asset already, the
 * endpoint was last seen before the cursor, and nothing an ingest would write
 * has changed. */
export function shouldSkipAction1Endpoint(input: {
  snapshot: NormalizedRmmExternalDeviceSnapshot;
  previous: Action1DeviceState | undefined;
  hash: string;
  since?: Date;
}): boolean {
  if (!input.since || !input.previous?.assetId) return false;
  if (input.previous.syncHash !== input.hash) return false;
  const lastSeen = input.snapshot.lastSeenAt ? Date.parse(input.snapshot.lastSeenAt) : NaN;
  return Number.isFinite(lastSeen) && lastSeen < input.since.getTime();
}

/**
 * Fingerprint of everything an ingest would write, plus the mapping context,
 * so repointing an organization or changing its people mode re-ingests.
 * `lastSeenAt` moves on every poll and `metadata` carries the hash itself, so
 * both are left out.
 */
export function action1SnapshotSyncHash(
  snapshot: NormalizedRmmExternalDeviceSnapshot,
  mapping: { client_id: string | null; contact_assignment_mode: string | null },
): string {
  const stable = Object.fromEntries(
    Object.entries(snapshot).filter(([key]) => key !== 'metadata' && key !== 'lastSeenAt'));
  return createHash('sha256')
    .update(JSON.stringify([stable, mapping.client_id, mapping.contact_assignment_mode]))
    .digest('hex')
    .slice(0, 32);
}

/**
 * Software is one call per endpoint, which cannot run for every device on
 * every sync: 1,000 endpoints would be more than half an hour of the whole
 * API budget. Each run takes the oldest `softwarePerRun` endpoints, with
 * never-synced assets first, and a failure is counted and retried later
 * instead of failing the device sync.
 */
async function syncAction1SoftwareRotation(
  tenant: string,
  knex: Awaited<ReturnType<typeof createTenantKnex>>['knex'],
  client: Action1ApiClient,
  ingested: Array<{ endpoint: Action1Endpoint; assetId: string; mapping: Action1MappingRow }>,
  assets: Awaited<ReturnType<typeof loadAction1Assets>>,
  state: Map<string, Action1DeviceState>,
  softwarePerRun: number,
): Promise<{ synced: number; failed: number }> {
  if (softwarePerRun <= 0 || !ingested.length) return { synced: 0, failed: 0 };
  const candidates = ingested
    .map(entry => ({
      ...entry,
      assetId: entry.assetId || assets.get(entry.endpoint.id)?.asset_id || '',
      softwareSyncedAt: state.get(entry.endpoint.id)?.softwareSyncedAt ?? null,
    }))
    .filter(entry => entry.assetId)
    .sort((a, b) => {
      if (a.softwareSyncedAt === b.softwareSyncedAt) return a.endpoint.id < b.endpoint.id ? -1 : 1;
      if (!a.softwareSyncedAt) return -1;
      if (!b.softwareSyncedAt) return 1;
      return a.softwareSyncedAt < b.softwareSyncedAt ? -1 : 1;
    })
    .slice(0, softwarePerRun);
  let synced = 0;
  let failed = 0;
  for (const candidate of candidates) {
    try {
      await ingestAction1Software(tenant, knex, client, {
        organizationId: candidate.mapping.external_organization_id,
        endpointId: candidate.endpoint.id, assetId: candidate.assetId, priority: 'background',
      });
      synced++;
    } catch {
      failed++;
    }
  }
  return { synced, failed };
}

/** Reads one endpoint's installed software, reconciles it into the shared
 * catalog and stamps softwareSyncedAt on the asset's external mapping. */
async function ingestAction1Software(
  tenant: string,
  knex: Awaited<ReturnType<typeof createTenantKnex>>['knex'],
  client: Action1ApiClient,
  input: { organizationId: string; endpointId: string; assetId: string; priority: 'interactive' | 'background' },
): Promise<void> {
  const observedAt = new Date();
  const rows = await client.getInstalledSoftware(input.organizationId, input.endpointId, input.priority);
  const software = rows.map(row => ({ name: row.Name, version: row.Version ?? null, publisher: row.Vendor ?? null, installPath: row['Install Location'] ?? null }));
  await knex.transaction(async trx => {
    const scoped = tenantDb(trx, tenant);
    const stats = await syncAssetSoftwareList(trx, tenant, input.assetId, software, observedAt, { source: 'action1' });
    if (!stats.applied) return;
    const mapping = await scoped.table('tenant_external_entity_mappings').where({
      integration_type: ACTION1_PROVIDER, alga_entity_type: 'asset',
      alga_entity_id: input.assetId, external_entity_id: input.endpointId,
    }).first('id', 'metadata');
    if (!mapping) return;
    const metadata = (mapping.metadata && typeof mapping.metadata === 'object' ? mapping.metadata : {}) as Record<string, unknown>;
    await scoped.table('tenant_external_entity_mappings').where({ id: mapping.id })
      .update({ metadata: { ...metadata, softwareSyncedAt: new Date().toISOString() }, updated_at: trx.fn.now() });
  });
}
