/**
 * NinjaOne Software Inventory Sync
 *
 * Synchronizes software inventory from NinjaOne to AlgaPSA assets.
 * Uses normalized tables (software_catalog + asset_software) for better
 * querying, deduplication, and change tracking.
 *
 * @see ee/docs/plans/asset-detail-view-enhancement.md §1.3.3
 */

import logger from '@alga-psa/core/logger';
import axios from 'axios';
import { Knex } from 'knex';
import { createTenantKnex } from '@/lib/db';
import { tenantDb } from '@alga-psa/db';
import { syncAssetSoftwareList, withoutNamelessSoftware } from '@alga-psa/shared/rmm/softwareInventory';
import { createNinjaOneClient } from '../ninjaOneClient';
import {
  recordSyncError,
  reportProgress,
  statusForCompletedRun,
  type SyncRunStatus,
} from './syncOutcome';
import type { NinjaOneSoftware } from '../../../../interfaces/ninjaone.interfaces';
import type {
  SoftwareCategory,
  SoftwareType,
} from '@/interfaces/software.interfaces';

/**
 * Extract safe error info for logging (avoids circular reference issues with axios errors)
 */
function extractErrorInfo(error: unknown): object {
  if (axios.isAxiosError(error)) {
    return {
      message: error.message,
      code: error.code,
      status: error.response?.status,
      data: error.response?.data,
    };
  }
  if (error instanceof Error) {
    return { message: error.message, name: error.name };
  }
  return { message: String(error) };
}

export interface SoftwareSyncOptions {
  /** Only sync software for specific asset IDs */
  assetIds?: string[];
  /** Maximum number of devices to sync in one batch */
  batchSize?: number;
  /** User ID who triggered the sync */
  performedBy?: string;
  /** Track changes in asset history */
  trackChanges?: boolean;
  /** Called once per completed batch with devices done so far and the total to process. */
  onProgress?: (done: number, total: number) => void;
}

export interface SoftwareSyncResult {
  /**
   * Legacy boolean, kept exactly as before (`assetsFailed === 0`). A run that
   * updated 830 of 831 devices reads `false` here, so user-facing code must NOT
   * branch on it — read `status` instead.
   */
  success: boolean;
  /** User-facing outcome: `partial` = ran to completion with at least one device failing; `failed` = threw. */
  status: SyncRunStatus;
  assetsProcessed: number;
  assetsUpdated: number;
  assetsFailed: number;
  totalSoftwareItems: number;
  softwareInstalled: number;
  softwareUninstalled: number;
  catalogEntriesCreated: number;
  /** First 20 messages only (MAX_SYNC_ERRORS); `errorCount` is the real total. */
  errors: string[];
  errorCount: number;
  startedAt: string;
  completedAt: string;
}

export interface SoftwareItem {
  name: string;
  version?: string;
  publisher?: string;
  installDate?: string;
  size?: number;
  location?: string;
  architecture?: string;
}

/**
 * Normalize software name for matching
 */
function normalizeName(name: string): string {
  return name.toLowerCase().trim();
}

/**
 * Infer software category from name (heuristic)
 */
function inferSoftwareCategory(name: string): SoftwareCategory {
  const lower = name.toLowerCase();
  if (/chrome|firefox|safari|edge|opera|brave|browser/.test(lower)) return 'Browser';
  if (/office|word|excel|powerpoint|outlook|teams|onenote/.test(lower)) return 'Productivity';
  if (/visual studio|vscode|intellij|xcode|android studio|eclipse|jetbrains|rider|webstorm|phpstorm|pycharm/.test(lower)) return 'Development';
  if (/antivirus|defender|norton|mcafee|sentinelone|crowdstrike|sophos|bitdefender|kaspersky|malwarebytes|firewall|security/.test(lower)) return 'Security';
  if (/zoom|teams|slack|discord|skype|webex/.test(lower)) return 'Communication';
  if (/adobe|photoshop|illustrator|acrobat|premiere|lightroom|indesign|creative/.test(lower)) return 'Creative';
  if (/node|python|java|dotnet|\.net|runtime|framework|sdk|jdk|jre/.test(lower)) return 'Runtime';
  if (/driver|nvidia|amd|intel|realtek/.test(lower)) return 'Driver';
  return null;
}

/**
 * Infer software type from name
 */
function inferSoftwareType(name: string): SoftwareType {
  const lower = name.toLowerCase();
  if (/driver/.test(lower)) return 'driver';
  if (/update|hotfix|kb\d+|patch/.test(lower)) return 'update';
  if (/runtime|framework|redistributable/.test(lower)) return 'system';
  return 'application';
}

/**
 * Check if software is security-relevant
 */
function isSecurityRelevant(name: string): boolean {
  const lower = name.toLowerCase();
  return /antivirus|security|defender|firewall|malware|endpoint|protection/.test(lower);
}

/**
 * Transform NinjaOne software data to our format
 */
function transformSoftware(ninjaSoftware: NinjaOneSoftware[], assetId: string): SoftwareItem[] {
  if (!Array.isArray(ninjaSoftware)) throw new Error('Incomplete NinjaOne software inventory');
  const { named, nameless, incomplete } = withoutNamelessSoftware(ninjaSoftware, sw => sw?.name);
  if (incomplete) throw new Error('Incomplete NinjaOne software inventory');
  if (nameless) {
    logger.warn('[SoftwareSync] Skipped software entries without a name', { assetId, count: nameless });
  }
  return named.map(sw => ({
    name: sw.name!,
    version: sw.version,
    publisher: sw.publisher,
    installDate: sw.installDate,
    size: sw.size,
    location: sw.location,
    architecture: typeof sw.architecture === 'string' ? sw.architecture : undefined,
  })).sort((a, b) => a.name.localeCompare(b.name) || JSON.stringify(a).localeCompare(JSON.stringify(b)));
}

const ninjaCatalogOptions = {
  normalizeName,
  catalogAttributes: (name: string) => ({
    category: inferSoftwareCategory(name),
    software_type: inferSoftwareType(name),
    is_security_relevant: isSecurityRelevant(name),
  }),
};

async function persistDeviceSoftware(
  knex: Knex,
  tenant: string,
  asset: { asset_id: string; asset_type: string },
  software: SoftwareItem[],
  observedAt: Date,
  history?: { performedBy?: string },
) {
  return knex.transaction(async trx => {
    const stats = await syncAssetSoftwareList(trx, tenant, asset.asset_id, software.map(sw => ({
      name: sw.name,
      version: sw.version,
      publisher: sw.publisher,
      installPath: sw.location,
      architecture: sw.architecture,
      install_date: sw.installDate ? new Date(sw.installDate).toISOString().slice(0, 10) : undefined,
      size_bytes: sw.size,
    })), observedAt, { source: 'ninjaone', ...ninjaCatalogOptions });
    if (!stats.applied) return stats;

    const db = tenantDb(trx, tenant);
    const extensionTable = asset.asset_type === 'workstation' ? 'workstation_assets' : 'server_assets';
    const current = await db.table('v_asset_software_details')
      .where({ asset_id: asset.asset_id, is_current: true })
      .select('software_name as name', 'publisher', 'version', 'install_path as location', 'architecture',
        trx.raw('install_date::text AS "installDate"'), trx.raw('size_bytes::float8 AS size'))
      .orderBy(['software_name', 'software_id', 'install_id']);
    await db.table(extensionTable).where({ asset_id: asset.asset_id })
      .update({ installed_software: JSON.stringify(current) });
    await db.table('assets').where({ asset_id: asset.asset_id })
      .update({ last_rmm_sync_at: observedAt.toISOString() });

    if (history && (stats.installed || stats.uninstalled)) {
      await db.table('asset_history').insert({
        tenant,
        asset_id: asset.asset_id,
        changed_by: history.performedBy ?? null,
        change_type: 'software_update',
        changes: JSON.stringify({
          installed: stats.installed,
          uninstalled: stats.uninstalled,
          installed_ids: stats.installedIds,
          uninstalled_ids: stats.uninstalledIds,
          source: 'ninjaone_sync',
        }),
        changed_at: observedAt.toISOString(),
      });
    }
    if (stats.conflictingObservations) {
      logger.warn('[SoftwareSync] Conflicting installation metadata', {
        assetId: asset.asset_id, count: stats.conflictingObservations,
      });
    }
    return stats;
  });
}

/**
 * Sync software inventory for all RMM-managed devices or a specific set
 * Now uses normalized tables (software_catalog + asset_software)
 */
// LEVERAGE: pattern fleet-batch-walk — query assets, Promise.all per batch, count/record errors, sleep; same loop as syncPatchStatus (and the device sync); a batched-fleet-walk engine would own status/progress/error-cap once
export async function syncSoftwareInventory(
  tenantId: string,
  integrationId: string,
  options: SoftwareSyncOptions = {}
): Promise<SoftwareSyncResult> {
  const startTime = new Date().toISOString();
  const result: SoftwareSyncResult = {
    success: true,
    status: 'succeeded',
    assetsProcessed: 0,
    assetsUpdated: 0,
    assetsFailed: 0,
    totalSoftwareItems: 0,
    softwareInstalled: 0,
    softwareUninstalled: 0,
    catalogEntriesCreated: 0,
    errors: [],
    errorCount: 0,
    startedAt: startTime,
    completedAt: '',
  };

  const { batchSize = 25, assetIds, performedBy, trackChanges = false, onProgress } = options;

  try {
    logger.info('[SoftwareSync] Starting software inventory sync (normalized tables)', {
      tenantId,
      integrationId,
      assetIds: assetIds?.length,
      batchSize,
    });

    const { knex } = await createTenantKnex();
    const db = tenantDb(knex, tenantId);
    const client = await createNinjaOneClient(tenantId, undefined, { integrationId });

    // Build query for assets to sync
    let assetsQuery = db.table('assets')
      .where('rmm_provider', 'ninjaone')
      .whereNotNull('rmm_device_id')
      .whereIn('asset_type', ['workstation', 'server']);

    if (assetIds && assetIds.length > 0) {
      assetsQuery = assetsQuery.whereIn('asset_id', assetIds);
    }

    const assets = await assetsQuery.select('asset_id', 'asset_type', 'rmm_device_id', 'name');

    logger.info('[SoftwareSync] Found assets to sync', { count: assets.length });

    // Process in batches (smaller batches since software data is larger)
    for (let i = 0; i < assets.length; i += batchSize) {
      const batch = assets.slice(i, i + batchSize);

      await Promise.all(
        batch.map(async (asset) => {
          result.assetsProcessed++;

          try {
            const deviceId = parseInt(asset.rmm_device_id, 10);
            if (isNaN(deviceId)) {
              throw new Error(`Invalid device ID: ${asset.rmm_device_id}`);
            }

            const syncTimestamp = new Date();
            // Fetch software from NinjaOne
            const ninjaSoftware = await client.getDeviceSoftware(deviceId) as NinjaOneSoftware[];
            const software = transformSoftware(ninjaSoftware, asset.asset_id);

            result.totalSoftwareItems += software.length;

            const stats = await persistDeviceSoftware(
              knex, tenantId, asset, software, syncTimestamp,
              trackChanges ? { performedBy } : undefined,
            );
            result.softwareInstalled += stats.installed;
            result.softwareUninstalled += stats.uninstalled;
            result.catalogEntriesCreated += stats.catalogCreated;
            if (stats.applied) result.assetsUpdated++;

            logger.debug('[SoftwareSync] Updated software inventory for asset', {
              assetId: asset.asset_id,
              assetName: asset.name,
              softwareCount: software.length,
              installed: stats.installed,
              uninstalled: stats.uninstalled,
            });
          } catch (assetError) {
            result.assetsFailed++;
            const errorMsg = assetError instanceof Error ? assetError.message : String(assetError);
            // Device name, not asset_id: these messages are shown to users in the Fleet Compliance panel.
            recordSyncError(result, `${asset.name}: ${errorMsg}`);

            logger.warn('[SoftwareSync] Failed to sync software for asset', {
              assetId: asset.asset_id,
              error: errorMsg,
            });
          }
        })
      );

      reportProgress(onProgress, Math.min(i + batchSize, assets.length), assets.length);

      // Longer delay between batches for software sync (more data)
      if (i + batchSize < assets.length) {
        await new Promise(resolve => setTimeout(resolve, 1000));
      }
    }

    result.completedAt = new Date().toISOString();
    result.success = result.assetsFailed === 0;
    result.status = statusForCompletedRun(result.assetsFailed);

    logger.info('[SoftwareSync] Software inventory sync completed', {
      tenantId,
      processed: result.assetsProcessed,
      updated: result.assetsUpdated,
      failed: result.assetsFailed,
      totalSoftware: result.totalSoftwareItems,
      installed: result.softwareInstalled,
      uninstalled: result.softwareUninstalled,
      catalogCreated: result.catalogEntriesCreated,
      duration: Date.now() - new Date(startTime).getTime(),
    });

    return result;
  } catch (error) {
    result.completedAt = new Date().toISOString();
    result.success = false;
    result.status = 'failed';
    recordSyncError(result, error instanceof Error ? error.message : String(error));

    logger.error('[SoftwareSync] Software inventory sync failed', { tenantId, error: extractErrorInfo(error) });

    return result;
  }
}

/**
 * Sync software inventory for a single device
 * Now uses normalized tables
 */
export async function syncDeviceSoftware(
  tenantId: string,
  assetId: string
): Promise<{
  success: boolean;
  softwareCount?: number;
  installed?: number;
  uninstalled?: number;
  error?: string;
}> {
  try {
    const { knex } = await createTenantKnex();
    const db = tenantDb(knex, tenantId);

    // Get the asset
    const asset = await db.table('assets')
      .where({ asset_id: assetId })
      .first();

    if (!asset) {
      throw new Error('Asset not found');
    }

    if (asset.rmm_provider !== 'ninjaone' || !asset.rmm_device_id) {
      throw new Error('Asset is not managed by NinjaOne');
    }

    if (asset.asset_type !== 'workstation' && asset.asset_type !== 'server') {
      throw new Error('Software inventory only available for workstations and servers');
    }

    const client = await createNinjaOneClient(tenantId, undefined, {});
    const deviceId = parseInt(asset.rmm_device_id, 10);
    const syncTimestamp = new Date();
    const ninjaSoftware = await client.getDeviceSoftware(deviceId) as NinjaOneSoftware[];
    const software = transformSoftware(ninjaSoftware, assetId);
    const stats = await persistDeviceSoftware(knex, tenantId, asset, software, syncTimestamp);

    return {
      success: true,
      softwareCount: software.length,
      installed: stats.installed,
      uninstalled: stats.uninstalled,
    };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    logger.error('[SoftwareSync] Failed to sync device software', { assetId, error: extractErrorInfo(error) });
    return { success: false, error: errorMessage };
  }
}

/**
 * Search for software across all assets using normalized tables
 * Uses v_asset_software_details view for efficient querying
 */
export async function searchSoftwareAcrossAssets(
  tenantId: string,
  searchTerm: string,
  options: {
    companyId?: string;
    category?: string;
    limit?: number;
  } = {}
): Promise<Array<{
  assetId: string;
  assetName: string;
  companyId: string;
  clientName: string;
  software: {
    softwareId: string;
    installId: string;
    name: string;
    version: string | null;
    publisher: string | null;
    category: string | null;
    installDate: string | null;
  };
}>> {
  const { companyId, category, limit = 100 } = options;

  try {
    const { knex } = await createTenantKnex();
    const db = tenantDb(knex, tenantId);

    // Use the view for efficient querying
    let query = db.table('v_asset_software_details')
      .where('is_current', true)
      .where(function() {
        this.whereILike('software_name', `%${searchTerm}%`)
          .orWhereILike('publisher', `%${searchTerm}%`);
      })
      .select(
        'asset_id',
        'asset_name',
        'client_id',
        'client_name',
        'software_id',
        'install_id',
        'software_name',
        'version',
        'publisher',
        'category',
        'install_date'
      )
      .orderBy(['software_name', 'software_id', 'asset_id', 'install_id'])
      .limit(limit);

    if (companyId) {
      query = query.where('client_id', companyId);
    }

    if (category) {
      query = query.where('category', category);
    }

    const rows = await query;

    return rows.map(row => ({
      assetId: row.asset_id,
      assetName: row.asset_name,
      companyId: row.client_id,
      clientName: row.client_name,
      software: {
        softwareId: row.software_id,
        installId: row.install_id,
        name: row.software_name,
        version: row.version,
        publisher: row.publisher,
        category: row.category,
        installDate: row.install_date,
      },
    }));
  } catch (error) {
    logger.error('[SoftwareSync] Failed to search software across assets', { error: extractErrorInfo(error) });
    throw error;
  }
}

/**
 * Get software summary for fleet (aggregate stats)
 */
export async function getFleetSoftwareSummary(
  tenantId: string,
  options: { companyId?: string } = {}
): Promise<{
  totalUniqueSoftware: number;
  totalInstallations: number;
  byCategory: Record<string, number>;
  topInstalled: Array<{ name: string; publisher: string | null; count: number }>;
}> {
  const { companyId } = options;

  try {
    const { knex } = await createTenantKnex();
    const db = tenantDb(knex, tenantId);

    // Base query for current software
    const baseQuery = () => {
      let q = db.table('v_asset_software_details')
        .where('is_current', true);
      if (companyId) {
        q = q.where('client_id', companyId);
      }
      return q;
    };

    // Total unique software
    const uniqueCount = await baseQuery()
      .countDistinct('software_id as count')
      .first();

    // Total installations
    const totalCount = await baseQuery()
      .count('* as count')
      .first();

    // By category
    const categoryStats = await baseQuery()
      .select('category')
      .count('* as count')
      .groupBy('category');

    const byCategory: Record<string, number> = {};
    for (const row of categoryStats) {
      byCategory[row.category || 'Uncategorized'] = parseInt(String(row.count), 10);
    }

    // Top installed software
    const topInstalled = await baseQuery()
      .select('software_name as name', 'publisher')
      .count('* as count')
      .groupBy('software_name', 'publisher')
      .orderBy('count', 'desc')
      .limit(10);

    return {
      totalUniqueSoftware: parseInt(String(uniqueCount?.count || 0), 10),
      totalInstallations: parseInt(String(totalCount?.count || 0), 10),
      byCategory,
      topInstalled: topInstalled.map(row => ({
        name: String(row.name),
        publisher: row.publisher ? String(row.publisher) : null,
        count: parseInt(String(row.count), 10),
      })),
    };
  } catch (error) {
    logger.error('[SoftwareSync] Failed to get fleet software summary', { error: extractErrorInfo(error) });
    throw error;
  }
}

export default {
  syncSoftwareInventory,
  syncDeviceSoftware,
  searchSoftwareAcrossAssets,
  getFleetSoftwareSummary,
};
