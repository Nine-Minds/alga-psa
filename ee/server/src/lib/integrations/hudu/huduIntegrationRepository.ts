/**
 * hudu_integrations repository (EE-only).
 *
 * Tenant-scoped knex access to the EE-only `hudu_integrations` connection-state
 * table (one row per tenant, enforced by unique(tenant)). Mirrors the Entra
 * repository style of taking an explicit Knex handle so callers (server
 * actions, routes, tests) control the connection/transaction.
 *
 * EE/CE boundary (NFR7): this module is the ONLY place that reads/writes
 * `hudu_integrations`. CE code must never name the table — it does not exist
 * in CE databases. Mapping rows live in the shared CE table
 * `tenant_external_entity_mappings` and are managed elsewhere.
 */

import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import type { TenantDb } from '@alga-psa/db';
import { HUDU_INTEGRATION_TYPE, HUDU_MAPPING_TABLE } from './contracts';

/** Tenant-wide import/sync run status (mirrors rmm_integrations.sync_status). */
export type HuduSyncStatus = 'idle' | 'syncing' | 'completed' | 'error';

export interface HuduIntegrationRecord {
  tenant: string;
  integration_id: string;
  base_url: string | null;
  is_active: boolean;
  connected_at: Date | string | null;
  last_synced_at: Date | string | null;
  /** Status of the last tenant-wide import/sync run. */
  sync_status: HuduSyncStatus;
  sync_error: string | null;
  /** Timestamp of the last tenant-wide import/sync run. */
  last_full_sync_at: Date | string | null;
  settings: Record<string, unknown>;
  created_at: Date | string;
  updated_at: Date | string;
}

export interface UpsertHuduIntegrationInput {
  base_url?: string | null;
  is_active?: boolean;
  connected_at?: Date | string | null;
  last_synced_at?: Date | string | null;
  settings?: Record<string, unknown>;
}

const TABLE = 'hudu_integrations';
const INSTANCE_ID_KEY = 'instance_connected_at';

export function huduConnectionGeneration(row: HuduIntegrationRecord): string | null {
  return row.connected_at ? new Date(row.connected_at).toISOString() : null;
}

/** Identifies the committed credential generation without exposing the endpoint. */
export function huduConnectionVersion(row: HuduIntegrationRecord | null): string | null {
  return row && JSON.stringify([row.integration_id, row.is_active, huduConnectionGeneration(row)]);
}

/** The first generation of this instance, carried across key rotations. */
export function huduInstanceId(row: HuduIntegrationRecord | null): string | null {
  if (!row?.is_active) return null;
  const saved = row.settings?.[INSTANCE_ID_KEY];
  return typeof saved === 'string' ? saved : huduConnectionGeneration(row) ?? row.integration_id;
}

/**
 * Top-level settings keys whose contents name records in ONE Hudu instance:
 * the cached company list, the asset-layout → asset-type map (layout ids) and
 * the last run's report. Pointing the connection at a DIFFERENT instance makes
 * every id in them meaningless, so they are dropped. Everything else —
 * directions, deactivation policy, field map, autoSync, password_access — is a
 * preference about how to sync and survives.
 *
 * Inlined into SQL below rather than bound: knex expands an array binding into
 * a comma list, which cannot feed `jsonb - text[]`. They are module constants,
 * so there is no input to inject.
 */
export const HUDU_INSTANCE_SCOPED_SETTINGS_KEYS = [
  'companies_cache',
  'asset_layout_type_map',
  'last_sync',
  INSTANCE_ID_KEY,
] as const;

const INSTANCE_SCOPED_KEYS_SQL = `ARRAY[${HUDU_INSTANCE_SCOPED_SETTINGS_KEYS.map((key) => `'${key}'`).join(', ')}]::text[]`;

export interface ConnectHuduIntegrationInput {
  baseUrl: string;
  connectedAt: Date | string;
  passwordAccess: boolean;
  /** Preserved only when reconnecting to the same instance. */
  previousInstanceId?: string | null;
  /**
   * The base URL now names a different Hudu instance, so the instance-scoped
   * settings above must not be reused for it.
   */
  resetInstanceScopedSettings: boolean;
}

/**
 * Record a (re)connection without losing the tenant's sync configuration.
 *
 * `password_access` is MERGED into the settings jsonb in the SAME statement
 * that writes the connection columns. Replacing the column (what this used to
 * do) wiped contact_sync, kb_sync, the asset-layout map, autoSync and the last
 * run report every time an admin rotated the API key; a read-then-write would
 * race two concurrent connects and lose one of them.
 */
export async function connectHuduIntegration(
  knex: Knex,
  tenant: string,
  input: ConnectHuduIntegrationInput
): Promise<HuduIntegrationRecord> {
  // Bound as a typed jsonb parameter and merged with operators only: Citus
  // rejects STABLE functions (jsonb_build_object) in ON CONFLICT DO UPDATE SET
  // on this distributed table.
  const passwordAccessPatch = `?::jsonb`;
  const passwordAccessJson = JSON.stringify({
    password_access: input.passwordAccess,
    ...(!input.resetInstanceScopedSettings && input.previousInstanceId
      ? { [INSTANCE_ID_KEY]: input.previousInstanceId }
      : {}),
  });
  const existing = `coalesce(${TABLE}.settings, '{}'::jsonb)`;
  const kept = input.resetInstanceScopedSettings
    ? `((${existing} - ${INSTANCE_SCOPED_KEYS_SQL}) #- '{contact_sync,layout_ids}')`
    : existing;

  const values: Record<string, unknown> = {
    tenant,
    base_url: input.baseUrl,
    is_active: true,
    connected_at: input.connectedAt,
    settings: knex.raw(passwordAccessPatch, [passwordAccessJson]),
  };
  const merge: Record<string, unknown> = {
    base_url: input.baseUrl,
    is_active: true,
    connected_at: input.connectedAt,
    // A literal Date, not knex.fn.now(): now() in ON CONFLICT DO UPDATE SET is
    // rejected as non-IMMUTABLE on this distributed Citus table.
    updated_at: new Date(),
    settings: knex.raw(`${kept} || ${passwordAccessPatch}`, [passwordAccessJson]),
  };
  if (input.resetInstanceScopedSettings) {
    // The stored run report belonged to the old instance; so did its timestamps.
    merge.last_synced_at = null;
    merge.last_full_sync_at = null;
    merge.sync_status = 'idle';
    merge.sync_error = null;
  } else {
    // A new credential generation retires any in-flight run. Keep the last
    // completed report and timestamps when rotating a key on the same instance.
    merge.sync_status = knex.raw(
      `case when ${TABLE}.sync_status = 'syncing' then 'idle' else ${TABLE}.sync_status end`
    );
  }

  const db = tenantDb(knex, tenant);
  const rows = await db.table<HuduIntegrationRecord>(TABLE)
    .insert(values)
    .onConflict(['tenant'])
    .merge(merge)
    .returning('*');

  if (input.resetInstanceScopedSettings) {
    // The row and the mapping deletion commit together under the credential lock.
    await db.table(HUDU_MAPPING_TABLE).where({ integration_type: HUDU_INTEGRATION_TYPE }).delete();
  }

  return rows[0] as HuduIntegrationRecord;
}

export async function getHuduIntegration(
  knex: Knex,
  tenant: string
): Promise<HuduIntegrationRecord | null> {
  const row = await tenantDb(knex, tenant).table<HuduIntegrationRecord>(TABLE).first();
  return row ?? null;
}

/**
 * Tenants whose daily auto-sync should run: an active connection with
 * settings.autoSync.enabled. Drives the Temporal maintenance fan-out's tenant
 * selection, so it reads across tenants on the caller's unscoped handle.
 */
export function listHuduAutoSyncTenants(db: TenantDb): PromiseLike<Array<{ tenant: string }>> {
  return db
    .unscoped<{ tenant: string }>(TABLE, 'Hudu auto-sync fan-out selects tenants with auto-sync enabled')
    .where('is_active', true)
    .whereRaw("settings->'autoSync'->>'enabled' = 'true'")
    .distinct('tenant');
}

/**
 * Insert-or-update the tenant's single connection row (conflict on the
 * unique(tenant) constraint), returning the resulting row.
 */
export async function upsertHuduIntegration(
  knex: Knex,
  tenant: string,
  input: UpsertHuduIntegrationInput
): Promise<HuduIntegrationRecord> {
  const values: Record<string, unknown> = { tenant };
  // Bind a literal Date, not knex.fn.now(): hudu_integrations is a distributed
  // Citus table and a now() call in ON CONFLICT DO UPDATE SET is rejected as
  // non-IMMUTABLE. A constant timestamp value is safe.
  const merge: Record<string, unknown> = { updated_at: new Date() };

  if (input.base_url !== undefined) {
    values.base_url = input.base_url;
    merge.base_url = input.base_url;
  }
  if (input.is_active !== undefined) {
    values.is_active = input.is_active;
    merge.is_active = input.is_active;
  }
  if (input.connected_at !== undefined) {
    values.connected_at = input.connected_at;
    merge.connected_at = input.connected_at;
  }
  if (input.last_synced_at !== undefined) {
    values.last_synced_at = input.last_synced_at;
    merge.last_synced_at = input.last_synced_at;
  }
  if (input.settings !== undefined) {
    values.settings = JSON.stringify(input.settings);
    merge.settings = JSON.stringify(input.settings);
  }

  const rows = await tenantDb(knex, tenant).table<HuduIntegrationRecord>(TABLE)
    .insert(values)
    .onConflict(['tenant'])
    .merge(merge)
    .returning('*');

  return rows[0] as HuduIntegrationRecord;
}

export async function setHuduIntegrationActive(
  knex: Knex,
  tenant: string,
  isActive: boolean
): Promise<void> {
  await tenantDb(knex, tenant).table(TABLE).update({
    is_active: isActive,
    updated_at: knex.fn.now(),
  });
}

export async function touchHuduIntegrationLastSynced(
  knex: Knex,
  tenant: string,
  at?: Date | string
): Promise<void> {
  await tenantDb(knex, tenant).table(TABLE)
    .update({
      last_synced_at: at ?? knex.fn.now(),
      updated_at: knex.fn.now(),
    });
}

/**
 * Shallow-merge a patch into the settings jsonb, preserving sibling keys
 * (companies_cache / asset_layout_type_map / password_access). The `||`
 * operator is IMMUTABLE-safe on the distributed table (no now()).
 */
export async function mergeHuduSettings(
  knex: Knex,
  tenant: string,
  patch: Record<string, unknown>
): Promise<void> {
  await knex(TABLE)
    .where({ tenant })
    .update({
      settings: knex.raw(`coalesce(settings, '{}'::jsonb) || ?::jsonb`, [JSON.stringify(patch)]),
      updated_at: knex.fn.now(),
    });
}

export interface HuduSyncRunState {
  status: HuduSyncStatus;
  error?: string | null;
  /** Stamp last_full_sync_at; pass a value on terminal states. */
  lastFullSyncAt?: Date | string | null;
  /** Persisted under settings.last_sync (preserving sibling settings keys). */
  summary?: Record<string, unknown>;
}

/**
 * Record tenant-wide run progress: set the status columns and (on completion)
 * the last-run summary. Status 'syncing' clears any prior error; terminal
 * states also stamp last_full_sync_at and the summary blob.
 */
export async function setHuduSyncRunState(
  knex: Knex,
  tenant: string,
  state: HuduSyncRunState,
  connection: Pick<HuduIntegrationRecord, 'connected_at' | 'is_active'>
): Promise<boolean> {
  const update: Record<string, unknown> = {
    sync_status: state.status,
    updated_at: knex.fn.now(),
  };
  if (state.error !== undefined) {
    update.sync_error = state.error;
  } else if (state.status === 'syncing') {
    update.sync_error = null;
  }
  if (state.lastFullSyncAt !== undefined) {
    update.last_full_sync_at = state.lastFullSyncAt;
  }
  if (state.summary !== undefined) {
    update.settings = knex.raw(`coalesce(settings, '{}'::jsonb) || ?::jsonb`, [
      JSON.stringify({ last_sync: state.summary }),
    ]);
  }
  // The predicate and the write share one statement. PostgreSQL rechecks
  // the predicate after waiting for a concurrent connection update.
  const updated = await tenantDb(knex, tenant).table(TABLE)
    .where({
      connected_at: connection.connected_at,
      is_active: connection.is_active,
    })
    .update(update);
  return updated > 0;
}
