import { tenantDb } from '@alga-psa/db';

const tenantScopedTable = (knex: any, table: string, tenant: string) => tenantDb(knex, tenant).table(table);

/** Rows per catalog lookup / insert / update statement; keeps a full-fleet payload off one giant statement. */
const CATALOG_LOOKUP_CHUNK = 200;
const WRITE_CHUNK = 500;

export function normalizeSoftwareName(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/[^\w\s.+-]/g, '');
}

/** One title as an RMM ingest or the manual write path sends it. */
export interface SoftwareInventoryItem {
  name: string;
  version?: string | null;
  publisher?: string | null;
  installPath?: string | null;
  install_date?: string | null;
  size_bytes?: number | null;
}

export interface SyncAssetSoftwareOptions {
  /**
   * Opt-in field semantics for the manual write path: an omitted field keeps the
   * stored value, an explicit null clears it. RMM ingests leave this off and keep
   * the merge-only behaviour, where a missing version never erases a known one.
   */
  explicitNulls?: boolean;
}

export interface SyncAssetSoftwareStats {
  /** Titles newly installed or reinstalled on the asset by this call. */
  installed: number;
  uninstalled: number;
  /** software_catalog rows this call actually created (never asset_software inserts). */
  catalogCreated: number;
  /** Titles left `is_current` on the asset after the sync. */
  total_current: number;
}

type CatalogPair = { name: string; normalizedName: string; publisher: string | null };

/**
 * Map key for a catalog identity. The NUL/SOH separators cannot occur in a
 * title or a publisher, so ("a b", null) never collides with ("a", "b"), and a
 * NULL publisher never collides with the empty string.
 */
function catalogKey(normalizedName: string, publisher: string | null): string {
  return `${normalizedName}\u0000${publisher === null ? '\u0001' : publisher}`;
}

function chunked<T>(items: readonly T[], size: number): T[][] {
  const groups: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    groups.push(items.slice(index, index + size));
  }
  return groups;
}

function normalizePublisher(publisher: unknown): string | null {
  return publisher ? String(publisher).trim() : null;
}

/**
 * The value a column takes for one item. Omitted (undefined) keeps the stored
 * value on both paths. An explicit null — and an empty string, which an RMM
 * sends for "unknown" — clears the column only on the explicit-null path;
 * otherwise it keeps what is stored, which is the `sw.version || existing.version`
 * merge the RMM ingests have always relied on (Datto reports version: null for
 * titles whose version it could not read).
 */
function mergeInstallField<T extends string | number>(
  next: T | null | undefined,
  current: T | null,
  explicitNulls: boolean,
): T | null {
  if (next === undefined) return current;
  if (next === null || (next as unknown) === '') return explicitNulls ? null : current;
  return next;
}

/** Comparable form of a stored column value, so an unchanged column is left out of the UPDATE. */
function comparable(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) {
    // Only install_date (a DATE column) arrives as a Date; keep its calendar day
    // whether the adapter encoded midnight locally or in UTC.
    const utcMidnight = value.getUTCHours() === 0 && value.getUTCMinutes() === 0
      && value.getUTCSeconds() === 0 && value.getUTCMilliseconds() === 0;
    const year = utcMidnight ? value.getUTCFullYear() : value.getFullYear();
    const month = (utcMidnight ? value.getUTCMonth() : value.getMonth()) + 1;
    const day = utcMidnight ? value.getUTCDate() : value.getDate();
    return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  }
  return String(value);
}

export async function findOrCreateSoftwareCatalogEntry(
  knex: any,
  tenant: string,
  input: { name: string; publisher?: string | null }
): Promise<string> {
  const normalizedName = normalizeSoftwareName(input.name);
  const publisher = normalizePublisher(input.publisher);

  const existing = await tenantScopedTable(knex, 'software_catalog', tenant)
    .where({ normalized_name: normalizedName, publisher })
    .first(['software_id']);
  if (existing?.software_id) return existing.software_id;

  const [row] = await tenantScopedTable(knex, 'software_catalog', tenant)
    .insert({
      tenant,
      name: input.name.trim(),
      normalized_name: normalizedName,
      publisher,
      category: 'application',
      software_type: 'application',
      is_managed: false,
      is_security_relevant: false,
    })
    .returning(['software_id']);

  return row.software_id;
}

/**
 * Catalog ids for every (normalized name, publisher) pair, created where missing.
 *
 * The catalog unique index is (tenant, normalized_name, publisher) and Postgres
 * treats NULLs as distinct, so it does not stop two concurrent syncs from
 * creating duplicate rows for a publisher-less title. That race is unchanged
 * from the per-item path this replaces; duplicates already in the table resolve
 * to the lowest software_id so a given title keeps landing on one row.
 */
async function resolveSoftwareCatalogIds(
  knex: any,
  tenant: string,
  pairs: readonly CatalogPair[],
): Promise<{ ids: Map<string, string>; created: number }> {
  const ids = new Map<string, string>();
  if (pairs.length === 0) return { ids, created: 0 };

  for (const group of chunked(pairs, CATALOG_LOOKUP_CHUNK)) {
    const rows = await tenantScopedTable(knex, 'software_catalog', tenant)
      .where((builder: any) => {
        for (const pair of group) {
          builder.orWhere({ normalized_name: pair.normalizedName, publisher: pair.publisher });
        }
      })
      .orderBy('software_id')
      .select(['software_id', 'normalized_name', 'publisher']);
    for (const row of rows) {
      const key = catalogKey(String(row.normalized_name), normalizePublisher(row.publisher));
      if (!ids.has(key)) ids.set(key, String(row.software_id));
    }
  }

  const missing = pairs.filter((pair) => !ids.has(catalogKey(pair.normalizedName, pair.publisher)));
  let created = 0;
  for (const group of chunked(missing, WRITE_CHUNK)) {
    const inserted = await tenantScopedTable(knex, 'software_catalog', tenant)
      .insert(group.map((pair) => ({
        tenant,
        name: pair.name,
        normalized_name: pair.normalizedName,
        publisher: pair.publisher,
        category: 'application',
        software_type: 'application',
        is_managed: false,
        is_security_relevant: false,
      })))
      .returning(['software_id', 'normalized_name', 'publisher']);
    for (const row of inserted) {
      ids.set(catalogKey(String(row.normalized_name), normalizePublisher(row.publisher)), String(row.software_id));
      created += 1;
    }
  }

  return { ids, created };
}

/**
 * Reconcile the full software list of one asset: titles in the list are current,
 * titles missing from it are marked uninstalled (never deleted, so the install
 * history survives). Batched into a handful of statements — one read of the
 * asset's rows, chunked catalog lookups, one insert per chunk, one UPDATE per
 * distinct patch and one for the uninstalls — because a workstation reports
 * thousands of titles and every RMM calls this on every device sync.
 *
 * Two payload items that resolve to the same catalog identity (same normalized
 * name and publisher) collapse to one row: the LAST item in the list wins.
 */
export async function syncAssetSoftwareList(
  knex: any,
  tenant: string,
  assetId: string,
  softwareList: readonly SoftwareInventoryItem[],
  syncTimestamp: Date = new Date(),
  options: SyncAssetSoftwareOptions = {},
): Promise<SyncAssetSoftwareStats> {
  const explicitNulls = options.explicitNulls === true;

  const requested = new Map<string, { item: SoftwareInventoryItem } & CatalogPair>();
  for (const sw of softwareList) {
    if (!sw?.name) continue;
    const normalizedName = normalizeSoftwareName(sw.name);
    const publisher = normalizePublisher(sw.publisher);
    requested.set(catalogKey(normalizedName, publisher), {
      item: sw,
      name: String(sw.name).trim(),
      normalizedName,
      publisher,
    });
  }

  const existingRows: Array<Record<string, any>> = await tenantScopedTable(knex, 'asset_software', tenant)
    .where({ asset_id: assetId })
    .select(['software_id', 'version', 'install_path', 'install_date', 'size_bytes', 'is_current']);
  const existingBySoftwareId = new Map<string, Record<string, any>>(
    existingRows.map((row) => [String(row.software_id), row]),
  );

  const { ids: catalogIds, created: catalogCreated } = await resolveSoftwareCatalogIds(
    knex,
    tenant,
    [...requested.values()],
  );

  const stats: SyncAssetSoftwareStats = { installed: 0, uninstalled: 0, catalogCreated, total_current: 0 };
  const seenSoftwareIds = new Set<string>();
  const inserts: Array<Record<string, any>> = [];
  const updateGroups = new Map<string, { patch: Record<string, any>; softwareIds: string[] }>();

  for (const [key, entry] of requested) {
    const softwareId = catalogIds.get(key);
    if (!softwareId || seenSoftwareIds.has(softwareId)) continue;
    seenSoftwareIds.add(softwareId);

    const sw = entry.item;
    const existing = existingBySoftwareId.get(softwareId);

    if (!existing) {
      inserts.push({
        tenant,
        asset_id: assetId,
        software_id: softwareId,
        version: mergeInstallField(sw.version, null, explicitNulls),
        install_path: mergeInstallField(sw.installPath, null, explicitNulls),
        install_date: mergeInstallField(sw.install_date, null, explicitNulls),
        size_bytes: mergeInstallField(sw.size_bytes, null, explicitNulls),
        first_seen_at: syncTimestamp,
        last_seen_at: syncTimestamp,
        is_current: true,
      });
      stats.installed += 1;
      continue;
    }

    const patch: Record<string, any> = { last_seen_at: syncTimestamp };
    const columns: Array<[string, string | number | null]> = [
      ['version', mergeInstallField(sw.version, existing.version ?? null, explicitNulls)],
      ['install_path', mergeInstallField(sw.installPath, existing.install_path ?? null, explicitNulls)],
      ['install_date', mergeInstallField(sw.install_date, existing.install_date ?? null, explicitNulls)],
      ['size_bytes', mergeInstallField(sw.size_bytes, existing.size_bytes ?? null, explicitNulls)],
    ];
    for (const [column, value] of columns) {
      // Writing a column back as it already is only fragments the grouped UPDATEs.
      if (comparable(value) !== comparable(existing[column])) patch[column] = value;
    }
    if (!existing.is_current) {
      patch.is_current = true;
      patch.uninstalled_at = null;
      stats.installed += 1;
    }

    const groupKey = JSON.stringify(
      Object.keys(patch).sort().map((column) => [column, comparable(patch[column])]),
    );
    const group = updateGroups.get(groupKey);
    if (group) group.softwareIds.push(softwareId);
    else updateGroups.set(groupKey, { patch, softwareIds: [softwareId] });
  }

  for (const group of chunked(inserts, WRITE_CHUNK)) {
    await tenantScopedTable(knex, 'asset_software', tenant).insert(group);
  }

  for (const group of updateGroups.values()) {
    for (const idGroup of chunked(group.softwareIds, WRITE_CHUNK)) {
      await tenantScopedTable(knex, 'asset_software', tenant)
        .where({ asset_id: assetId })
        .whereIn('software_id', idGroup)
        .update(group.patch);
    }
  }

  const uninstalledIds = existingRows
    .filter((row) => row.is_current && !seenSoftwareIds.has(String(row.software_id)))
    .map((row) => String(row.software_id));
  for (const idGroup of chunked(uninstalledIds, WRITE_CHUNK)) {
    await tenantScopedTable(knex, 'asset_software', tenant)
      .where({ asset_id: assetId, is_current: true })
      .whereIn('software_id', idGroup)
      .update({ is_current: false, uninstalled_at: syncTimestamp });
  }
  stats.uninstalled = uninstalledIds.length;
  stats.total_current = seenSoftwareIds.size;

  return stats;
}

// Name the Tactical action and the NinjaOne sync already use for this helper.
export const syncAssetSoftwareToNormalizedTables = syncAssetSoftwareList;
