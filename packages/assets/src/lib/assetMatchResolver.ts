import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import {
  effectiveAssetTagSql,
  normalizeAssetTag,
} from '@alga-psa/shared/services/assetNumbering';

export { normalizeAssetTag, effectiveAssetTagSql };

export const DEFAULT_ASSET_MATCH_KEYS = [
  'serial',
  'mac',
  'asset_tag',
  'hostname_or_name',
] as const;

export type AssetMatchKey = (typeof DEFAULT_ASSET_MATCH_KEYS)[number];
export type AssetMatchOutcome = 'matched' | 'new' | 'conflict';

export interface AssetMatchTarget {
  entityType: 'asset';
  entityId: string;
  displayName?: string;
}

export interface AssetMatchCandidate {
  /** Owning client id; required for `hostname_or_name` matching. */
  clientId?: string | null;
  serialNumber?: string | null;
  /** Single MAC string, delimited MAC string, array of MAC strings, or interface objects. */
  macAddresses?: unknown;
  assetTag?: string | null;
  hostname?: string | null;
  name?: string | null;
}

export interface AssetMatchOptions {
  keys?: readonly AssetMatchKey[];
}

export type AssetMatchResult =
  | {
      outcome: 'matched';
      matchKey: AssetMatchKey;
      assetId: string;
      candidates: AssetMatchTarget[];
    }
  | {
      outcome: 'conflict';
      matchKey: AssetMatchKey;
      assetId: null;
      candidates: AssetMatchTarget[];
    }
  | {
      outcome: 'new';
      matchKey: null;
      assetId: null;
      candidates: [];
    };

export interface AssetMatchIndexAssetRow {
  asset_id: string;
  client_id: string;
  name?: string | null;
  serial_number?: string | null;
  asset_tag?: string | null;
  asset_tag_normalized?: string | null;
  asset_tag_managed?: boolean | null;
  attributes?: unknown;
}

export interface AssetMatchIndexServerRow {
  asset_id: string;
  network_interfaces?: unknown;
  system_info?: unknown;
}

export interface AssetMatchIndexWorkstationRow {
  asset_id: string;
  system_info?: unknown;
}

export interface AssetMatchIndexFactRow {
  asset_id: string;
  value_text?: string | null;
  value_json?: unknown;
}

export interface AssetMatchIndexStockUnitRow {
  asset_id: string;
  mac_address?: string | null;
}

export interface AssetMatchIndex {
  readonly assetsById: ReadonlyMap<string, AssetMatchTarget & { clientId: string }>;
  readonly bySerial: ReadonlyMap<string, ReadonlySet<string>>;
  readonly byMac: ReadonlyMap<string, ReadonlySet<string>>;
  readonly byAssetTag: ReadonlyMap<string, ReadonlySet<string>>;
  readonly byClientHostnameOrName: ReadonlyMap<string, ReadonlyMap<string, ReadonlySet<string>>>;
}

const MAC_FACT_KEYS = ['mac_address', 'mac_addresses', 'primary_mac'] as const;
const ATTRIBUTE_MAC_KEYS = [
  'mac_address',
  'primary_mac',
  'mac',
  'macAddress',
  'mac_addresses',
  'network_interfaces',
] as const;

/** Trim and lowercase an asset serial number; empty or non-string values return null. */
export function normalizeAssetSerial(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed.toLowerCase() : null;
}

/**
 * Strip all non-hex characters and lowercase; accept only exact 12-hex-char MAC values.
 */
export function normalizeMacAddress(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const hex = value.replace(/[^0-9a-fA-F]/g, '').toLowerCase();
  return hex.length === 12 ? hex : null;
}

/**
 * Extract and deduplicate normalized 12-hex-char MAC addresses from a single string,
 * comma/semicolon-separated string, array, or structured interface/attributes object.
 */
export function extractMacAddresses(input: unknown): string[] {
  const found = new Set<string>();
  collectMacAddresses(input, found);
  return [...found];
}

function collectMacAddresses(input: unknown, out: Set<string>): void {
  if (input === null || input === undefined) return;

  if (typeof input === 'string') {
    const trimmed = input.trim();
    if (!trimmed) return;
    // Try direct normalization first (handles single MACs with colons, dashes, dots, or spaces).
    const direct = normalizeMacAddress(trimmed);
    if (direct) {
      out.add(direct);
      return;
    }
    // Split on comma or semicolon for delimited lists.
    const parts = trimmed.split(/[,;]+/);
    for (const part of parts) {
      const normalized = normalizeMacAddress(part);
      if (normalized) {
        out.add(normalized);
        continue;
      }
      // Also support whitespace-separated MAC lists when a part contains multiple tokens.
      const subParts = part.trim().split(/\s+/);
      if (subParts.length > 1) {
        for (const sub of subParts) {
          const subNorm = normalizeMacAddress(sub);
          if (subNorm) out.add(subNorm);
        }
      }
    }
    return;
  }

  if (Array.isArray(input)) {
    for (const item of input) {
      collectMacAddresses(item, out);
    }
    return;
  }

  if (typeof input === 'object') {
    const obj = input as Record<string, unknown>;
    for (const key of ATTRIBUTE_MAC_KEYS) {
      if (Object.prototype.hasOwnProperty.call(obj, key)) {
        collectMacAddresses(obj[key], out);
      }
    }
  }
}

/**
 * Trim, strip trailing DNS dots, collapse internal whitespace to a single space,
 * and lowercase. Aligned with `idx_assets_tenant_normalized_name`.
 */
export function normalizeAssetHostnameOrName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const normalized = value
    .trim()
    .replace(/\.+$/, '')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
  return normalized.length > 0 ? normalized : null;
}

function normalizeAssetTagForMatch(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const normalized = normalizeAssetTag(value.trim());
  return normalized.length > 0 ? normalized : null;
}

function parseJsonObject(value: unknown): Record<string, unknown> | null {
  if (!value) return null;
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  }
  if (typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return null;
}

function parseJsonValue(value: unknown): unknown {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
      try {
        return JSON.parse(trimmed);
      } catch {
        return value;
      }
    }
  }
  return value;
}

function effectiveAssetTagFromRow(row: AssetMatchIndexAssetRow): string | null {
  if (row.asset_tag_managed === true) {
    return typeof row.asset_tag_normalized === 'string' && row.asset_tag_normalized.length > 0
      ? row.asset_tag_normalized
      : null;
  }
  if (typeof row.asset_tag !== 'string') return null;
  const normalized = normalizeAssetTag(row.asset_tag);
  return normalized.length > 0 ? normalized : null;
}

function addToSetMap(map: Map<string, Set<string>>, key: string | null, assetId: string): void {
  if (!key) return;
  let set = map.get(key);
  if (!set) {
    set = new Set<string>();
    map.set(key, set);
  }
  set.add(assetId);
}

function addToClientSetMap(
  map: Map<string, Map<string, Set<string>>>,
  clientId: string | null | undefined,
  key: string | null,
  assetId: string
): void {
  if (!clientId || !key) return;
  let clientMap = map.get(clientId);
  if (!clientMap) {
    clientMap = new Map<string, Set<string>>();
    map.set(clientId, clientMap);
  }
  addToSetMap(clientMap, key, assetId);
}

function sortTargets(targets: Iterable<AssetMatchTarget>): AssetMatchTarget[] {
  return [...targets].sort((a, b) => (a.entityId < b.entityId ? -1 : a.entityId > b.entityId ? 1 : 0));
}

function toAssetMatchResult(
  matchKey: AssetMatchKey,
  matchedTargets: ReadonlyMap<string, AssetMatchTarget>
): AssetMatchResult | null {
  if (matchedTargets.size === 0) return null;
  const candidates = sortTargets(matchedTargets.values());
  if (candidates.length === 1) {
    return {
      outcome: 'matched',
      matchKey,
      assetId: candidates[0].entityId,
      candidates,
    };
  }
  return {
    outcome: 'conflict',
    matchKey,
    assetId: null,
    candidates,
  };
}

function candidateHostnameKeys(candidate: AssetMatchCandidate): string[] {
  const keys = new Set<string>();
  const host = normalizeAssetHostnameOrName(candidate.hostname);
  if (host) keys.add(host);
  const name = normalizeAssetHostnameOrName(candidate.name);
  if (name) keys.add(name);
  return [...keys];
}

/**
 * Build an in-memory asset match index from pre-loaded tenant rows.
 * Pure and deterministic so both bulk DB loading and unit tests share one builder.
 */
export function buildAssetMatchIndexFromRows(rows: {
  assets: readonly AssetMatchIndexAssetRow[];
  serverAssets?: readonly AssetMatchIndexServerRow[];
  workstationAssets?: readonly AssetMatchIndexWorkstationRow[];
  assetFacts?: readonly AssetMatchIndexFactRow[];
  stockUnits?: readonly AssetMatchIndexStockUnitRow[];
}): AssetMatchIndex {
  const assetsById = new Map<string, AssetMatchTarget & { clientId: string }>();
  const bySerial = new Map<string, Set<string>>();
  const byMac = new Map<string, Set<string>>();
  const byAssetTag = new Map<string, Set<string>>();
  const byClientHostnameOrName = new Map<string, Map<string, Set<string>>>();

  for (const row of rows.assets) {
    const target: AssetMatchTarget & { clientId: string } = {
      entityType: 'asset',
      entityId: row.asset_id,
      clientId: row.client_id,
      ...(row.name ? { displayName: row.name } : {}),
    };
    assetsById.set(row.asset_id, target);

    addToSetMap(bySerial, normalizeAssetSerial(row.serial_number), row.asset_id);
    addToSetMap(byAssetTag, effectiveAssetTagFromRow(row), row.asset_id);
    addToClientSetMap(byClientHostnameOrName, row.client_id, normalizeAssetHostnameOrName(row.name), row.asset_id);

    const attrs = parseJsonObject(row.attributes);
    if (attrs) {
      for (const mac of extractMacAddresses(attrs)) {
        addToSetMap(byMac, mac, row.asset_id);
      }
      addToClientSetMap(
        byClientHostnameOrName,
        row.client_id,
        normalizeAssetHostnameOrName(attrs.hostname),
        row.asset_id
      );
    }
  }

  for (const row of rows.serverAssets ?? []) {
    const asset = assetsById.get(row.asset_id);
    if (!asset) continue;
    for (const mac of extractMacAddresses(parseJsonValue(row.network_interfaces))) {
      addToSetMap(byMac, mac, row.asset_id);
    }
    const sysInfo = parseJsonObject(row.system_info);
    if (sysInfo) {
      for (const mac of extractMacAddresses(sysInfo)) {
        addToSetMap(byMac, mac, row.asset_id);
      }
      addToClientSetMap(
        byClientHostnameOrName,
        asset.clientId,
        normalizeAssetHostnameOrName(sysInfo.hostname),
        row.asset_id
      );
    }
  }

  for (const row of rows.workstationAssets ?? []) {
    const asset = assetsById.get(row.asset_id);
    if (!asset) continue;
    const sysInfo = parseJsonObject(row.system_info);
    if (sysInfo) {
      for (const mac of extractMacAddresses(sysInfo)) {
        addToSetMap(byMac, mac, row.asset_id);
      }
      addToClientSetMap(
        byClientHostnameOrName,
        asset.clientId,
        normalizeAssetHostnameOrName(sysInfo.hostname),
        row.asset_id
      );
    }
  }

  for (const row of rows.assetFacts ?? []) {
    if (!assetsById.has(row.asset_id)) continue;
    for (const mac of extractMacAddresses(row.value_text)) {
      addToSetMap(byMac, mac, row.asset_id);
    }
    for (const mac of extractMacAddresses(parseJsonValue(row.value_json))) {
      addToSetMap(byMac, mac, row.asset_id);
    }
  }

  for (const row of rows.stockUnits ?? []) {
    if (!assetsById.has(row.asset_id)) continue;
    for (const mac of extractMacAddresses(row.mac_address)) {
      addToSetMap(byMac, mac, row.asset_id);
    }
  }

  return {
    assetsById,
    bySerial,
    byMac,
    byAssetTag,
    byClientHostnameOrName,
  };
}

/**
 * Bulk-preload all tenant asset match keys into memory for O(1) reconciliation
 * across a migration job.
 */
export async function loadAssetMatchIndex(
  knexOrTrx: Knex | Knex.Transaction,
  tenant: string
): Promise<AssetMatchIndex> {
  const db = tenantDb(knexOrTrx, tenant);

  const stockUnitQuery = db.table('assets as a');
  db.tenantJoin(stockUnitQuery, 'stock_units as su', 'su.unit_id', 'a.stock_unit_id');

  const [assets, serverAssets, workstationAssets, assetFacts, stockUnits] = await Promise.all([
    db
      .table<AssetMatchIndexAssetRow>('assets')
      .select(
        'asset_id',
        'client_id',
        'name',
        'serial_number',
        'asset_tag',
        'asset_tag_normalized',
        'asset_tag_managed',
        'attributes'
      ),
    db
      .table<AssetMatchIndexServerRow>('server_assets')
      .select('asset_id', 'network_interfaces', 'system_info'),
    db
      .table<AssetMatchIndexWorkstationRow>('workstation_assets')
      .select('asset_id', 'system_info'),
    db
      .table<AssetMatchIndexFactRow>('asset_facts')
      .whereIn('fact_key', [...MAC_FACT_KEYS])
      .andWhere('is_available', true)
      .select('asset_id', 'value_text', 'value_json'),
    stockUnitQuery
      .whereNotNull('su.mac_address')
      .select('a.asset_id', 'su.mac_address') as Promise<AssetMatchIndexStockUnitRow[]>,
  ]);

  return buildAssetMatchIndexFromRows({
    assets,
    serverAssets,
    workstationAssets,
    assetFacts,
    stockUnits,
  });
}

/**
 * Evaluate ordered asset match keys against a preloaded in-memory index.
 * Stops on the first key that matches >= 1 distinct existing asset_id.
 */
export function matchAssetFromIndex(
  index: AssetMatchIndex,
  candidate: AssetMatchCandidate,
  options: AssetMatchOptions = {}
): AssetMatchResult {
  const keys = options.keys ?? DEFAULT_ASSET_MATCH_KEYS;

  for (const key of keys) {
    const matchedIds = new Set<string>();

    if (key === 'serial') {
      const serial = normalizeAssetSerial(candidate.serialNumber);
      if (!serial) continue;
      for (const id of index.bySerial.get(serial) ?? []) {
        matchedIds.add(id);
      }
    } else if (key === 'mac') {
      const macs = extractMacAddresses(candidate.macAddresses);
      if (macs.length === 0) continue;
      for (const mac of macs) {
        for (const id of index.byMac.get(mac) ?? []) {
          matchedIds.add(id);
        }
      }
    } else if (key === 'asset_tag') {
      const tag = normalizeAssetTagForMatch(candidate.assetTag);
      if (!tag) continue;
      for (const id of index.byAssetTag.get(tag) ?? []) {
        matchedIds.add(id);
      }
    } else if (key === 'hostname_or_name') {
      const clientId = typeof candidate.clientId === 'string' && candidate.clientId.trim().length > 0
        ? candidate.clientId.trim()
        : null;
      if (!clientId) continue;
      const hostKeys = candidateHostnameKeys(candidate);
      if (hostKeys.length === 0) continue;
      const clientMap = index.byClientHostnameOrName.get(clientId);
      if (!clientMap) continue;
      for (const hostKey of hostKeys) {
        for (const id of clientMap.get(hostKey) ?? []) {
          matchedIds.add(id);
        }
      }
    }

    if (matchedIds.size > 0) {
      const targets = new Map<string, AssetMatchTarget>();
      for (const assetId of matchedIds) {
        const entry = index.assetsById.get(assetId);
        targets.set(assetId, {
          entityType: 'asset',
          entityId: assetId,
          ...(entry?.displayName ? { displayName: entry.displayName } : {}),
        });
      }
      const result = toAssetMatchResult(key, targets);
      if (result) return result;
    }
  }

  return {
    outcome: 'new',
    matchKey: null,
    assetId: null,
    candidates: [],
  };
}

/**
 * Direct tenant-scoped DB lookup for single-asset callers (e.g. receiving,
 * delivery, and project staging). Evaluates keys strictly in order and stops
 * on the first key that matches >= 1 distinct existing asset.
 */
export async function resolveAssetMatch(
  knexOrTrx: Knex | Knex.Transaction,
  tenant: string,
  candidate: AssetMatchCandidate,
  options: AssetMatchOptions = {}
): Promise<AssetMatchResult> {
  const db = tenantDb(knexOrTrx, tenant);
  const keys = options.keys ?? DEFAULT_ASSET_MATCH_KEYS;

  for (const key of keys) {
    let targets: Map<string, AssetMatchTarget> | null = null;

    if (key === 'serial') {
      const serial = normalizeAssetSerial(candidate.serialNumber);
      if (!serial) continue;
      const rows = await db
        .table<{ asset_id: string; name: string | null }>('assets')
        .whereNotNull('serial_number')
        .whereRaw(`LOWER(BTRIM(serial_number, E' \\t\\r\\n')) = ?`, [serial])
        .select('asset_id', 'name');
      targets = mapRowsToTargets(rows);
    } else if (key === 'mac') {
      const macs = extractMacAddresses(candidate.macAddresses);
      if (macs.length === 0) continue;
      targets = await findAssetsByMac(db, new Set(macs));
    } else if (key === 'asset_tag') {
      const tag = normalizeAssetTagForMatch(candidate.assetTag);
      if (!tag) continue;
      const rows = await db
        .table<{ asset_id: string; name: string | null }>('assets')
        .whereRaw(`${effectiveAssetTagSql()} = ?`, [tag])
        .select('asset_id', 'name');
      targets = mapRowsToTargets(rows);
    } else if (key === 'hostname_or_name') {
      const clientId = typeof candidate.clientId === 'string' && candidate.clientId.trim().length > 0
        ? candidate.clientId.trim()
        : null;
      if (!clientId) continue;
      const hostKeys = candidateHostnameKeys(candidate);
      if (hostKeys.length === 0) continue;
      targets = await findAssetsByHostnameOrName(db, clientId, new Set(hostKeys));
    }

    if (targets && targets.size > 0) {
      const result = toAssetMatchResult(key, targets);
      if (result) return result;
    }
  }

  return {
    outcome: 'new',
    matchKey: null,
    assetId: null,
    candidates: [],
  };
}

function mapRowsToTargets(rows: readonly { asset_id: string; name?: string | null }[]): Map<string, AssetMatchTarget> {
  const targets = new Map<string, AssetMatchTarget>();
  for (const row of rows) {
    targets.set(row.asset_id, {
      entityType: 'asset',
      entityId: row.asset_id,
      ...(row.name ? { displayName: row.name } : {}),
    });
  }
  return targets;
}

async function findAssetsByMac(
  db: ReturnType<typeof tenantDb>,
  wantedMacs: ReadonlySet<string>
): Promise<Map<string, AssetMatchTarget>> {
  const targets = new Map<string, AssetMatchTarget>();
  const addMatch = (assetId: string, name?: string | null) => {
    if (!targets.has(assetId)) {
      targets.set(assetId, {
        entityType: 'asset',
        entityId: assetId,
        ...(name ? { displayName: name } : {}),
      });
    }
  };
  const hasAnyWanted = (macs: readonly string[]) => macs.some((mac) => wantedMacs.has(mac));

  // 1. assets.attributes
  const attrRows = await db
    .table<{ asset_id: string; name: string | null; attributes: unknown }>('assets')
    .whereNotNull('attributes')
    .whereRaw(
      `jsonb_exists_any(attributes, ARRAY['mac_address', 'primary_mac', 'mac', 'macAddress', 'mac_addresses', 'network_interfaces'])`
    )
    .select('asset_id', 'name', 'attributes');
  for (const row of attrRows) {
    if (hasAnyWanted(extractMacAddresses(parseJsonObject(row.attributes)))) {
      addMatch(row.asset_id, row.name);
    }
  }

  // 2. server_assets.network_interfaces & server_assets.system_info
  const serverQuery = db.table('server_assets as sa');
  db.tenantJoin(serverQuery, 'assets as a', 'a.asset_id', 'sa.asset_id');
  const serverRows = (await serverQuery
    .where((qb) => qb.whereNotNull('sa.network_interfaces').orWhereNotNull('sa.system_info'))
    .select('a.asset_id', 'a.name', 'sa.network_interfaces', 'sa.system_info')) as Array<{
    asset_id: string;
    name: string | null;
    network_interfaces: unknown;
    system_info: unknown;
  }>;
  for (const row of serverRows) {
    if (
      hasAnyWanted(extractMacAddresses(parseJsonValue(row.network_interfaces))) ||
      hasAnyWanted(extractMacAddresses(parseJsonObject(row.system_info)))
    ) {
      addMatch(row.asset_id, row.name);
    }
  }

  // 3. workstation_assets.system_info
  const workstationQuery = db.table('workstation_assets as wa');
  db.tenantJoin(workstationQuery, 'assets as a', 'a.asset_id', 'wa.asset_id');
  const workstationRows = (await workstationQuery
    .whereNotNull('wa.system_info')
    .select('a.asset_id', 'a.name', 'wa.system_info')) as Array<{
    asset_id: string;
    name: string | null;
    system_info: unknown;
  }>;
  for (const row of workstationRows) {
    if (hasAnyWanted(extractMacAddresses(parseJsonObject(row.system_info)))) {
      addMatch(row.asset_id, row.name);
    }
  }

  // 4. asset_facts (available MAC facts)
  const factQuery = db.table('asset_facts as af');
  db.tenantJoin(factQuery, 'assets as a', 'a.asset_id', 'af.asset_id');
  const factRows = (await factQuery
    .whereIn('af.fact_key', [...MAC_FACT_KEYS])
    .andWhere('af.is_available', true)
    .select('a.asset_id', 'a.name', 'af.value_text', 'af.value_json')) as Array<{
    asset_id: string;
    name: string | null;
    value_text: string | null;
    value_json: unknown;
  }>;
  for (const row of factRows) {
    if (
      hasAnyWanted(extractMacAddresses(row.value_text)) ||
      hasAnyWanted(extractMacAddresses(parseJsonValue(row.value_json)))
    ) {
      addMatch(row.asset_id, row.name);
    }
  }

  // 5. stock_units.mac_address via assets.stock_unit_id
  const stockQuery = db.table('assets as a');
  db.tenantJoin(stockQuery, 'stock_units as su', 'su.unit_id', 'a.stock_unit_id');
  const stockRows = (await stockQuery
    .whereNotNull('su.mac_address')
    .whereRaw(`LOWER(regexp_replace(su.mac_address, '[^0-9a-fA-F]', '', 'g')) = ANY(?)`, [[...wantedMacs]])
    .select('a.asset_id', 'a.name', 'su.mac_address')) as Array<{
    asset_id: string;
    name: string | null;
    mac_address: string | null;
  }>;
  for (const row of stockRows) {
    if (hasAnyWanted(extractMacAddresses(row.mac_address))) {
      addMatch(row.asset_id, row.name);
    }
  }

  return targets;
}

async function findAssetsByHostnameOrName(
  db: ReturnType<typeof tenantDb>,
  clientId: string,
  wantedKeys: ReadonlySet<string>
): Promise<Map<string, AssetMatchTarget>> {
  const targets = new Map<string, AssetMatchTarget>();
  const addIfMatches = (assetId: string, displayName: string | null | undefined, value: unknown) => {
    const normalized = normalizeAssetHostnameOrName(value);
    if (normalized && wantedKeys.has(normalized) && !targets.has(assetId)) {
      targets.set(assetId, {
        entityType: 'asset',
        entityId: assetId,
        ...(displayName ? { displayName } : {}),
      });
    }
  };

  const serverQuery = db.table('assets as a');
  db.tenantJoin(serverQuery, 'server_assets as sa', 'sa.asset_id', 'a.asset_id');

  const workstationQuery = db.table('assets as a');
  db.tenantJoin(workstationQuery, 'workstation_assets as wa', 'wa.asset_id', 'a.asset_id');

  const [assetRows, serverRows, workstationRows] = await Promise.all([
    db
      .table<{ asset_id: string; client_id: string | null; name: string | null; attributes: unknown }>('assets')
      .where('client_id', clientId)
      .select('asset_id', 'name', 'attributes'),
    serverQuery
      .where('a.client_id', clientId)
      .whereNotNull('sa.system_info')
      .select('a.asset_id', 'a.name', 'sa.system_info') as Promise<
      Array<{ asset_id: string; name: string | null; system_info: unknown }>
    >,
    workstationQuery
      .where('a.client_id', clientId)
      .whereNotNull('wa.system_info')
      .select('a.asset_id', 'a.name', 'wa.system_info') as Promise<
      Array<{ asset_id: string; name: string | null; system_info: unknown }>
    >,
  ]);

  for (const row of assetRows) {
    addIfMatches(row.asset_id, row.name, row.name);
    const attrs = parseJsonObject(row.attributes);
    if (attrs) {
      addIfMatches(row.asset_id, row.name, attrs.hostname);
    }
  }

  for (const row of serverRows) {
    const sysInfo = parseJsonObject(row.system_info);
    if (sysInfo) {
      addIfMatches(row.asset_id, row.name, sysInfo.hostname);
    }
  }

  for (const row of workstationRows) {
    const sysInfo = parseJsonObject(row.system_info);
    if (sysInfo) {
      addIfMatches(row.asset_id, row.name, sysInfo.hostname);
    }
  }

  return targets;
}
