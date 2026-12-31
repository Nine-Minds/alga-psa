/**
 * Hudu asset-layout → Alga asset-type map (EE-only, Phase 2 FR11/FR12).
 *
 * The map lives in `hudu_integrations.settings.asset_layout_type_map` as
 * `{ "<layout_id>": "<alga asset_type>" }` — no new table. This module owns
 * the jsonb contract (parse/normalize), the knex-level get/set (merging into
 * settings like the companies cache does, never clobbering sibling keys), the
 * layout-name heuristic, and the resolver the import group consumes.
 *
 * The jsonb contract, heuristic, and resolver are pure and live in
 * `./assetLayoutMapShared` (client-safe); they are re-exported here so server
 * importers keep a single import surface. Only the knex-level get/set — which
 * need `./huduIntegrationRepository` (and therefore @alga-psa/db) — live here.
 */

import type { Knex } from 'knex';
import { getHuduIntegration, upsertHuduIntegration } from './huduIntegrationRepository';
import {
  contactDesignatedLayoutIds,
  HUDU_ASSET_LAYOUT_TYPE_MAP_KEY,
  normalizeAssetLayoutTypeMap,
  parseAssetLayoutTypeMap,
  type HuduAssetLayoutTypeMap,
} from './assetLayoutMapShared';
import { huduContactOwnedLayoutIds, parseHuduContactSync } from './contactFieldMap';

export * from './assetLayoutMapShared';

export async function getHuduAssetLayoutTypeMap(
  knex: Knex,
  tenant: string
): Promise<HuduAssetLayoutTypeMap> {
  const row = await getHuduIntegration(knex, tenant);
  return parseAssetLayoutTypeMap(row?.settings);
}

/** The layout map plus the layouts the contact sync owns, from ONE settings read. */
export interface HuduLayoutImportScope {
  map: HuduAssetLayoutTypeMap;
  /** Designated `contacts` layouts PLUS an enabled contact sync's explicit picks. */
  contactLayoutIds: number[];
}

/**
 * What the asset import needs to know about layouts: the type map, and which
 * layouts hold people rather than devices.
 *
 * The contact scope is read from `contact_sync` as well as the designation,
 * because an explicitly picked layout the admin never designated was read as
 * People by the contact sync AND imported as devices here — one person, two
 * records, no trace.
 */
export async function getHuduLayoutImportScope(
  knex: Knex,
  tenant: string
): Promise<HuduLayoutImportScope> {
  const row = await getHuduIntegration(knex, tenant);
  const map = parseAssetLayoutTypeMap(row?.settings);
  return {
    map,
    contactLayoutIds: huduContactOwnedLayoutIds(
      parseHuduContactSync(row?.settings),
      contactDesignatedLayoutIds(map)
    ),
  };
}

/** Whether a layout holds Hudu People the contact sync owns (see getHuduLayoutImportScope). */
export function isContactOwnedLayout(
  scope: Pick<HuduLayoutImportScope, 'contactLayoutIds'>,
  layoutId: string | number | null | undefined
): boolean {
  if (layoutId === null || layoutId === undefined) return false;
  return scope.contactLayoutIds.includes(Number(layoutId));
}

/** Persist the map under settings.asset_layout_type_map, preserving sibling settings keys. */
export async function setHuduAssetLayoutTypeMap(
  knex: Knex,
  tenant: string,
  map: HuduAssetLayoutTypeMap
): Promise<HuduAssetLayoutTypeMap> {
  const normalized = normalizeAssetLayoutTypeMap(map);
  const row = await getHuduIntegration(knex, tenant);
  await upsertHuduIntegration(knex, tenant, {
    settings: { ...(row?.settings ?? {}), [HUDU_ASSET_LAYOUT_TYPE_MAP_KEY]: normalized },
  });
  return normalized;
}
