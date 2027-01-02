/** Tenant-scoped UniFi credential rows, atomic secret envelopes and console routes. */
import type { Knex } from 'knex';
import { getSecretProviderInstance } from '@alga-psa/core/secrets';
import { tenantDb } from '@alga-psa/db';
import { getAdminConnection } from '@alga-psa/db/admin';
import { randomUUID } from 'node:crypto';
import { parseCredentialEnvelope, readCommittedSecret, readLegacySecrets, withCredentialLock } from '../../credentialPersistence';
import { normalizeLocalBaseUrl, UniFiApiError, unifiSiteManagerBaseUrl } from '../unifiApiClient';
import { normalizeControllerCa } from './controllerCa';
import {
  type UniFiConsoleRoute,
  type UniFiCredentialMode,
  type UniFiCredentialRecord,
  type UniFiCredentialSecrets,
  type UniFiCredentialStatus,
  type UniFiFleetStore,
  type UniFiRouteState,
} from './types';

const PROVIDER = 'unifi';
// LEVERAGE: pattern per-entity-secret-names — <thing>:<id> secret naming plus legacy-name fallback; a generic keyed-secret helper would serve other multi-credential integrations.
export const LEGACY_API_KEY_SECRET = 'unifi_api_key';
export const LEGACY_LOCAL_BASE_URL_SECRET = 'unifi_local_base_url';
/** Id of the synthetic credential built from legacy secrets when no rows exist. */
export const LEGACY_CREDENTIAL_ID = 'legacy';
/** Host id of the migrated local credential; keeps every `local:<siteId>` scope key valid. */
export const MIGRATED_LOCAL_HOST_ID = 'local';

export function credentialApiKeySecretName(credentialId: string): string {
  return `${LEGACY_API_KEY_SECRET}:${credentialId}`;
}

export function credentialLocalUrlSecretName(credentialId: string): string {
  return `${LEGACY_LOCAL_BASE_URL_SECRET}:${credentialId}`;
}

/**
 * Local host ids use a colon-free `local-N` form distinct from cloud host ids.
 * 'local' is reserved for the migrated credential.
 */
export function nextLocalHostId(existing: Array<string | null | undefined>): string {
  const taken = new Set(existing.filter((value): value is string => Boolean(value)));
  for (let n = 2; ; n += 1) {
    const candidate = `local-${n}`;
    if (!taken.has(candidate)) return candidate;
  }
}

function toDate(value: unknown): Date | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(date.getTime()) ? null : date;
}

export function rowToCredential(row: any): UniFiCredentialRecord {
  return {
    credentialId: String(row.credential_id),
    integrationId: String(row.integration_id),
    label: String(row.label),
    mode: row.mode === 'local' ? 'local' : 'site_manager',
    localHostId: row.local_host_id ? String(row.local_host_id) : null,
    status: (row.status as UniFiCredentialStatus) ?? 'active',
    lastError: row.last_error ?? null,
    lastCheckedAt: toDate(row.last_checked_at),
    adoptsLegacySecret: Boolean(row.adopts_legacy_secret),
    createdAt: toDate(row.created_at) ?? new Date(0),
  };
}

function rowToRoute(row: any): UniFiConsoleRoute {
  return {
    hostId: String(row.host_id),
    credentialId: row.credential_id ? String(row.credential_id) : null,
    consoleName: row.console_name ?? null,
    state: row.state === 'unreachable' ? 'unreachable' : 'routed',
    lastError: row.last_error ?? null,
    firstSeenAt: toDate(row.first_seen_at) ?? new Date(0),
    lastVerifiedAt: toDate(row.last_verified_at) ?? new Date(0),
  };
}

export async function findUniFiIntegrationId(knex: Knex, tenant: string): Promise<string | null> {
  const row = await tenantDb(knex, tenant).table('rmm_integrations').where({ provider: PROVIDER }).first('integration_id');
  return row?.integration_id ? String(row.integration_id) : null;
}

export async function listCredentialRecords(
  knex: Knex,
  tenant: string,
  integrationId: string
): Promise<UniFiCredentialRecord[]> {
  const rows = await tenantDb(knex, tenant)
    .table('unifi_credentials')
    .where({ integration_id: integrationId })
    .orderBy([{ column: 'created_at', order: 'asc' }, { column: 'credential_id', order: 'asc' }]);
  return rows.map(rowToCredential);
}

export async function listRouteRecords(knex: Knex, tenant: string, integrationId: string): Promise<UniFiConsoleRoute[]> {
  const rows = await tenantDb(knex, tenant).table('unifi_console_routes').where({ integration_id: integrationId });
  return rows.map(rowToRoute);
}

export function credentialEnvelopeName(credentialId: string): string {
  return `unifi_credential:${credentialId}`;
}

function reconnect(): UniFiApiError {
  return new UniFiApiError('This UniFi credential is unavailable. Reconnect with a new API key.', 'credential_unavailable');
}

function validateSecrets(payload: Partial<UniFiCredentialSecrets>, mode: UniFiCredentialMode): UniFiCredentialSecrets {
  if (payload.mode !== mode || typeof payload.apiKey !== 'string' || !payload.apiKey.trim()) throw reconnect();
  if (mode === 'site_manager') {
    if (payload.localBaseUrl !== null || payload.controllerCa != null
      || payload.siteManagerBaseUrl !== unifiSiteManagerBaseUrl()) throw reconnect();
    return { apiKey: payload.apiKey, mode, localBaseUrl: null, siteManagerBaseUrl: payload.siteManagerBaseUrl };
  }
  if (typeof payload.localBaseUrl !== 'string' || payload.siteManagerBaseUrl != null) throw reconnect();
  try {
    const localBaseUrl = normalizeLocalBaseUrl(payload.localBaseUrl);
    const controllerCa = normalizeControllerCa(payload.controllerCa);
    return { apiKey: payload.apiKey, mode, localBaseUrl, controllerCa };
  } catch (error) {
    if (error instanceof UniFiApiError && error.kind === 'credential_unavailable') throw error;
    throw reconnect();
  }
}

function decode(raw: string, mode: UniFiCredentialMode): UniFiCredentialSecrets {
  const payload = parseCredentialEnvelope(raw) as Partial<UniFiCredentialSecrets & { version: number }> | null;
  if (payload?.version !== 1) throw reconnect();
  const secrets = validateSecrets(payload, mode);
  if (payload.localBaseUrl !== secrets.localBaseUrl) throw reconnect();
  return secrets;
}

const unnamedSecrets = [LEGACY_API_KEY_SECRET, LEGACY_LOCAL_BASE_URL_SECRET];
function namedSecrets(credentialId: string) {
  return [credentialApiKeySecretName(credentialId), credentialLocalUrlSecretName(credentialId)];
}

/** A committed envelope is authoritative even if a prior cleanup failed. */
export async function readCredentialSecrets(
  knex: Knex,
  tenant: string,
  credential: UniFiCredentialRecord
): Promise<UniFiCredentialSecrets | null> {
  const provider = await getSecretProviderInstance();
  const { credentialId, mode, adoptsLegacySecret } = credential;
  const envelope = credentialEnvelopeName(credentialId);
  const read = () => readCommittedSecret(provider, tenant, envelope);
  const existing = await read();
  if (existing != null) return decode(existing, mode);

  return withCredentialLock(knex, tenant, async () => {
    const committed = await read();
    if (committed != null) return decode(committed, mode);

    const synthetic = credentialId === LEGACY_CREDENTIAL_ID;
    let names = synthetic ? unnamedSecrets : namedSecrets(credentialId);
    let [apiKey, localBaseUrl] = await readLegacySecrets(provider, tenant, names);
    let secrets: UniFiCredentialSecrets | undefined;
    if (adoptsLegacySecret && apiKey == null && localBaseUrl == null) {
      const oldEnvelope = await readCommittedSecret(provider, tenant, credentialEnvelopeName(LEGACY_CREDENTIAL_ID));
      if (oldEnvelope != null) {
        secrets = decode(oldEnvelope, mode);
        names = [...unnamedSecrets, credentialEnvelopeName(LEGACY_CREDENTIAL_ID)];
      } else {
        names = unnamedSecrets;
        [apiKey, localBaseUrl] = await readLegacySecrets(provider, tenant, names);
      }
    }
    if (!secrets) {
      if (apiKey == null && localBaseUrl == null) return null;
      secrets = validateSecrets({
        apiKey, mode, localBaseUrl: localBaseUrl ?? null,
        siteManagerBaseUrl: mode === 'site_manager' ? unifiSiteManagerBaseUrl() : undefined,
      }, mode);
    }
    if (adoptsLegacySecret && names[0] === credentialApiKeySecretName(credentialId)) {
      // If two sources still exist for the backfilled row, their values must
      // agree before either can be used as evidence for the adopted key.
      const [oldKey, oldUrl] = await readLegacySecrets(provider, tenant, unnamedSecrets);
      const oldEnvelope = await readCommittedSecret(provider, tenant, credentialEnvelopeName(LEGACY_CREDENTIAL_ID));
      if (oldEnvelope != null || oldKey != null || oldUrl != null) {
        const old = oldEnvelope != null
          ? decode(oldEnvelope, mode)
          : validateSecrets({ apiKey: oldKey, mode, localBaseUrl: oldUrl ?? null,
            siteManagerBaseUrl: mode === 'site_manager' ? unifiSiteManagerBaseUrl() : undefined }, mode);
        if (old.apiKey !== secrets.apiKey || old.localBaseUrl !== secrets.localBaseUrl || old.controllerCa !== secrets.controllerCa) {
          throw reconnect();
        }
        names = [...names, ...unnamedSecrets, credentialEnvelopeName(LEGACY_CREDENTIAL_ID)];
      }
    }

    try {
      await provider.setTenantSecret(tenant, envelope, JSON.stringify({ version: 1, ...secrets }));
    } catch {
      // A failed publication leaves legacy values intact, but unusable until committed.
      throw reconnect();
    }
    for (const name of names) await provider.deleteTenantSecret(tenant, name).catch(() => undefined);
    return secrets;
  });
}

/** Caller holds the tenant credential lock. */
export async function writeCredentialSecrets(
  tenant: string,
  credential: UniFiCredentialRecord,
  secrets: UniFiCredentialSecrets
): Promise<void> {
  const provider = await getSecretProviderInstance();
  const validated = validateSecrets(secrets, credential.mode);
  await provider.setTenantSecret(tenant, credentialEnvelopeName(credential.credentialId), JSON.stringify({ version: 1, ...validated }));
  const names = namedSecrets(credential.credentialId);
  if (credential.adoptsLegacySecret) names.push(...unnamedSecrets, credentialEnvelopeName(LEGACY_CREDENTIAL_ID));
  for (const name of names) await provider.deleteTenantSecret(tenant, name).catch(() => undefined);
}

/** Caller holds the tenant credential lock. Remove fallback sources first. */
export async function deleteCredentialSecrets(tenant: string, credentialId: string): Promise<void> {
  const provider = await getSecretProviderInstance();
  const names = credentialId === LEGACY_CREDENTIAL_ID ? [...unnamedSecrets] : namedSecrets(credentialId);
  for (const name of names) await provider.deleteTenantSecret(tenant, name);
  if ((await readLegacySecrets(provider, tenant, names)).some((value) => value != null)) throw reconnect();
  await provider.deleteTenantSecret(tenant, credentialEnvelopeName(credentialId));
}

export async function insertCredential(
  knex: Knex,
  tenant: string,
  input: {
    integrationId: string;
    label: string;
    mode: UniFiCredentialMode;
    localHostId: string | null;
    credentialId?: string;
  }
): Promise<UniFiCredentialRecord> {
  const credentialId = input.credentialId ?? randomUUID();
  const [row] = await tenantDb(knex, tenant)
    .table('unifi_credentials')
    .insert({
      tenant,
      credential_id: credentialId,
      integration_id: input.integrationId,
      label: input.label,
      mode: input.mode,
      local_host_id: input.localHostId,
      status: 'active',
      adopts_legacy_secret: false,
    })
    .returning('*');
  return rowToCredential(row);
}

export async function updateCredentialRow(
  knex: Knex,
  tenant: string,
  credentialId: string,
  patch: Partial<{
    label: string;
    mode: UniFiCredentialMode;
    localHostId: string | null;
    status: UniFiCredentialStatus;
    lastError: string | null;
    lastCheckedAt: Date | null;
  }>
): Promise<void> {
  const update: Record<string, unknown> = { updated_at: knex.fn.now() };
  if (typeof patch.label !== 'undefined') update.label = patch.label;
  if (typeof patch.mode !== 'undefined') update.mode = patch.mode;
  if (typeof patch.localHostId !== 'undefined') update.local_host_id = patch.localHostId;
  if (typeof patch.status !== 'undefined') update.status = patch.status;
  if (typeof patch.lastError !== 'undefined') update.last_error = patch.lastError;
  if (typeof patch.lastCheckedAt !== 'undefined') update.last_checked_at = patch.lastCheckedAt;
  await tenantDb(knex, tenant).table('unifi_credentials').where({ credential_id: credentialId }).update(update);
}

export async function deleteCredentialRow(knex: Knex, tenant: string, credentialId: string): Promise<void> {
  // Routes owned by the credential go with it (FK cascade). Where the FK is not
  // enforced (mixed Citus topology) delete them explicitly as well.
  const db = tenantDb(knex, tenant);
  await db.table('unifi_console_routes').where({ credential_id: credentialId }).delete();
  await db.table('unifi_credentials').where({ credential_id: credentialId }).delete();
}

/** Drops every persisted route of the integration (manual "Re-check all keys", which re-discovers at once). */
export async function clearRoutes(knex: Knex, tenant: string, integrationId: string): Promise<void> {
  await tenantDb(knex, tenant).table('unifi_console_routes').where({ integration_id: integrationId }).delete();
}

/** The epoch: a route verified "then" is never inside the trust window, so the next call re-probes it. */
const STALE_VERIFIED_AT = new Date(0);

/**
 * Withdraws trust from routes without forgetting them (key added, replaced or
 * removed). The next call per console re-probes, but until a probe settles it the
 * row keeps its console name, and an unreachable console keeps its "add a key
 * created under its fabric" warning instead of silently disappearing.
 */
export async function markRoutesStale(
  knex: Knex,
  tenant: string,
  integrationId: string,
  scope: { credentialId: string } | { state: 'unreachable' }
): Promise<void> {
  const query = tenantDb(knex, tenant).table('unifi_console_routes').where({ integration_id: integrationId });
  if ('credentialId' in scope) query.andWhere({ credential_id: scope.credentialId });
  else query.andWhere({ state: scope.state });
  await query.update({ last_verified_at: STALE_VERIFIED_AT });
}

/**
 * Production UniFiFleetStore. `legacyMode` is only consulted when the tenant has
 * zero credential rows: a synthetic credential is then built from the legacy
 * secrets so a staggered backfill/deploy keeps working.
 */
export function createPersistentFleetStore(
  tenant: string,
  options: { knex?: Knex; legacyMode?: UniFiCredentialMode } = {}
): UniFiFleetStore {
  // Resolved per operation: the admin pool can be rebuilt after a connection reset, so it is never held here.
  // LEVERAGE: pattern resolve-admin-pool-per-op — same shape as StripeService.getOfferCatalog's resolver.
  const getKnex = async (): Promise<Knex> => options.knex ?? getAdminConnection();
  // Caches the integration ID (a value), not a pool.
  let integrationIdPromise: Promise<string | null> | null = null;
  const getIntegrationId = async () =>
    (integrationIdPromise ??= getKnex().then((knex) => findUniFiIntegrationId(knex, tenant)).catch((error) => {
      integrationIdPromise = null;
      throw error;
    }));

  return {
    async listCredentials() {
      const knex = await getKnex();
      const integrationId = await getIntegrationId();
      if (!integrationId) return [];
      const rows = await listCredentialRecords(knex, tenant, integrationId);
      if (rows.length > 0) return rows;
      const mode = options.legacyMode ?? 'site_manager';
      return [
        {
          credentialId: LEGACY_CREDENTIAL_ID,
          integrationId,
          label: 'Default',
          mode,
          localHostId: mode === 'local' ? MIGRATED_LOCAL_HOST_ID : null,
          status: 'active',
          lastError: null,
          lastCheckedAt: null,
          adoptsLegacySecret: false,
          createdAt: new Date(0),
        },
      ];
    },

    async readSecrets(credential) {
      return readCredentialSecrets(await getKnex(), tenant, credential);
    },

    async loadRoutes() {
      const integrationId = await getIntegrationId();
      if (!integrationId) return [];
      return listRouteRecords(await getKnex(), tenant, integrationId);
    },

    async saveRoute(route) {
      const integrationId = await getIntegrationId();
      if (!integrationId) return;
      const knex = await getKnex();
      // A route may only point at a persisted credential row.
      if (route.credentialId === LEGACY_CREDENTIAL_ID) return;
      // Bound in Node: Citus rejects non-IMMUTABLE functions (now()) in the
      // DO UPDATE SET clause of upserts on distributed tables.
      const now = new Date().toISOString();
      await tenantDb(knex, tenant)
        .table('unifi_console_routes')
        .insert({
          tenant,
          integration_id: integrationId,
          host_id: route.hostId,
          credential_id: route.credentialId,
          console_name: route.consoleName,
          state: route.state satisfies UniFiRouteState,
          last_error: route.lastError,
          first_seen_at: now,
          last_verified_at: now,
        })
        .onConflict(['tenant', 'integration_id', 'host_id'])
        .merge({
          credential_id: route.credentialId,
          console_name: route.consoleName,
          state: route.state,
          last_error: route.lastError,
          last_verified_at: now,
        });
    },

    async recordCredentialResult(credentialId, result) {
      if (credentialId === LEGACY_CREDENTIAL_ID) return;
      const knex = await getKnex();
      await updateCredentialRow(knex, tenant, credentialId, {
        ...(result.status ? { status: result.status } : {}),
        lastError: result.lastError,
        lastCheckedAt: new Date(),
      });
    },

    async markIntegrationReconnectRequired() {
      const { markUniFiReconnectRequired } = await import('../reconnect');
      await markUniFiReconnectRequired(tenant);
    },
  };
}
