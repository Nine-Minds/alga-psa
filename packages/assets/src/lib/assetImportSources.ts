import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import type { AssetImportSource } from '@alga-psa/types';
import { formatImportSourceSystem, resolveImportSourceSystem } from './assetImportSourceDisplay';

interface RawAssetImportSourceRow {
  target_entity_id: string;
  source_record_id: string;
  namespace: string;
  created_at: Date | string | null;
  source_system: string | null;
}

function toIsoTimestamp(value: Date | string | null | undefined): string | undefined {
  if (!value) return undefined;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
}

/**
 * Batch-load import provenance for a set of assets from `migration_identity_mappings`,
 * tenant-scoped left-joined to `migration_jobs` to resolve `source_system`.
 *
 * Rows are ordered deterministically (most recent mapping first, tie-broken by mapping ID).
 * Only the source system's own `source_record_id` is exposed — never Alga UUIDs.
 */
export async function getAssetImportSourcesForAssets(
  conn: Knex | Knex.Transaction,
  tenant: string,
  assetIds: readonly string[]
): Promise<Map<string, AssetImportSource[]>> {
  const uniqueAssetIds = Array.from(new Set(assetIds.filter(Boolean)));
  const result = new Map<string, AssetImportSource[]>();
  if (uniqueAssetIds.length === 0) {
    return result;
  }

  const db = tenantDb(conn, tenant);
  const query = db
    .table<RawAssetImportSourceRow>('migration_identity_mappings as mim')
    .select(
      'mim.target_entity_id',
      'mim.source_record_id',
      'mim.namespace',
      'mim.created_at',
      'mj.source_system'
    )
    .where('mim.target_entity_type', 'asset')
    .whereIn('mim.target_entity_id', uniqueAssetIds)
    .orderBy('mim.created_at', 'desc')
    .orderBy('mim.migration_identity_mapping_id', 'asc');

  db.tenantJoin(query, 'migration_jobs as mj', 'mj.migration_job_id', 'mim.migration_job_id', {
    type: 'left',
  });

  const rows = (await query) as RawAssetImportSourceRow[];

  for (const row of rows) {
    const sourceSystem = resolveImportSourceSystem(row.source_system, row.namespace);
    const entry: AssetImportSource = {
      source_system: sourceSystem,
      source_system_label: formatImportSourceSystem(sourceSystem, row.namespace),
      source_id: row.source_record_id,
      namespace: row.namespace,
      imported_at: toIsoTimestamp(row.created_at),
    };
    const existing = result.get(row.target_entity_id);
    if (existing) {
      existing.push(entry);
    } else {
      result.set(row.target_entity_id, [entry]);
    }
  }

  return result;
}

/** Load import provenance for a single asset. */
export async function getAssetImportSources(
  conn: Knex | Knex.Transaction,
  tenant: string,
  assetId: string
): Promise<AssetImportSource[]> {
  const byAsset = await getAssetImportSourcesForAssets(conn, tenant, [assetId]);
  return byAsset.get(assetId) ?? [];
}
