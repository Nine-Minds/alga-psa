import { createHash, randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';

const CATALOG_LOOKUP_CHUNK = 200;
const WRITE_CHUNK = 500;

export function normalizeSoftwareName(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, ' ').replace(/[^\w\s.+-]/g, '');
}

export interface SoftwareInventoryItem {
  name: string;
  installId?: string;
  softwareId?: string;
  version?: string | null;
  publisher?: string | null;
  installPath?: string | null;
  architecture?: string | null;
  install_date?: string | null;
  size_bytes?: number | null;
}

type InventorySource = 'manual' | 'shared' | 'ninjaone' | 'tacticalrmm' | 'datto' | 'action1' | 'xcitium';

interface CatalogAttributes {
  category: string | null;
  software_type: string;
  is_security_relevant: boolean;
}

interface SyncAssetSoftwareOptions {
  source?: InventorySource;
  explicitNulls?: boolean;
  complete?: boolean;
  replace?: boolean;
  preserveCurrent?: boolean;
  normalizeName?: (name: string) => string;
  normalizePublisher?: (publisher: string | null | undefined) => string | null;
  catalogAttributes?: (name: string) => CatalogAttributes;
}

export interface SyncAssetSoftwareStats {
  applied: boolean;
  installed: number;
  uninstalled: number;
  catalogCreated: number;
  total_current: number;
  conflictingObservations: number;
  installedIds: string[];
  uninstalledIds: string[];
}

type CatalogPair = {
  name: string;
  normalizedName: string;
  publisher: string | null;
  displayNameKey?: string;
};

interface InstallFields {
  version: string | null;
  install_path: string | null;
  architecture: string | null;
}

interface StoredInstall extends InstallFields {
  install_id: string;
  install_key: string;
  software_id: string;
  inventory_source: InventorySource | null;
  install_date: Date | string | null;
  size_bytes: string | number | null;
  is_current: boolean;
}

type Observation = Partial<InstallFields> & {
  install_date?: string | null;
  size_bytes?: number | null;
};

const identityColumns = ['version', 'install_path', 'architecture'] as const;
const observationColumns = [...identityColumns, 'install_date', 'size_bytes'] as const;

const catalogKey = (pair: { normalizedName: string; publisher: string | null }) =>
  JSON.stringify([pair.normalizedName, pair.publisher]);

function* chunked<T>(items: readonly T[], size: number): Generator<T[]> {
  for (let index = 0; index < items.length; index += size) {
    yield items.slice(index, index + size);
  }
}

function catalogPair(
  item: SoftwareInventoryItem,
  normalizeName: (name: string) => string,
  normalizePublisher = (publisher: string | null | undefined) => publisher?.trim() || null,
): CatalogPair {
  const name = item.name.trim();
  return { name, normalizedName: normalizeName(name), publisher: normalizePublisher(item.publisher) };
}

function inTransaction<T>(knex: Knex, work: (trx: Knex.Transaction) => Promise<T>): Promise<T> {
  return knex.isTransaction ? work(knex as Knex.Transaction) : knex.transaction(work);
}

export async function lockAssetForSoftwareWrite(trx: Knex.Transaction, tenant: string, assetId: string) {
  const asset = await tenantDb(trx, tenant).table('assets')
    .where({ asset_id: assetId }).forUpdate().first('software_inventory_observed_at');
  if (!asset) throw new Error('Asset not found');
  return asset;
}

export async function findOrCreateSoftwareCatalogEntry(
  knex: Knex,
  tenant: string,
  input: { name: string; publisher?: string | null },
  options: Pick<SyncAssetSoftwareOptions, 'normalizeName' | 'catalogAttributes'> & { matchDisplayName?: boolean } = {},
): Promise<string> {
  const pair = catalogPair(input, options.normalizeName ?? normalizeSoftwareName);
  if (options.matchDisplayName) pair.displayNameKey = pair.name.toLowerCase();
  return inTransaction(knex, async trx => {
    const { ids } = await resolveSoftwareCatalogIds(trx, tenant, [pair], options.catalogAttributes);
    return ids.get(catalogKey(pair))!;
  });
}

async function resolveSoftwareCatalogIds(
  trx: Knex.Transaction,
  tenant: string,
  pairs: readonly CatalogPair[],
  catalogAttributes?: SyncAssetSoftwareOptions['catalogAttributes'],
): Promise<{ ids: Map<string, string>; created: number }> {
  const db = tenantDb(trx, tenant);
  const ids = new Map<string, string>();
  const insertNames = new Map<CatalogPair, string>();
  const lookup = async (pending: readonly CatalogPair[]) => {
    // For a manual Add, use both keys to find candidates, then require
    // the displayed title and publisher to agree before reusing either row.
    for (const pair of pending) {
      if (pair.displayNameKey === undefined) continue;
      const candidates = await db.table('software_catalog')
        .where({ publisher: pair.publisher })
        .whereIn('normalized_name', [pair.normalizedName, pair.displayNameKey])
        .select('software_id', 'normalized_name', 'name');
      const matches = candidates.filter(row => row.name.trim().toLowerCase() === pair.displayNameKey);
      if (matches.length > 1) {
        throw new SoftwareInventoryInputError('Multiple catalog titles match this name and publisher');
      }
      if (matches.length === 1) {
        ids.set(catalogKey(pair), matches[0].software_id);
        continue;
      }
      const insertName = candidates.some(row => row.normalized_name === pair.normalizedName)
        ? pair.displayNameKey : pair.normalizedName;
      if (candidates.some(row => row.normalized_name === insertName)) {
        throw new SoftwareInventoryInputError('Software catalog key is already used by another title');
      }
      insertNames.set(pair, insertName);
    }
    for (const group of chunked(pending.filter(pair => pair.displayNameKey === undefined), CATALOG_LOOKUP_CHUNK)) {
      const rows = await db.table('software_catalog')
        .where(builder => {
          for (const pair of group) {
            builder.orWhere({ normalized_name: pair.normalizedName, publisher: pair.publisher });
          }
        })
        .orderBy('software_id')
        .select('software_id', 'normalized_name', 'publisher');
      for (const row of rows) {
        const key = catalogKey({ normalizedName: row.normalized_name, publisher: row.publisher });
        if (!ids.has(key)) ids.set(key, row.software_id);
      }
    }
  };

  await lookup(pairs);
  const missing = () => pairs.filter(pair => !ids.has(catalogKey(pair)));
  if (!missing().length) return { ids, created: 0 };

  // PostgreSQL's catalog uniqueness allows repeated NULL publishers. Serialize
  // misses across application writers on the coordinator, then look again.
  await trx.raw("SELECT pg_advisory_xact_lock(hashtextextended('software-catalog:' || ?::text, 0))", [tenant]);
  await lookup(missing());
  let created = 0;
  for (const group of chunked(missing(), WRITE_CHUNK)) {
    const requestedKeys = new Map<string, string>();
    const rows = await db.table('software_catalog').insert(group.map(pair => {
      const normalizedName = insertNames.get(pair) ?? pair.normalizedName;
      requestedKeys.set(catalogKey({ normalizedName, publisher: pair.publisher }), catalogKey(pair));
      return {
        tenant,
        name: pair.name,
        normalized_name: normalizedName,
        publisher: pair.publisher,
        category: 'application',
        software_type: 'application',
        is_managed: false,
        is_security_relevant: false,
        ...catalogAttributes?.(pair.name),
      };
    }))
      .onConflict(['tenant', 'normalized_name', 'publisher']).ignore()
      .returning(['software_id', 'normalized_name', 'publisher']);
    for (const row of rows) {
      const insertedKey = catalogKey({ normalizedName: row.normalized_name, publisher: row.publisher });
      ids.set(requestedKeys.get(insertedKey) ?? insertedKey, row.software_id);
      created++;
    }
  }
  await lookup(missing());
  if (missing().length) throw new Error('Could not resolve software catalog entries');
  return { ids, created };
}

function identityTuple(source: InventorySource | null, fields: Partial<InstallFields>): string {
  return JSON.stringify([source, ...identityColumns.map(column => fields[column] || null)]);
}

function installationKey(tuple: string): string {
  return 'v1:' + createHash('sha256').update(tuple).digest('hex');
}

export function unboundSoftwareInstallationKey(fields: Partial<InstallFields>): string | undefined {
  if (identityColumns.some(column => fields[column])) return installationKey(identityTuple(null, fields));
}

function observation(item: SoftwareInventoryItem, explicitNulls: boolean): Observation {
  const present = <T extends string | number>(value: T | null | undefined) => {
    if (value === undefined) return undefined;
    if (value === null || (typeof value === 'string' && value.trim() === '')) return explicitNulls ? null : undefined;
    return value;
  };
  return {
    version: present(item.version),
    install_path: present(item.installPath),
    architecture: present(item.architecture),
    install_date: present(item.install_date),
    size_bytes: present(item.size_bytes),
  };
}

function installFields(fields: Observation, existing?: StoredInstall): InstallFields {
  const merged = (column: keyof InstallFields) =>
    fields[column] === undefined ? existing?.[column] || null : fields[column];
  return { version: merged('version'), install_path: merged('install_path'), architecture: merged('architecture') };
}

function assertIdentity(existing: StoredInstall, tuple: string) {
  if (!existing.inventory_source || identityTuple(existing.inventory_source, existing) !== tuple) {
    throw new Error('Software installation key matches a different identity tuple');
  }
}

function isUnboundInstallation(row: StoredInstall) {
  return row.inventory_source === null;
}

function compatibleUnbound(row: StoredInstall, fields: Observation) {
  const known = identityColumns.filter(column => row[column]);
  return known.length > 0 && known.every(column => row[column] === fields[column]);
}

interface Candidate {
  softwareId: string;
  target?: StoredInstall;
  fields: Observation;
}

function matchesNonVersionIdentity(fields: Observation, row: StoredInstall): boolean {
  return (row.install_path ?? null) === (fields.install_path ?? null)
    && (row.architecture ?? null) === (fields.architecture ?? null);
}

/**
 * Resolve a complete non-manual RMM snapshot against stored rows before writing.
 * Exact and unbound matches are claimed first so blank-version preservation is
 * independent of input order and never steals a row claimed by a versioned entry.
 */
function matchProviderSnapshot(
  source: InventorySource,
  softwareId: string,
  siblings: readonly Candidate[],
  stored: readonly StoredInstall[],
  byKey: ReadonlyMap<string, StoredInstall>,
): Map<Candidate, StoredInstall> {
  const matched = new Map<Candidate, StoredInstall>();
  const claimed = new Set<string>();
  const inactiveExact = new Map<Candidate, StoredInstall>();

  const claim = (candidate: Candidate, row: StoredInstall) => {
    matched.set(candidate, row);
    claimed.add(row.install_id);
  };

  for (const candidate of siblings) {
    const requestedTuple = identityTuple(source, candidate.fields);
    const exact = byKey.get(JSON.stringify([softwareId, installationKey(requestedTuple)]));
    if (exact) {
      assertIdentity(exact, requestedTuple);
      if (candidate.fields.version === undefined && !exact.is_current) {
        inactiveExact.set(candidate, exact);
        continue;
      }
      claim(candidate, exact);
      continue;
    }
    const unbound = stored.filter(row => isUnboundInstallation(row) && compatibleUnbound(row, candidate.fields)
      && siblings.filter(other => compatibleUnbound(row, other.fields)).length === 1);
    if (unbound.length === 1) claim(candidate, unbound[0]);
  }

  for (const candidate of siblings) {
    if (matched.has(candidate)) continue;
    if (candidate.fields.version === undefined) {
      const currentMatches = stored.filter(row =>
        row.is_current
        && (row.inventory_source === source || row.inventory_source === null)
        && matchesNonVersionIdentity(candidate.fields, row));
      if (currentMatches.length === 1 && !claimed.has(currentMatches[0].install_id)) {
        const [preserved] = currentMatches;
        const unboundContested = isUnboundInstallation(preserved)
          && siblings.some(other => other !== candidate && compatibleUnbound(preserved, other.fields));
        const promotedKey = installationKey(identityTuple(preserved.inventory_source ?? source, preserved));
        const occupied = byKey.get(JSON.stringify([softwareId, promotedKey]));
        if (!unboundContested && (!occupied || occupied.install_id === preserved.install_id)) {
          claim(candidate, preserved);
          continue;
        }
      }
    }
    const fallback = inactiveExact.get(candidate);
    if (fallback && !claimed.has(fallback.install_id)) {
      claim(candidate, fallback);
    }
  }

  return matched;
}

function matchesSuppliedIdentity(candidate: Candidate, row: StoredInstall) {
  return identityColumns.every(column =>
    candidate.fields[column] === undefined || candidate.fields[column] === row[column]);
}

/** Resolve a PUT against its pre-image before any installation is changed. */
function matchReplacement(candidates: Candidate[], stored: StoredInstall[]): Map<Candidate, StoredInstall> {
  const matched = new Map<Candidate, StoredInstall>();
  const claimed = new Set<string>();
  const pending = new Map<Candidate, StoredInstall[]>();
  const retained = new Map<StoredInstall, Candidate[]>();
  for (const candidate of candidates) {
    const exact = candidate.target ? [candidate.target] : stored.filter(row => matchesSuppliedIdentity(candidate, row));
    if (exact.length !== 1) continue;
    const [row] = exact;
    const siblings = retained.get(row) ?? [];
    siblings.push(candidate);
    retained.set(row, siblings);
  }

  for (const candidate of candidates) {
    if (candidate.target) {
      matched.set(candidate, candidate.target);
      claimed.add(candidate.target.install_id);
      continue;
    }
    // A null can clear a field on a matched row. When another entry
    // explicitly retains the stored value, the null describes a sibling.
    let compatible = stored.filter(row => identityColumns.every(column =>
      candidate.fields[column] == null || candidate.fields[column] === row[column]));
    if (!compatible.length) {
      // Unbound rows may lack identity fields. Promote one only when its
      // known values agree with a single observation in this snapshot.
      compatible = stored.filter(row => isUnboundInstallation(row) && compatibleUnbound(row, candidate.fields)
        && candidates.filter(other => compatibleUnbound(row, other.fields)).length === 1);
    }
    const cleared = identityColumns.filter(column => candidate.fields[column] === null);
    if (cleared.length) {
      compatible = compatible.filter(row => !retained.get(row)?.some(other =>
        cleared.some(column => row[column] !== null && (
          other.fields[column] === row[column] || (other.target && other.fields[column] === undefined)
        ))));
    }
    if (compatible.length) pending.set(candidate, compatible);
  }

  while (pending.size) {
    const available = [...pending].map(([candidate, rows]) => ({
      candidate,
      rows: rows.filter(row => !claimed.has(row.install_id)),
    }));
    if (available.some(({ rows }) => !rows.length)) {
      throw new SoftwareInventoryInputError('Multiple entries address the same installation');
    }

    // Resolve forced sibling claims before using exact identity and current
    // status as preferences. Keep historical alternatives until a row is claimed.
    let forced = available.filter(({ rows }) => rows.length === 1);
    if (!forced.length) {
      const uniquePreferences = (prefer: (candidate: Candidate, row: StoredInstall) => boolean) => {
        const proposed = available.map(({ candidate, rows }) => ({
          candidate, rows: rows.filter(row => prefer(candidate, row)),
        })).filter(({ rows }) => rows.length === 1);
        const counts = new Map<string, number>();
        for (const { rows: [row] } of proposed) {
          counts.set(row.install_id, (counts.get(row.install_id) ?? 0) + 1);
        }
        return proposed.filter(({ rows: [row] }) => counts.get(row.install_id) === 1);
      };
      forced = uniquePreferences(matchesSuppliedIdentity);
      if (!forced.length) forced = uniquePreferences((_candidate, row) => row.is_current);
    }

    if (!forced.length) {
      throw new SoftwareInventoryInputError('Installation ID is required for an ambiguous software entry');
    }
    for (const { candidate, rows: [row] } of forced) {
      if (claimed.has(row.install_id)) {
        throw new SoftwareInventoryInputError('Multiple entries address the same installation');
      }
      matched.set(candidate, row);
      pending.delete(candidate);
      claimed.add(row.install_id);
    }
  }
  return matched;
}

function observationValue<T>(incoming: T | undefined, previous: T | undefined): T | undefined {
  if (previous === undefined) return incoming;
  if (incoming === undefined) return previous;
  // Explicit clears sort after supplied values. Within supplied values use a
  // stable ordering independent of locale and delivery order.
  return JSON.stringify(incoming) < JSON.stringify(previous) ? incoming : previous;
}

export class SoftwareInventoryInputError extends Error {}

export const SOFTWARE_CHANGES_PAUSED_MESSAGE =
  'Software changes are paused until an administrator finishes the upgrade.';
export const SOFTWARE_CHANGES_PAUSED_MESSAGE_KEY = 'msp/assets:errors.asset.softwareChangesPaused';

/** Screens and routes recognise this by `name`, so client code need not import this server module. */
export class SoftwareChangesPausedError extends Error {
  constructor(cause: unknown) {
    super(SOFTWARE_CHANGES_PAUSED_MESSAGE, { cause });
    this.name = 'SoftwareChangesPausedError';
  }
}

/**
 * Between the migration and the operator's switch, a check constraint rejects installation-aware
 * writes. Returns the error to surface for that rejection, and any other error unchanged.
 * Citus appends the shard id to the constraint name.
 */
export function asSoftwareWriteError(error: unknown): unknown {
  const { code, constraint } = (error ?? {}) as { code?: unknown; constraint?: unknown };
  return code === '23514' && typeof constraint === 'string'
    && /^asset_software_legacy_writers_check(_\d+)?$/.test(constraint)
    ? new SoftwareChangesPausedError(error)
    : error;
}

/**
 * A provider can report a program without a name. Provider ingests leave such an entry out.
 * A list that has entries but no named one is incomplete: it must not replace the stored list.
 */
export function withoutNamelessSoftware<T>(items: readonly T[], nameOf: (item: T) => unknown) {
  const named = items.filter(item => {
    const name = nameOf(item);
    return typeof name === 'string' && name.trim() !== '';
  });
  const nameless = items.length - named.length;
  return { named, nameless, incomplete: nameless > 0 && named.length === 0 };
}

export async function syncAssetSoftwareList(
  knex: Knex,
  tenant: string,
  assetId: string,
  softwareList: readonly SoftwareInventoryItem[],
  syncTimestamp: Date = new Date(),
  options: SyncAssetSoftwareOptions = {},
): Promise<SyncAssetSoftwareStats> {
  const explicitNulls = options.explicitNulls === true;
  const source = options.source ?? (explicitNulls ? 'manual' : 'shared');
  const normalizeName = options.normalizeName ?? normalizeSoftwareName;
  const manualReplacement = explicitNulls && options.replace !== false;
  const write = async (trx: Knex.Transaction): Promise<SyncAssetSoftwareStats> => {
    const db = tenantDb(trx, tenant);
    const asset = await lockAssetForSoftwareWrite(trx, tenant, assetId);
    const stats: SyncAssetSoftwareStats = {
      applied: false, installed: 0, uninstalled: 0, catalogCreated: 0, total_current: 0,
      conflictingObservations: 0, installedIds: [], uninstalledIds: [],
    };
    if (options.complete === false || (asset.software_inventory_observed_at
      && syncTimestamp <= new Date(asset.software_inventory_observed_at))) {
      const count = await db.table('asset_software').where({ asset_id: assetId, is_current: true }).count('* as total').first();
      stats.total_current = Number(count?.total ?? 0);
      return stats;
    }

    const rows: StoredInstall[] = await db.table('asset_software').where({ asset_id: assetId });
    const byId = new Map<string, StoredInstall | null>();
    for (const row of rows) byId.set(row.install_id, byId.has(row.install_id) ? null : row);
    const rowKey = (row: StoredInstall) => JSON.stringify([row.software_id, row.install_id]);
    const byKey = new Map(rows.map(row => [JSON.stringify([row.software_id, row.install_key]), row]));
    const bySoftware = new Map<string, StoredInstall[]>();
    for (const row of rows) {
      const siblings = bySoftware.get(row.software_id) ?? [];
      siblings.push(row);
      bySoftware.set(row.software_id, siblings);
    }

    const pairs = new Map<string, CatalogPair>();
    const requested = softwareList.map(item => {
      const target = item.installId ? (
        item.softwareId
          ? bySoftware.get(item.softwareId)?.find(row => row.install_id === item.installId)
          : byId.get(item.installId) ?? undefined
      ) : undefined;
      if (item.installId && (!explicitNulls || !target)) {
        throw new SoftwareInventoryInputError('Installation not found on this asset');
      }
      // Preserve provider titles that the ASCII normalizer strips completely.
      // The fallback retains the original characters that normalizer excludes.
      const pair = catalogPair(item, name => {
        const normalized = normalizeName(name);
        return explicitNulls || normalized.trim() ? normalized : name.toLowerCase().normalize('NFC');
      }, options.normalizePublisher);
      const key = catalogKey(pair);
      if (!target && !item.softwareId) {
        if (!pair.normalizedName) throw new SoftwareInventoryInputError('Software name is required');
        const previous = pairs.get(key);
        if (!previous || pair.name < previous.name) pairs.set(key, pair);
      }
      return { target, softwareId: item.softwareId, key, fields: observation(item, explicitNulls) };
    });

    const catalog = await resolveSoftwareCatalogIds(trx, tenant, [...pairs.values()], options.catalogAttributes);
    stats.catalogCreated = catalog.created;

    const candidates = new Map<string, Candidate>();
    const conflicts = new Set<string>();
    for (const { target, softwareId: provided, key, fields } of requested) {
      const softwareId = target?.software_id ?? provided ?? catalog.ids.get(key)!;
      // A PUT distinguishes an omitted field from an explicit clear.
      const identity = target?.install_id ?? (manualReplacement
        ? JSON.stringify(identityColumns.map(column => fields[column] === undefined ? [] : [fields[column]]))
        : identityTuple(source, fields));
      const candidateKey = JSON.stringify([softwareId, identity]);
      const previous = candidates.get(candidateKey);
      if (!previous) {
        candidates.set(candidateKey, { softwareId, target, fields });
        continue;
      }
      const merge = <K extends keyof Observation>(column: K) => {
        if (previous.fields[column] !== undefined && fields[column] !== undefined &&
          previous.fields[column] !== fields[column]) {
          if (target && identityColumns.some(identityColumn => identityColumn === column)) {
            throw new SoftwareInventoryInputError('Conflicting identity fields for one installation');
          }
          conflicts.add(candidateKey);
        }
        previous.fields[column] = observationValue(fields[column], previous.fields[column]);
      };
      for (const column of observationColumns) merge(column);
    }

    const candidatesBySoftware = new Map<string, Candidate[]>();
    for (const candidate of candidates.values()) {
      const siblings = candidatesBySoftware.get(candidate.softwareId) ?? [];
      siblings.push(candidate);
      candidatesBySoftware.set(candidate.softwareId, siblings);
    }

    const replacementMatches = new Map<Candidate, StoredInstall>();
    const providerReplacement = !explicitNulls && options.replace !== false;
    if (manualReplacement) {
      for (const [softwareId, siblings] of candidatesBySoftware) {
        for (const [candidate, row] of matchReplacement(siblings, bySoftware.get(softwareId) ?? [])) {
          replacementMatches.set(candidate, row);
        }
      }
    } else if (providerReplacement) {
      for (const [softwareId, siblings] of candidatesBySoftware) {
        for (const [candidate, row] of matchProviderSnapshot(source, softwareId, siblings, bySoftware.get(softwareId) ?? [], byKey)) {
          replacementMatches.set(candidate, row);
        }
      }
    }

    const seen = new Set<string>();
    const proposedIdentities = new Set<string>();
    const keys = new Map<string, string>();
    const inserts: Record<string, unknown>[] = [];
    const updateGroups = new Map<string, { patch: Record<string, unknown>; keys: string[][] }>();

    for (const candidate of candidates.values()) {
      const { softwareId, fields, target } = candidate;
      const stored = bySoftware.get(softwareId) ?? [];

      let existing: StoredInstall | undefined;
      if (manualReplacement || providerReplacement) {
        existing = replacementMatches.get(candidate);
      } else {
        const requestedTuple = identityTuple(source, fields);
        const exact = byKey.get(JSON.stringify([softwareId, installationKey(requestedTuple)]));
        if (exact) assertIdentity(exact, requestedTuple);
        existing = target ?? exact;
      }

      const inventorySource = existing?.inventory_source ?? source;
      const identity = installFields(fields, existing);
      const tuple = identityTuple(inventorySource, identity);
      const installKey = installationKey(tuple);
      const scopedKey = JSON.stringify([softwareId, installKey]);
      const occupied = byKey.get(scopedKey);
      if (occupied) assertIdentity(occupied, tuple);

      // Manual mutations compare current siblings by effective identity across sources and stored keys.
      const duplicateCurrent = options.replace === false && (options.preserveCurrent || target) && stored.some(row =>
        row.is_current && row.install_id !== target?.install_id
          && identityTuple(null, row) === identityTuple(null, identity));
      if (duplicateCurrent && !target) continue;
      if (duplicateCurrent || (occupied && occupied.install_id !== existing?.install_id)) {
        throw new SoftwareInventoryInputError('Another installation already has these identity fields');
      }
      if (keys.has(scopedKey)) {
        if (keys.get(scopedKey) !== tuple) throw new Error('Software installation key collision within snapshot');
        throw new SoftwareInventoryInputError('Multiple entries address the same installation');
      }
      keys.set(scopedKey, tuple);

      if (manualReplacement) {
        // Candidates already resolved against the locked pre-image describe
        // the entire resulting current inventory, including omitted fields.
        const proposed = JSON.stringify([softwareId, identityTuple(null, identity)]);
        if (proposedIdentities.has(proposed)) {
          throw new SoftwareInventoryInputError('Another installation already has these identity fields');
        }
        proposedIdentities.add(proposed);
      }

      if (options.replace === false && options.preserveCurrent && existing?.is_current) continue;

      const patch = {
        ...identity,
        install_key: installKey,
        inventory_source: inventorySource,
        install_date: fields.install_date === undefined ? existing?.install_date ?? null : fields.install_date,
        size_bytes: fields.size_bytes === undefined ? existing?.size_bytes ?? null : fields.size_bytes,
        last_seen_at: syncTimestamp,
        ...(!existing?.is_current ? { is_current: true, uninstalled_at: null, last_installed_at: syncTimestamp } : {}),
      };
      const installId = existing?.install_id ?? randomUUID();
      if (!existing?.is_current) stats.installedIds.push(installId);
      if (!existing) {
        inserts.push({ ...patch, tenant, asset_id: assetId, software_id: softwareId, install_id: installId, first_seen_at: syncTimestamp });
        continue;
      }
      if (seen.has(rowKey(existing))) {
        throw new SoftwareInventoryInputError('Multiple entries address the same installation');
      }
      seen.add(rowKey(existing));
      const changed = Object.fromEntries(Object.entries(patch).filter(([column, value]) =>
        column === 'last_seen_at' || value !== existing[column as keyof StoredInstall]));
      const groupKey = JSON.stringify(changed);
      const group = updateGroups.get(groupKey);
      const key = [softwareId, existing.install_id];
      if (group) group.keys.push(key);
      else updateGroups.set(groupKey, { patch: changed, keys: [key] });
    }

    for (const group of chunked(inserts, WRITE_CHUNK)) await db.table('asset_software').insert(group);
    for (const group of updateGroups.values()) {
      for (const keys of chunked(group.keys, WRITE_CHUNK)) {
        await db.table('asset_software').where({ asset_id: assetId }).whereIn(['software_id', 'install_id'], keys).update({
          ...group.patch,
          installation_write_toggle: trx.raw('NOT installation_write_toggle'),
        });
      }
    }
    const removed = options.replace === false ? [] : rows.filter(row => row.is_current && !seen.has(rowKey(row)));
    for (const keys of chunked(removed.map(row => [row.software_id, row.install_id]), WRITE_CHUNK)) {
      await db.table('asset_software').where({ asset_id: assetId }).whereIn(['software_id', 'install_id'], keys)
        .update({ is_current: false, uninstalled_at: syncTimestamp, installation_write_toggle: trx.raw('NOT installation_write_toggle') });
    }
    await db.table('assets').where({ asset_id: assetId }).update({ software_inventory_observed_at: syncTimestamp });
    return {
      ...stats,
      applied: true,
      installed: stats.installedIds.length,
      uninstalled: removed.length,
      uninstalledIds: removed.map(row => row.install_id),
      total_current: options.replace === false
        ? rows.filter(row => row.is_current).length + stats.installedIds.length
        : candidates.size,
      conflictingObservations: conflicts.size,
    };
  };
  try {
    return await inTransaction(knex, write);
  } catch (error) {
    throw asSoftwareWriteError(error);
  }
}

export const syncAssetSoftwareToNormalizedTables = syncAssetSoftwareList;
