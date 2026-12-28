/**
 * REST-only RMM adapters and the helpers they share with the asset-page server actions.
 * Deliberately NOT a 'use server' module: these are called by the REST routes, which gate the
 * asset with readAssetGateForRequest and project the result under that decision, so they must
 * not be reachable as standalone server-action entry points.
 */

import { withAuth, hasPermission, getApiKeyUserOverride } from '@alga-psa/auth';
import type { Knex } from 'knex';
import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import {
  createAssetReadContext,
  isAssetActionAllowed,
  isAssetOperationClosedForUser,
  type AssetAuthUser,
} from '@alga-psa/authorization/assetReadAuthorization';
import {
  resolveRmmAssetDeviceActions,
  type RmmAssetDeviceActions,
  type RmmAssetDeviceRef,
} from './assetDeviceActions';
import { getRmmProviderMetadata } from './providerRegistry';
import type { RmmAgentStatus, RmmCachedData, RmmProvider, RmmStorageInfo } from '@alga-psa/types';

export function providerLabel(provider: string | null | undefined): string {
  return getRmmProviderMetadata(provider as RmmProvider)?.title ?? (provider || 'RMM');
}

/** Internal response envelope lets REST select the source graph for this asset type without serializing the type. */
export interface RmmApiReadResult {
  assetType: string;
  data: RmmCachedData | null;
}


export type ManagedAssetRow = {
  asset_type: string;
  name: string;
  rmm_provider: string | null;
  rmm_device_id: string | null;
  agent_status: string | null;
  last_seen_at: Date | string | null;
  last_rmm_sync_at: Date | string | null;
};

/**
 * The record-level decision behind every RMM action on an asset. False means the user may not read it, which
 * callers answer exactly as for a missing asset so ids cannot be probed. Coarse RBAC is the caller's to check first.
 */
export async function isRmmAssetAccessible(
  knex: Knex,
  user: AssetAuthUser,
  tenant: string,
  asset: { asset_id: string; client_id: string | null },
  action: 'read' | 'update'
): Promise<boolean> {
  // Bundles assigned to an API key take part in the decision: the request-scoped identity carries the key id.
  const apiKeyId = (getApiKeyUserOverride() as AssetAuthUser | undefined)?.apiKeyId ?? user.apiKeyId;
  const context = await createAssetReadContext(knex, tenant, { ...user, apiKeyId });
  if (!(await isAssetActionAllowed(knex, tenant, context, asset, 'read'))) return false;
  return action === 'read' || isAssetActionAllowed(knex, tenant, context, asset, 'update');
}

/**
 * The only way this module reads an asset: the row comes back only after the record-level decision, so no
 * caller can reach a provider adapter without it.
 */
async function loadAuthorizedManagedAsset(
  knex: Knex,
  user: AssetAuthUser,
  tenant: string,
  assetId: string,
  action: 'read' | 'update'
): Promise<ManagedAssetRow | null> {
  const row = await tenantDb(knex, tenant)
    .table('assets')
    .where({ asset_id: assetId })
    .first(['client_id', 'asset_type', 'name', 'rmm_provider', 'rmm_device_id', 'agent_status', 'last_seen_at', 'last_rmm_sync_at']);
  if (!row) return null;
  const record = { asset_id: assetId, client_id: (row as { client_id: string | null }).client_id };
  return (await isRmmAssetAccessible(knex, user, tenant, record, action)) ? (row as ManagedAssetRow) : null;
}

/**
 * Authorizes the managed asset before a caller can resolve a provider adapter.
 */
export async function loadRmmDeviceAsset(
  user: AssetAuthUser,
  tenant: string,
  assetId: string,
  requireExecution: boolean
): Promise<ManagedAssetRow & { rmm_provider: string; rmm_device_id: string }> {
  const { knex } = await createTenantKnex();
  const asset = await withTransaction(knex, async (trx) => {
    const row = await loadAuthorizedManagedAsset(trx, user, tenant, assetId, 'update');
    if (row && requireExecution && !await hasPermission(user as any, 'rmm', 'execute_command', trx)) {
      throw new RmmExecutionPermissionError();
    }
    return row;
  });
  if (!asset) throw new Error('Asset not found');
  if (!asset.rmm_provider || !asset.rmm_device_id) throw new Error('Asset is not managed by an RMM');
  return { ...asset, rmm_provider: asset.rmm_provider, rmm_device_id: asset.rmm_device_id };
}

export async function resolveDevice(
  user: AssetAuthUser,
  tenant: string,
  assetId: string,
  requireExecution = false
): Promise<{ asset: ManagedAssetRow; ref: RmmAssetDeviceRef; actions: RmmAssetDeviceActions }> {
  const asset = await loadRmmDeviceAsset(user, tenant, assetId, requireExecution);

  const actions = await resolveRmmAssetDeviceActions(asset.rmm_provider);
  if (!actions) {
    throw new Error(`Device actions are not available for ${providerLabel(asset.rmm_provider)} assets`);
  }

  return {
    asset,
    actions,
    ref: { tenant, assetId, deviceId: asset.rmm_device_id, assetName: asset.name },
  };
}

export async function requireAssetPermission(user: unknown, action: 'read' | 'update'): Promise<void> {
  if (!(await hasPermission(user as any, 'asset', action))) {
    throw new Error(`Permission denied: Cannot ${action} assets`);
  }
  if (action === 'update' && !(await hasPermission(user as any, 'asset', 'read'))) {
    throw new Error('Permission denied: Cannot read assets');
  }
}

/**
 * Whether the signed-in user's seat authority closes this named asset operation (`SEAT_AUTHORITY_PROJECTION`).
 * Asked right after the coarse permission and before any device work. It does not depend on the permission, so
 * the closure holds for a user whose role was widened as well. Shared by the asset-page actions and the REST
 * adapters so both entry points close the same operations.
 */
export async function isOperationClosed(user: unknown, tenant: string, operation: 'remote_access' | 'rmm_command' | 'rmm_refresh'): Promise<boolean> {
  const { knex } = await createTenantKnex();
  return isAssetOperationClosedForUser(knex, tenant, user as any, operation);
}

export class RmmExecutionPermissionError extends Error {
  constructor() {
    super('Permission denied: Cannot execute RMM commands');
  }
}

export const OPERATION_CLOSED_MESSAGE = 'Permission denied: Cannot run remote or RMM actions on assets';

/**
 * Cached RMM vitals for the asset page, read from the extension tables the
 * provider syncs populate. Never throws for a missing row or one the user may
 * not read: the page renders its "not managed" state from null.
 */
export async function loadAssetRmmData(user: AssetAuthUser, tenant: string, assetId: string): Promise<RmmApiReadResult | null> {
  const { knex } = await createTenantKnex();
  return withTransaction(knex, (trx) => loadCachedData(trx, user, tenant, assetId));
}

async function loadCachedData(knex: Knex, user: AssetAuthUser, tenant: string, assetId: string): Promise<RmmApiReadResult | null> {
  const asset = await loadAuthorizedManagedAsset(knex, user, tenant, assetId, 'read');
  if (!asset?.rmm_provider) return null;

  const table = asset.asset_type === 'server' ? 'server_assets' : asset.asset_type === 'workstation' ? 'workstation_assets' : null;
  if (!table) return null;

  const ext = await tenantDb(knex, tenant)
    .table(table)
    .where({ asset_id: assetId })
    .first([
      'current_user',
      'uptime_seconds',
      'lan_ip',
      'wan_ip',
      knex.raw(asset.asset_type === 'server' ? 'cpu_usage_percent as cpu_utilization_percent' : 'cpu_utilization_percent'),
      'memory_usage_percent',
      'memory_used_gb',
      'disk_usage',
      'ram_gb',
    ]);
  if (!ext) return null;

  const storage: RmmStorageInfo[] = typeof ext.disk_usage === 'string'
    ? JSON.parse(ext.disk_usage)
    : Array.isArray(ext.disk_usage) ? ext.disk_usage : [];

  const toNumber = (v: unknown): number | null => {
    const n = v === null || typeof v === 'undefined' ? NaN : Number(v);
    return Number.isFinite(n) ? n : null;
  };

  return {
    assetType: asset.asset_type,
    data: {
      provider: asset.rmm_provider as RmmProvider,
      agent_status: (asset.agent_status || 'unknown') as RmmAgentStatus,
      last_check_in: asset.last_seen_at ? new Date(asset.last_seen_at).toISOString() : null,
      last_rmm_sync_at: asset.last_rmm_sync_at ? new Date(asset.last_rmm_sync_at).toISOString() : null,
      current_user: ext.current_user ? String(ext.current_user) : null,
      uptime_seconds: toNumber(ext.uptime_seconds),
      lan_ip: ext.lan_ip ? String(ext.lan_ip) : null,
      wan_ip: ext.wan_ip ? String(ext.wan_ip) : null,
      cpu_utilization_percent: toNumber(ext.cpu_utilization_percent),
      memory_utilization_percent: toNumber(ext.memory_usage_percent),
      memory_used_gb: toNumber(ext.memory_used_gb),
      memory_total_gb: toNumber(ext.ram_gb),
      storage,
    },
  };
}

/** REST adapter retains the discriminator needed to apply the actual extension-table source descriptor. */
export const getAssetRmmDataForApi = withAuth(async (user, { tenant }, assetId: string): Promise<RmmApiReadResult | null> => {
  await requireAssetPermission(user, 'read');
  return loadAssetRmmData(user, tenant, assetId);
});

/** API refresh preserves update authorization and returns the source discriminator for response projection. */
export const refreshAssetRmmDataForApi = withAuth(async (user, { tenant }, assetId: string): Promise<RmmApiReadResult | null> => {
  await requireAssetPermission(user, 'update');
  if (await isOperationClosed(user, tenant, 'rmm_refresh')) throw new Error(OPERATION_CLOSED_MESSAGE);
  const { ref, actions } = await resolveDevice(user, tenant, assetId);
  await actions.refresh(ref);
  return loadAssetRmmData(user, tenant, assetId);
});

