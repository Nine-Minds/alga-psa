'use server';

/**
 * Software Inventory Actions
 *
 * Server actions for querying software inventory using the normalized tables.
 *
 * @see ee/docs/plans/asset-detail-view-enhancement.md §1.4
 */

import { createTenantKnex, tenantDb } from '@alga-psa/db';
import { withAuth, hasPermission } from '@alga-psa/auth';
import {
  AssetSoftwareDisplayItem,
  AssetSoftwareListResponse,
  AssetSoftwareQueryParams,
  SoftwareSearchParams,
  SoftwareSearchResult,
  SoftwareSearchResponse,
  AssetSoftwareSummary,
  SoftwareCategory,
  SoftwareType,
  UpdateSoftwareCatalogRequest,
  ClientSoftwareSummaryParams,
  ClientSoftwareSummaryResponse,
  ClientSoftwareSummaryRow,
  IUserWithRoles,
  MarkAssetSoftwareUninstalledResult,
  ReplaceAssetSoftwareItem,
  ReplaceAssetSoftwareResult,
  UpsertAssetSoftwareEntryParams,
  UpsertAssetSoftwareEntryResult,
  CLIENT_SOFTWARE_PAGE_SIZE,
  CLIENT_SOFTWARE_ASSET_PREVIEW_LIMIT,
} from '@alga-psa/types';
import type { Knex } from 'knex';
import { CodedError } from '@alga-psa/ui/lib/errorHandling';
import {
  asSoftwareWriteError,
  findOrCreateSoftwareCatalogEntry,
  lockAssetForSoftwareWrite,
  SoftwareInventoryInputError,
  syncAssetSoftwareList,
} from '@alga-psa/shared/rmm/softwareInventory';
import { assetActionErrorFrom, type AssetActionError } from './assetActionErrors';
import {
  isSoftwareId,
  parseReplaceAssetSoftwareItems,
  parseUpsertAssetSoftwareEntry,
  SOFTWARE_ID_INVALID_MESSAGE,
  INSTALL_ID_INVALID_MESSAGE,
  SOFTWARE_NAME_REQUIRED_MESSAGE,
  SOFTWARE_NAME_UNSUPPORTED_MESSAGE,
} from '../lib/softwareWriteValidation';
import {
  authorizeAssetsForAction,
  createAssetReadContext,
  filterReadableAssets,
  isAssetActionAllowed,
  isAssetReadAllowed,
  type AssetAuthUser,
} from '../lib/assetReadAuthorization';

function tenantScopedTable(knex: Knex, tenant: string, table: string): Knex.QueryBuilder<any, any> {
  return tenantDb(knex, tenant).table(table) as Knex.QueryBuilder<any, any>;
}

/** ILIKE pattern that matches `term` literally (escapes %, _ and \\). */
function containsPattern(term: string): string {
  return `%${term.replace(/[\\%_]/g, '\\$&')}%`;
}

/** Resolve and authorize an asset before any software inventory query can run. */
async function authorizeSoftwareAssetRead(
  knex: Knex,
  tenant: string,
  user: IUserWithRoles,
  assetId: string
): Promise<boolean> {
  if (!await hasPermission(user, 'asset', 'read')) {
    throw new Error('Permission denied: Cannot read assets');
  }

  const asset = await tenantScopedTable(knex, tenant, 'assets')
    .where({ asset_id: assetId })
    .first('asset_id', 'client_id');
  if (!asset?.client_id) return false;

  const client = await tenantScopedTable(knex, tenant, 'clients')
    .where({ client_id: asset.client_id })
    .first('client_id');
  if (!client) return false;

  const context = await createAssetReadContext(knex, tenant, user);
  return isAssetReadAllowed(knex, tenant, context, {
    asset_id: asset.asset_id,
    client_id: asset.client_id,
  });
}

/**
 * A refused software write. Keyed so the `withAuth` boundary localizes it: the
 * dialog behind these writers shows the server's sentence, and an English one
 * in an otherwise translated screen is a defect of its own.
 */
function softwareWriteDenied(): Error {
  return new CodedError(
    'Permission denied: Cannot update assets',
    'PERMISSION_DENIED',
    'msp/assets:softwareInventoryTab.errors.updateDenied',
  );
}

/**
 * Write boundary for the software of one asset — the decision `updateAsset`
 * makes, in the caller's transaction: coarse asset:update, then the record's
 * read decision (a missing and an unreadable asset are both 'Asset not found'),
 * then the record's update decision. No writer echoes row data, so field-level
 * redaction of a response stays the REST layer's job.
 *
 * Takes a plain connection as well as a transaction, because `canWriteAssetSoftware`
 * asks the same question without writing anything.
 */
async function authorizeSoftwareAssetWrite(
  db: Knex | Knex.Transaction,
  tenant: string,
  user: IUserWithRoles,
  assetId: string
): Promise<void> {
  if (!await hasPermission(user, 'asset', 'update', db)) {
    throw softwareWriteDenied();
  }

  const asset = await tenantScopedTable(db, tenant, 'assets')
    .where({ asset_id: assetId })
    .first('asset_id', 'client_id');
  if (!asset) throw new Error('Asset not found');

  const context = await createAssetReadContext(db, tenant, user as unknown as AssetAuthUser);
  const [decision] = await authorizeAssetsForAction(db, tenant, context, [asset], 'read');
  if (!decision?.allowed) throw new Error('Asset not found');
  if (!await isAssetActionAllowed(db, tenant, context, asset, 'update')) {
    throw softwareWriteDenied();
  }
}

/**
 * The catalog row an edit names, within the tenant. An existing install is
 * identified by this id and never by its title: the `normalized_name` a row
 * was stored under depends on the writer that created it (the shared RMM sync
 * strips punctuation from the title, the NinjaOne sync only lowercases it), so
 * re-deriving the identity would miss the row and install a duplicate.
 */
async function requireSoftwareCatalogId(
  trx: Knex.Transaction,
  tenant: string,
  softwareId: string
): Promise<string> {
  const entry = await tenantScopedTable(trx, tenant, 'software_catalog')
    .where({ software_id: softwareId })
    .first('software_id');
  if (!entry) throw new Error('Software not found');
  return String(entry.software_id);
}

/**
 * A shape failure as this file's returned errors: the two name messages carry
 * localized text of their own, every other one is a generic input error.
 */
const LOCALIZED_WRITE_MESSAGES: ReadonlySet<string> = new Set([
  SOFTWARE_NAME_REQUIRED_MESSAGE,
  SOFTWARE_NAME_UNSUPPORTED_MESSAGE,
]);

function softwareInputError(message: string): Error {
  return new Error(LOCALIZED_WRITE_MESSAGES.has(message) ? message : `Invalid input data: ${message}`);
}

/** An empty string from a form field means "no value", the same as an explicit null. */
function emptyToNull(value: string | null | undefined): string | null {
  if (value === undefined || value === null) return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

function manualSoftwareWriteTime(previous?: string | Date | null): Date {
  return new Date(Math.max(Date.now(), previous ? new Date(previous).getTime() + 1 : 0));
}

/** Only the keys the caller actually sent travel on, so an omitted field keeps the stored value. */
function toSyncItem(item: ReplaceAssetSoftwareItem) {
  return {
    name: item.name,
    ...(item.publisher !== undefined ? { publisher: item.publisher } : {}),
    ...(item.install_id !== undefined ? { installId: item.install_id } : {}),
    ...(item.version !== undefined ? { version: emptyToNull(item.version) } : {}),
    ...(item.install_path !== undefined ? { installPath: item.install_path } : {}),
    ...(item.architecture !== undefined ? { architecture: item.architecture } : {}),
    ...(item.install_date !== undefined ? { install_date: item.install_date } : {}),
    ...(item.size_bytes !== undefined ? { size_bytes: item.size_bytes } : {}),
  };
}

function emptyAssetSoftwareSummary(): AssetSoftwareSummary {
  return {
    total_installed: 0,
    by_category: {},
    by_type: { application: 0, driver: 0, update: 0, system: 0 },
    security_software_count: 0,
    managed_software_count: 0,
    recently_installed_count: 0,
  };
}

/** The one catalog mutation path; callers cannot write without asset:update. */
async function updateSoftwareCatalogEntryAuthorized(
  knex: Knex,
  tenant: string,
  user: Parameters<typeof hasPermission>[0],
  softwareId: string,
  updates: UpdateSoftwareCatalogRequest
): Promise<void> {
  if (!await hasPermission(user, 'asset', 'update')) {
    throw new Error('Permission denied: Cannot update assets');
  }

  const updateData: Record<string, unknown> = {};
  if (updates.category !== undefined) updateData.category = updates.category;
  if (updates.is_managed !== undefined) updateData.is_managed = updates.is_managed;
  if (updates.is_security_relevant !== undefined) updateData.is_security_relevant = updates.is_security_relevant;

  if (Object.keys(updateData).length > 0) {
    // No trigger stamps this where the table is Citus-distributed.
    updateData.updated_at = new Date();
    await tenantScopedTable(knex, tenant, 'software_catalog')
      .where({ software_id: softwareId })
      .update(updateData);
  }
}

/**
 * Get software installed on an asset. Requires asset:read.
 * Uses the normalized asset_software table with software_catalog join — the
 * same source as the client-level software view, so its drill lands on matching rows.
 */
export const getAssetSoftware = withAuth(async (
  user,
  { tenant },
  params: AssetSoftwareQueryParams
): Promise<AssetSoftwareListResponse | AssetActionError> => {
  const { knex } = await createTenantKnex();

  const {
    asset_id,
    include_uninstalled = false,
    category,
    software_type,
    search,
    page = 1,
    limit = 50,
  } = params;

  try {
    if (!await authorizeSoftwareAssetRead(knex, tenant, user, asset_id)) {
      return { software: [], total: 0, page, limit };
    }

    // Base query using the view for convenience
    let query = tenantScopedTable(knex, tenant, 'v_asset_software_details')
      .where('asset_id', asset_id);

    // Filter by current status
    if (!include_uninstalled) {
      query = query.where('is_current', true);
    }

    // Filter by category
    if (category) {
      query = query.where('category', category);
    }

    // Filter by software type
    if (software_type) {
      query = query.where('software_type', software_type);
    }

    // Search filter
    const term = search?.trim();
    if (term) {
      const pattern = containsPattern(term);
      query = query.where(function() {
        this.whereILike('software_name', pattern)
          .orWhereILike('publisher', pattern);
      });
    }

    // Get total count
    const countResult = await query.clone().count('* as count').first();
    const total = parseInt(String(countResult?.count || 0), 10);

    // Get paginated results
    const offset = (page - 1) * limit;
    const rows = await query
      .select(
        'software_id',
        'install_id', 'install_path', 'architecture', 'last_installed_at',
        'software_name as name',
        'publisher',
        'category',
        'software_type',
        'version',
        'install_date',
        'size_bytes',
        'first_seen_at',
        'is_current',
        'is_managed',
        'is_security_relevant'
      )
      .orderBy(['software_name', 'software_id', 'install_id'])
      .limit(limit)
      .offset(offset);

    const software: AssetSoftwareDisplayItem[] = rows.map((row: any) => ({
      software_id: row.software_id,
      install_id: row.install_id,
      install_path: row.install_path,
      architecture: row.architecture,
      last_installed_at: row.last_installed_at,
      name: row.name,
      publisher: row.publisher,
      category: row.category as SoftwareCategory,
      software_type: row.software_type as SoftwareType,
      version: row.version,
      install_date: row.install_date,
      size_bytes: row.size_bytes,
      first_seen_at: row.first_seen_at,
      is_current: row.is_current,
      is_managed: row.is_managed,
      is_security_relevant: row.is_security_relevant,
    }));

    return {
      software,
      total,
      page,
      limit,
    };
  } catch (error) {
    const expected = assetActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    console.error('Error getting asset software:', error);
    throw error;
  }
});

/**
 * Raw input for the REST asset gate. The route checks record access before calling this action and projects every
 * returned row under that retained decision before filtering, counting, or serializing it.
 */
export const getAssetSoftwareForApi = withAuth(async (
  user,
  { tenant },
  assetId: string,
): Promise<AssetSoftwareDisplayItem[] | AssetActionError> => {
  const { knex } = await createTenantKnex();
  try {
    if (!await hasPermission(user, 'asset', 'read')) {
      throw new Error('Permission denied: Cannot read assets');
    }
    if (!await authorizeSoftwareAssetRead(knex, tenant, user, assetId)) return [];
    const rows = await tenantScopedTable(knex, tenant, 'v_asset_software_details')
      .where('asset_id', assetId)
      .select(
        'install_id', 'install_path', 'architecture', 'last_installed_at',
        'software_id', 'software_name as name', 'publisher', 'category', 'software_type', 'version',
        'install_date', 'size_bytes', 'first_seen_at', 'is_current', 'is_managed', 'is_security_relevant',
      )
      .orderBy(['software_name', 'software_id', 'install_id']);
    return rows.map((row: any) => ({
      software_id: row.software_id,
      install_id: row.install_id,
      install_path: row.install_path,
      architecture: row.architecture,
      last_installed_at: row.last_installed_at,
      name: row.name,
      publisher: row.publisher,
      category: row.category as SoftwareCategory,
      software_type: row.software_type as SoftwareType,
      version: row.version,
      install_date: row.install_date,
      size_bytes: row.size_bytes,
      first_seen_at: row.first_seen_at,
      is_current: row.is_current,
      is_managed: row.is_managed,
      is_security_relevant: row.is_security_relevant,
    }));
  } catch (error) {
    const expected = assetActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});

/**
 * Get software summary statistics for an asset
 */
export const getAssetSoftwareSummary = withAuth(async (user, { tenant }, assetId: string): Promise<AssetSoftwareSummary | AssetActionError> => {
  const { knex } = await createTenantKnex();

  try {
    if (!await authorizeSoftwareAssetRead(knex, tenant, user, assetId)) {
      return emptyAssetSoftwareSummary();
    }

    const baseQuery = () => tenantScopedTable(knex, tenant, 'v_asset_software_details')
      .where('asset_id', assetId)
      .where('is_current', true);

    // Total installed
    const totalResult = await baseQuery().count('* as count').first();
    const total_installed = parseInt(String(totalResult?.count || 0), 10);

    // By category
    const categoryStats = await baseQuery()
      .select('category')
      .count('* as count')
      .groupBy('category');

    const by_category: Record<string, number> = {};
    for (const row of categoryStats) {
      by_category[row.category || 'Uncategorized'] = parseInt(String(row.count), 10);
    }

    // By type
    const typeStats = await baseQuery()
      .select('software_type')
      .count('* as count')
      .groupBy('software_type');

    const by_type: Record<SoftwareType, number> = {
      application: 0,
      driver: 0,
      update: 0,
      system: 0,
    };
    for (const row of typeStats) {
      if (row.software_type in by_type) {
        by_type[row.software_type as SoftwareType] = parseInt(String(row.count), 10);
      }
    }

    // Security software count
    const securityResult = await baseQuery()
      .where('is_security_relevant', true)
      .count('* as count')
      .first();
    const security_software_count = parseInt(String(securityResult?.count || 0), 10);

    // Managed software count
    const managedResult = await baseQuery()
      .where('is_managed', true)
      .count('* as count')
      .first();
    const managed_software_count = parseInt(String(managedResult?.count || 0), 10);

    // Recently installed (last 30 days)
    const thirtyDaysAgo = new Date();
    thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);
    const recentResult = await baseQuery()
      .where('last_installed_at', '>=', thirtyDaysAgo.toISOString())
      .count('* as count')
      .first();
    const recently_installed_count = parseInt(String(recentResult?.count || 0), 10);

    return {
      total_installed,
      by_category,
      by_type,
      security_software_count,
      managed_software_count,
      recently_installed_count,
    };
  } catch (error) {
    const expected = assetActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    console.error('Error getting asset software summary:', error);
    throw error;
  }
});

/**
 * Search for software across all assets (fleet-wide)
 */
export const searchSoftwareFleetWide = withAuth(async (
  user,
  { tenant },
  params: SoftwareSearchParams
): Promise<SoftwareSearchResponse | AssetActionError> => {
  const { knex } = await createTenantKnex();

  const {
    search,
    category,
    software_type,
    is_managed,
    is_security_relevant,
    client_id,
    page = 1,
    limit = 50,
  } = params;

  try {
    if (!await hasPermission(user, 'asset', 'read')) {
      throw new Error('Permission denied: Cannot read assets');
    }

    const allAssets = await tenantScopedTable(knex, tenant, 'assets')
      .select('asset_id', 'client_id');
    const readContext = await createAssetReadContext(knex, tenant, user);
    const readableAssets = await filterReadableAssets(knex, tenant, readContext, allAssets);
    const readableAssetIds = readableAssets.map((asset) => asset.asset_id);

    // Build base query for software catalog
    const db = tenantDb(knex, tenant);
    let catalogQuery = db.table('software_catalog as sc');

    // Apply filters
    if (search) {
      catalogQuery = catalogQuery.where(function() {
        this.whereILike('sc.name', `%${search}%`)
          .orWhereILike('sc.publisher', `%${search}%`);
      });
    }

    if (category) {
      catalogQuery = catalogQuery.where('sc.category', category);
    }

    if (software_type) {
      catalogQuery = catalogQuery.where('sc.software_type', software_type);
    }

    if (is_managed !== undefined) {
      catalogQuery = catalogQuery.where('sc.is_managed', is_managed);
    }

    if (is_security_relevant !== undefined) {
      catalogQuery = catalogQuery.where('sc.is_security_relevant', is_security_relevant);
    }

    // Compile the caller's record-level authorization into the install subquery.
    // Every aggregate, count, and preview is consequently based on readable assets.
    const currentAssetSoftware = db.table('asset_software as scoped_asw')
      .select('tenant', 'software_id', 'asset_id')
      .where('scoped_asw.is_current', true)
      .whereIn('scoped_asw.asset_id', readableAssetIds)
      .as('asw');
    let authorizedCatalogQuery = catalogQuery.clone();
    authorizedCatalogQuery = db.tenantJoinSubquery(authorizedCatalogQuery, currentAssetSoftware, 'asw.software_id', 'sc.software_id', {
      type: 'inner',
      rootTenantColumn: 'sc.tenant',
      joinedTenantColumn: 'asw.tenant',
    });

    // Client filtering participates in the same aggregate used for ranking and totals.
    const scopedAssets = db.table('assets as scoped_a')
      .select('tenant', 'asset_id', 'client_id')
      .whereIn('scoped_a.asset_id', readableAssetIds)
      .as('a');
    authorizedCatalogQuery = db.tenantJoinSubquery(authorizedCatalogQuery, scopedAssets, 'a.asset_id', 'asw.asset_id', {
      type: 'inner',
      rootTenantColumn: 'asw.tenant',
      joinedTenantColumn: 'a.tenant',
    });

    if (client_id) {
      authorizedCatalogQuery = authorizedCatalogQuery.where('a.client_id', client_id);
    }

    const countResult = await authorizedCatalogQuery.clone().countDistinct('sc.software_id as count').first();
    const total = parseInt(String(countResult?.count || 0), 10);

    // Get paginated software entries with authorized install counts.
    const offset = (page - 1) * limit;

    const softwareRows = await authorizedCatalogQuery.clone()
      .select(
        'sc.software_id',
        'sc.name',
        'sc.publisher',
        'sc.category',
        'sc.software_type',
        'sc.is_managed',
        'sc.is_security_relevant'
      )
      .countDistinct('asw.asset_id as install_count')
      .groupBy('sc.software_id', 'sc.name', 'sc.publisher', 'sc.category', 'sc.software_type', 'sc.is_managed', 'sc.is_security_relevant')
      .orderBy('install_count', 'desc').orderBy('sc.software_id')
      .limit(limit)
      .offset(offset);

    // For each software, get the assets that have it installed
    const results: SoftwareSearchResult[] = [];
    for (const sw of softwareRows) {
      let assetsQuery = tenantScopedTable(knex, tenant, 'v_asset_software_details')
        .where('software_id', sw.software_id)
        .where('is_current', true)
        .whereIn('asset_id', readableAssetIds);

      if (client_id) {
        assetsQuery = assetsQuery.where('client_id', client_id);
      }

      const assetRows = await assetsQuery
        .distinctOn('asset_id')
        .select(
          'asset_id',
          'asset_name',
          'asset_type',
          'client_id',
          'client_name',
          'version',
          'install_date'
        )
        .orderBy(['asset_id', 'install_id'])
        .limit(10); // Limit assets per software to avoid huge responses

      results.push({
        software_id: String(sw.software_id),
        name: String(sw.name),
        publisher: sw.publisher ? String(sw.publisher) : null,
        category: sw.category as SoftwareCategory,
        software_type: sw.software_type as SoftwareType,
        is_managed: Boolean(sw.is_managed),
        is_security_relevant: Boolean(sw.is_security_relevant),
        install_count: parseInt(String(sw.install_count), 10),
        assets: assetRows.map((a: any) => ({
          asset_id: a.asset_id,
          asset_name: a.asset_name,
          asset_type: a.asset_type,
          client_id: a.client_id,
          client_name: a.client_name,
          version: a.version,
          install_date: a.install_date,
        })),
      });
    }

    return {
      results,
      total,
      page,
      limit,
    };
  } catch (error) {
    const expected = assetActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    console.error('Error searching software fleet-wide:', error);
    throw error;
  }
});

/**
 * Update a software catalog entry (e.g., set category, managed flag)
 */
export const updateSoftwareCatalogEntry = withAuth(async (
  user,
  { tenant },
  softwareId: string,
  updates: UpdateSoftwareCatalogRequest
): Promise<void | AssetActionError> => {
  const { knex } = await createTenantKnex();

  try {
    await updateSoftwareCatalogEntryAuthorized(knex, tenant, user, softwareId, updates);
  } catch (error) {
    const expected = assetActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    console.error('Error updating software catalog entry:', error);
    throw error;
  }
});

/**
 * May the signed-in user change this asset's software? The write boundary's own
 * decision, asked before the Add/Edit/Remove affordances render.
 *
 * The seat authority's closed actions answer a different question — what a seat
 * class forbids whatever its role grants — and say nothing about the asset:update
 * permission, which the default Dispatcher, Finance and Project Manager roles do
 * not hold. Gating the controls on that alone offered buttons whose every save
 * was refused. A refusal (coarse, record-level or a missing asset) answers false;
 * an unexpected failure is thrown, so a transient fault reads as "unknown" to the
 * caller rather than as permission.
 */
export const canWriteAssetSoftware = withAuth(async (
  user,
  { tenant },
  assetId: string
): Promise<{ can_update: boolean }> => {
  const { knex } = await createTenantKnex();

  try {
    await authorizeSoftwareAssetWrite(knex, tenant, user, assetId);
    return { can_update: true };
  } catch (error) {
    if (assetActionErrorFrom(error)) {
      return { can_update: false };
    }
    console.error('Error checking asset software write access:', error);
    throw error;
  }
});

/**
 * Replace the whole software list of one asset. Titles absent from `items` are
 * marked uninstalled (never deleted, so their history survives); an empty list
 * is valid and marks everything uninstalled. Requires asset:update on the record.
 *
 * Field semantics for a sent title: an OMITTED key keeps the stored value, an
 * explicit null clears it. On an RMM-managed asset the provider's next sync
 * runs this same replacement from the device's own list, so a manual change can
 * be overwritten — the UI says so and the OpenAPI description repeats it.
 */
export const replaceAssetSoftware = withAuth(async (
  user,
  { tenant },
  assetId: string,
  items: ReplaceAssetSoftwareItem[],
  syncTimestamp?: Date
): Promise<ReplaceAssetSoftwareResult | AssetActionError> => {
  try {
    // The whole list is validated before anything is written — and here rather
    // than only in the REST route, because this action is a door of its own.
    const parsed = parseReplaceAssetSoftwareItems(items);
    if ('error' in parsed) throw softwareInputError(parsed.error);

    const { knex } = await createTenantKnex();
    return await knex.transaction(async (trx) => {
      const lockedAsset = await lockAssetForSoftwareWrite(trx, tenant, assetId);
      await authorizeSoftwareAssetWrite(trx, tenant, user, assetId);

      const stats = await syncAssetSoftwareList(
        trx,
        tenant,
        assetId,
        parsed.items.map(toSyncItem),
        syncTimestamp ?? manualSoftwareWriteTime(lockedAsset.software_inventory_observed_at),
        { explicitNulls: true }
      );

      return {
        installed: stats.installed,
        uninstalled: stats.uninstalled,
        total_current: stats.total_current,
      };
    });
  } catch (error) {
    const expected = assetActionErrorFrom(error instanceof SoftwareInventoryInputError ? softwareInputError(error.message) : error);
    if (expected) {
      return expected;
    }
    console.error('Error replacing asset software:', error);
    throw error;
  }
});

async function findInstallForMutation(
  trx: Knex.Transaction, tenant: string, assetId: string, softwareId: string,
  installId?: string, currentOnly = false,
) {
  let query = tenantScopedTable(trx, tenant, 'asset_software').where({ asset_id: assetId, software_id: softwareId });
  if (installId) query = query.where({ install_id: installId });
  if (currentOnly) query = query.where({ is_current: true });
  const rows = await query.select('install_id', 'is_current').orderBy('is_current', 'desc').limit(2);
  if (rows.length > 1 && (rows[0].is_current === rows[1].is_current)) {
    throw softwareInputError('install_id is required when multiple installations match');
  }
  return rows[0];
}

/** Add a distinct installation, or update a targeted or unambiguously matched installation. */
export const upsertAssetSoftwareEntry = withAuth(async (
  user,
  { tenant },
  assetId: string,
  entry: UpsertAssetSoftwareEntryParams
): Promise<UpsertAssetSoftwareEntryResult | AssetActionError> => {
  try {
    const validated = parseUpsertAssetSoftwareEntry(entry);
    if ('error' in validated) throw softwareInputError(validated.error);
    const input = validated.entry;

    const { knex } = await createTenantKnex();
    return await knex.transaction(async (trx) => {
      const lockedAsset = await lockAssetForSoftwareWrite(trx, tenant, assetId);
      await authorizeSoftwareAssetWrite(trx, tenant, user, assetId);

      const adding: boolean = input.intent === 'add';
      const softwareId = input.software_id !== undefined
        ? await requireSoftwareCatalogId(trx, tenant, input.software_id)
        : await findOrCreateSoftwareCatalogEntry(trx, tenant, {
          name: input.name.trim(),
          publisher: emptyToNull(input.publisher),
        }, { matchDisplayName: adding });
      const existing = adding ? undefined : await findInstallForMutation(trx, tenant, assetId, softwareId, input.install_id);
      if (input.install_id && !existing) throw softwareInputError('Installation not found on this asset');

      const stats = await syncAssetSoftwareList(trx, tenant, assetId, [{
        ...toSyncItem({ ...input, name: input.name ?? '' }),
        installId: existing?.install_id,
        softwareId,
      }], manualSoftwareWriteTime(lockedAsset.software_inventory_observed_at), {
        explicitNulls: true, replace: false, preserveCurrent: adding,
      });
      return { software_id: softwareId, installed: stats.installed > 0 };
    });
  } catch (error) {
    const expected = assetActionErrorFrom(error instanceof SoftwareInventoryInputError ? softwareInputError(error.message) : error);
    if (expected) {
      return expected;
    }
    console.error('Error saving asset software entry:', error);
    throw error;
  }
});

/**
 * Mark one title uninstalled on an asset. Never a hard delete: the row keeps
 * its first_seen_at and gains uninstalled_at, so the install history and the
 * recent-changes view stay intact. Requires asset:update on the record.
 */
export const markAssetSoftwareUninstalled = withAuth(async (
  user,
  { tenant },
  assetId: string,
  softwareId: string,
  installId?: string,
): Promise<MarkAssetSoftwareUninstalledResult | AssetActionError> => {
  try {
    if (!isSoftwareId(softwareId)) throw softwareInputError(SOFTWARE_ID_INVALID_MESSAGE);
    if (installId !== undefined && !isSoftwareId(installId)) throw softwareInputError(INSTALL_ID_INVALID_MESSAGE);

    const { knex } = await createTenantKnex();
    return await knex.transaction(async (trx) => {
      const lockedAsset = await lockAssetForSoftwareWrite(trx, tenant, assetId);
      await authorizeSoftwareAssetWrite(trx, tenant, user, assetId);

      const existing = await findInstallForMutation(trx, tenant, assetId, softwareId, installId, true);
      if (!existing) return { uninstalled: false };

      const now = manualSoftwareWriteTime(lockedAsset.software_inventory_observed_at);
      await tenantScopedTable(trx, tenant, 'asset_software')
        .where({ asset_id: assetId, software_id: softwareId, install_id: existing.install_id })
        .update({ is_current: false, uninstalled_at: now, installation_write_toggle: trx.raw('NOT installation_write_toggle') });
      await tenantScopedTable(trx, tenant, 'assets').where({ asset_id: assetId })
        .update({ software_inventory_observed_at: now });
      return { uninstalled: true };
    });
  } catch (error) {
    const expected = assetActionErrorFrom(asSoftwareWriteError(error));
    if (expected) {
      return expected;
    }
    console.error('Error marking asset software uninstalled:', error);
    throw error;
  }
});

/**
 * Get recently changed software (installs/uninstalls) for an asset
 */
export const getRecentSoftwareChanges = withAuth(async (
  user,
  { tenant },
  assetId: string,
  days: number = 30
): Promise<{
  installed: AssetSoftwareDisplayItem[];
  uninstalled: AssetSoftwareDisplayItem[];
} | AssetActionError> => {
  const { knex } = await createTenantKnex();

  try {
    if (!await authorizeSoftwareAssetRead(knex, tenant, user, assetId)) {
      return { installed: [], uninstalled: [] };
    }

    const sinceDate = new Date();
    sinceDate.setDate(sinceDate.getDate() - days);

    // Recently installed
    const installed = await tenantScopedTable(knex, tenant, 'v_asset_software_details')
      .where('asset_id', assetId)
      .where('is_current', true)
      .where('last_installed_at', '>=', sinceDate.toISOString())
      .select(
        'software_id',
        'install_id', 'install_path', 'architecture', 'last_installed_at',
        'software_name as name',
        'publisher',
        'category',
        'software_type',
        'version',
        'install_date',
        'size_bytes',
        'first_seen_at',
        'is_current',
        'is_managed',
        'is_security_relevant'
      )
      .orderBy('last_installed_at', 'desc').orderBy(['software_id', 'install_id']);

    // Recently uninstalled
    const uninstalled = await tenantScopedTable(knex, tenant, 'v_asset_software_details')
      .where('asset_id', assetId)
      .where('is_current', false)
      .where('uninstalled_at', '>=', sinceDate.toISOString())
      .select(
        'software_id',
        'install_id', 'install_path', 'architecture', 'last_installed_at',
        'software_name as name',
        'publisher',
        'category',
        'software_type',
        'version',
        'install_date',
        'size_bytes',
        'first_seen_at',
        'is_current',
        'is_managed',
        'is_security_relevant'
      )
      .orderBy('uninstalled_at', 'desc').orderBy(['software_id', 'install_id']);

    return {
      installed: installed.map((row: any) => ({
        software_id: row.software_id,
        install_id: row.install_id,
        install_path: row.install_path,
        architecture: row.architecture,
        last_installed_at: row.last_installed_at,
        name: row.name,
        publisher: row.publisher,
        category: row.category as SoftwareCategory,
        software_type: row.software_type as SoftwareType,
        version: row.version,
        install_date: row.install_date,
        size_bytes: row.size_bytes,
        first_seen_at: row.first_seen_at,
        is_current: row.is_current,
        is_managed: row.is_managed,
        is_security_relevant: row.is_security_relevant,
      })),
      uninstalled: uninstalled.map((row: any) => ({
        software_id: row.software_id,
        install_id: row.install_id,
        install_path: row.install_path,
        architecture: row.architecture,
        last_installed_at: row.last_installed_at,
        name: row.name,
        publisher: row.publisher,
        category: row.category as SoftwareCategory,
        software_type: row.software_type as SoftwareType,
        version: row.version,
        install_date: row.install_date,
        size_bytes: row.size_bytes,
        first_seen_at: row.first_seen_at,
        is_current: row.is_current,
        is_managed: row.is_managed,
        is_security_relevant: row.is_security_relevant,
      })),
    };
  } catch (error) {
    const expected = assetActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    console.error('Error getting recent software changes:', error);
    throw error;
  }
});

/**
 * Shared query builder for the client-level software summary (grid + export).
 * Only is_current installs count. Every table root and join carries the tenant
 * predicate via tenantDb; assets are filtered to the client.
 */
function buildClientSoftwareQuery(
  knex: Knex,
  tenant: string,
  clientId: string,
  search?: string
): Knex.QueryBuilder<any, any> {
  const db = tenantDb(knex, tenant);
  let query = db.table('asset_software as asw');
  query = db.tenantJoin(query, 'assets as a', 'a.asset_id', 'asw.asset_id');
  query = db.tenantJoin(query, 'software_catalog as sc', 'sc.software_id', 'asw.software_id');
  query = query.where('a.client_id', clientId).where('asw.is_current', true);

  const term = search?.trim();
  if (term) {
    query = query.whereILike('sc.name', containsPattern(term));
  }
  return query;
}

/**
 * Software installed across all of one client's assets, grouped by catalog
 * software_id (never the raw title). MSP-side, read-only, requires asset:read.
 */
export const getClientSoftwareSummary = withAuth(async (
  user,
  { tenant },
  params: ClientSoftwareSummaryParams
): Promise<ClientSoftwareSummaryResponse | AssetActionError> => {
  const { knex } = await createTenantKnex();
  const { clientId, search, page = 1, sortBy = 'title', sortDir } = params;

  try {
    if (!await hasPermission(user, 'asset', 'read')) {
      throw new Error('Permission denied: Cannot read assets');
    }

    const client = await tenantScopedTable(knex, tenant, 'clients')
      .where({ client_id: clientId })
      .first('client_id');
    if (!client) {
      throw new Error('Client not found');
    }

    const countRow = await buildClientSoftwareQuery(knex, tenant, clientId, search)
      .countDistinct('sc.software_id as count')
      .first();
    const total = parseInt(String(countRow?.count || 0), 10);

    const direction = (sortDir ?? (sortBy === 'assets' ? 'desc' : 'asc')) === 'desc' ? 'desc' : 'asc';
    let rowsQuery = buildClientSoftwareQuery(knex, tenant, clientId, search)
      .select('sc.software_id', 'sc.name as title')
      .select(
        knex.raw('array_remove(array_agg(DISTINCT asw.version), NULL) as versions'),
        knex.raw('count(DISTINCT asw.asset_id) as asset_count'),
        knex.raw('count(*) as install_count'),
        knex.raw(
          `(array_agg(DISTINCT jsonb_build_array(a.name, a.asset_id) ORDER BY jsonb_build_array(a.name, a.asset_id)))[1:${CLIENT_SOFTWARE_ASSET_PREVIEW_LIMIT}] as assets`
        ),
        knex.raw('max(asw.last_seen_at) as last_seen')
      )
      .groupBy('sc.software_id', 'sc.name');

    rowsQuery = sortBy === 'assets'
      ? rowsQuery.orderByRaw(`count(DISTINCT asw.asset_id) ${direction}`).orderBy('sc.name', 'asc')
      : rowsQuery.orderBy('sc.name', direction);
    rowsQuery = rowsQuery.orderBy('sc.software_id', 'asc');

    if (page !== 'all') {
      const safePage = Math.max(1, Math.floor(page) || 1);
      rowsQuery = rowsQuery.limit(CLIENT_SOFTWARE_PAGE_SIZE).offset((safePage - 1) * CLIENT_SOFTWARE_PAGE_SIZE);
    }

    const rows = await rowsQuery;
    const mapped: ClientSoftwareSummaryRow[] = rows.map((row: any) => ({
      software_id: String(row.software_id),
      title: String(row.title),
      versions: ((row.versions ?? []) as string[]).filter(version => version.trim()).sort(),
      asset_count: parseInt(String(row.asset_count), 10),
      install_count: parseInt(String(row.install_count), 10),
      assets: ((row.assets ?? []) as Array<[string, string]>).map(([name, asset_id]) => ({ asset_id, name })),
      last_seen: row.last_seen ? new Date(row.last_seen).toISOString() : null,
    }));

    return {
      rows: mapped,
      total,
      page: page === 'all' ? 'all' : Math.max(1, Math.floor(page) || 1),
      limit: page === 'all' ? total : CLIENT_SOFTWARE_PAGE_SIZE,
    };
  } catch (error) {
    const expected = assetActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    console.error('Error getting client software summary:', error);
    throw error;
  }
});
