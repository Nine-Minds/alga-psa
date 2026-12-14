import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { isFeatureFlagEnabled } from '@alga-psa/core/features';
import { availableQuantity } from '@alga-psa/shared/lib/inventory/stockMovements';
import { toPortalFormView, type ServiceRequestPortalFormView } from './portalDetail';
import type { ServiceRequestPortalDefinitionDetail } from './portalDetail';
import {
  formatEquipmentRef,
  parseEquipmentRef,
  type EquipmentItemKind,
} from '@alga-psa/ui/form-fields';

/**
 * Server side of the service-request Equipment field (plan 2026-11-09-asset-checkout-parity,
 * S41 / F065). One module answers three questions so the portal, the submit path and the
 * "Check out to requester" destination cannot disagree:
 *
 * - what may this client's contacts request (`listRequestableEquipment`),
 * - is one submitted reference still requestable by this client right now (`resolveEquipmentRequest`),
 * - is the feature on for this tenant (`isEquipmentFieldEnabled`).
 *
 * Everything is tenant- and client-scoped in the query itself, never filtered afterwards, so a
 * contact can never be offered, or name, another client's item.
 */

export const EQUIPMENT_FIELD_TYPE = 'equipment';
export const ASSET_CHECKOUT_FLAG = 'asset-checkout';

/** Product roles a contact can hold. A `component` is installed in an asset, never held by a person. */
const REQUESTABLE_PRODUCT_ROLES = ['accessory', 'consumable'] as const;

export interface RequestableEquipmentItem {
  /** The stored answer: `asset:<id>` or `product:<id>`. */
  ref: string;
  kind: EquipmentItemKind;
  id: string;
  name: string;
  /** Asset tag for an asset, SKU for a product. Shown beside the name. */
  code: string | null;
  available: boolean;
  /** Free units for a product (on hand less reserved and held, across the client's pools); null for an asset. */
  availableQuantity: number | null;
}

export type EquipmentRequestRefusal =
  | 'invalid_reference'
  | 'not_found'
  | 'wrong_client'
  | 'not_requestable'
  | 'unavailable';

export type ResolvedEquipmentRequest =
  | {
      ok: true;
      kind: EquipmentItemKind;
      id: string;
      name: string;
      /** Products only: the client's stock pool the units come from. */
      stockLocationId: string | null;
    }
  | { ok: false; reason: EquipmentRequestRefusal; detail: string };

/** The Equipment fields of a form schema. */
export function getEquipmentFields<T extends { type?: unknown; key?: unknown }>(
  fields: readonly T[],
): T[] {
  return fields.filter((field) => field?.type === EQUIPMENT_FIELD_TYPE);
}

export function hasEquipmentField(formSchema: unknown): boolean {
  const fields = (formSchema as { fields?: unknown } | null | undefined)?.fields;
  return Array.isArray(fields) && getEquipmentFields(fields).length > 0;
}

/** The same schema without its Equipment fields: what a tenant with `asset-checkout` off sees. */
export function omitEquipmentFields<S extends Record<string, unknown>>(formSchema: S): S {
  const fields = (formSchema as { fields?: unknown }).fields;
  if (!Array.isArray(fields) || getEquipmentFields(fields).length === 0) {
    return formSchema;
  }
  return { ...formSchema, fields: fields.filter((field) => field?.type !== EQUIPMENT_FIELD_TYPE) };
}

/** Whether `asset-checkout` is on for the tenant. An unavailable flag service reads as off. */
export async function isEquipmentFieldEnabled(tenant: string): Promise<boolean> {
  try {
    return await isFeatureFlagEnabled(ASSET_CHECKOUT_FLAG, { tenantId: tenant });
  } catch {
    return false;
  }
}

interface AssetRow {
  asset_id: string;
  client_id: string;
  name: string | null;
  asset_tag: string | null;
  requestable: boolean | null;
  holder_kind: string | null;
  holder_id: string | null;
}

/**
 * Assets that are held, or that already have an open or requested checkout, are not available.
 * A requested checkout holds nothing yet, but it is spoken for.
 */
async function loadBusyAssetIds(
  knex: Knex,
  tenant: string,
  assetIds: readonly string[],
): Promise<Set<string>> {
  if (assetIds.length === 0) return new Set();
  const rows = await tenantDb(knex, tenant)
    .table('checkouts')
    .where({ item_kind: 'asset' })
    .whereIn('item_id', [...assetIds])
    .whereIn('state', ['open', 'requested'])
    .whereNull('checked_in_at')
    .select<Array<{ item_id: string }>>('item_id');
  return new Set(rows.map((row) => row.item_id));
}

function isHeld(asset: Pick<AssetRow, 'holder_kind' | 'holder_id'>): boolean {
  return asset.holder_kind != null || asset.holder_id != null;
}

interface ProductPool {
  service_id: string;
  service_name: string | null;
  sku: string | null;
  location_id: string;
  free: number;
}

/**
 * Requestable, stock-tracked, non-serialized accessories and consumables with a level in one of
 * the client's active, client-owned stock pools (`stock_locations.client_id`, the same pools the
 * client's Assets tab shows). `free` is on hand less reserved and held, per pool.
 */
async function loadProductPools(
  knex: Knex,
  tenant: string,
  clientId: string,
  serviceId?: string,
): Promise<ProductPool[]> {
  const db = tenantDb(knex, tenant);
  const query = db
    .table('stock_levels as sl')
    .where({
      'pis.track_stock': true,
      'pis.is_serialized': false,
      'pis.requestable': true,
      'loc.client_id': clientId,
      'loc.is_active': true,
    })
    .whereIn('pis.asset_role', [...REQUESTABLE_PRODUCT_ROLES]);
  db.tenantJoin(query, 'product_inventory_settings as pis', 'sl.service_id', 'pis.service_id');
  db.tenantJoin(query, 'service_catalog as sc', 'sl.service_id', 'sc.service_id');
  db.tenantJoin(query, 'stock_locations as loc', 'sl.location_id', 'loc.location_id');
  if (serviceId) {
    query.where('sl.service_id', serviceId);
  }
  const rows = (await query.select(
    'sl.service_id',
    'sl.location_id',
    'sl.quantity_on_hand',
    'sl.reserved_quantity',
    'sl.held_quantity',
    'sc.service_name',
    'sc.sku',
  )) as Array<{
    service_id: string;
    location_id: string;
    quantity_on_hand: number | string | null;
    reserved_quantity: number | string | null;
    held_quantity: number | string | null;
    service_name: string | null;
    sku: string | null;
  }>;
  // A requested checkout holds no stock yet, but its units are spoken for: count them against
  // the pool so the last free unit cannot be promised twice.
  const requestedByPool = new Map<string, number>();
  if (rows.length > 0) {
    const requestedQuery = db
      .table('checkouts')
      .where({ item_kind: 'product', state: 'requested' })
      .whereNull('checked_in_at')
      .whereIn('origin_stock_location_id', [...new Set(rows.map((row) => row.location_id))])
      .whereIn('item_id', [...new Set(rows.map((row) => row.service_id))]);
    const requestedRows = (await requestedQuery
      .groupBy('item_id', 'origin_stock_location_id')
      .select('item_id', 'origin_stock_location_id', knex.raw('SUM(quantity)::int as requested'))) as Array<{
      item_id: string;
      origin_stock_location_id: string;
      requested: number | string;
    }>;
    for (const requested of requestedRows) {
      requestedByPool.set(
        `${requested.item_id}:${requested.origin_stock_location_id}`,
        Number(requested.requested ?? 0),
      );
    }
  }
  return rows.map((row) => ({
    service_id: row.service_id,
    service_name: row.service_name,
    sku: row.sku,
    location_id: row.location_id,
    free: Math.max(
      0,
      availableQuantity({
        quantity_on_hand: Number(row.quantity_on_hand ?? 0),
        reserved_quantity: Number(row.reserved_quantity ?? 0),
        held_quantity: Number(row.held_quantity ?? 0),
      }) - (requestedByPool.get(`${row.service_id}:${row.location_id}`) ?? 0),
    ),
  }));
}

/**
 * The client's requestable assets and products, with availability. Items that cannot be
 * requested at all (not flagged, wrong client, no pool) are never returned; items that are
 * flagged but busy are returned with `available: false` so the requester can see why.
 */
export async function listRequestableEquipment(
  knex: Knex,
  tenant: string,
  clientId: string,
): Promise<RequestableEquipmentItem[]> {
  if (!clientId) return [];
  const db = tenantDb(knex, tenant);

  const assetRows = (await db
    .table('assets')
    .where({ client_id: clientId, requestable: true })
    .orderBy('name', 'asc')
    .select(
      'asset_id',
      'client_id',
      'name',
      'asset_tag',
      'requestable',
      'holder_kind',
      'holder_id',
    )) as AssetRow[];
  const busy = await loadBusyAssetIds(
    knex,
    tenant,
    assetRows.map((row) => row.asset_id),
  );
  const items: RequestableEquipmentItem[] = assetRows.map((row) => ({
    ref: formatEquipmentRef({ kind: 'asset', id: row.asset_id }),
    kind: 'asset',
    id: row.asset_id,
    name: row.name?.trim() || row.asset_tag?.trim() || row.asset_id,
    code: row.asset_tag?.trim() || null,
    available: !isHeld(row) && !busy.has(row.asset_id),
    availableQuantity: null,
  }));

  const pools = await loadProductPools(knex, tenant, clientId);
  const byProduct = new Map<string, RequestableEquipmentItem>();
  for (const pool of pools) {
    const existing = byProduct.get(pool.service_id);
    if (existing) {
      existing.availableQuantity = (existing.availableQuantity ?? 0) + pool.free;
      existing.available = (existing.availableQuantity ?? 0) > 0;
      continue;
    }
    byProduct.set(pool.service_id, {
      ref: formatEquipmentRef({ kind: 'product', id: pool.service_id }),
      kind: 'product',
      id: pool.service_id,
      name: pool.service_name?.trim() || pool.sku?.trim() || pool.service_id,
      code: pool.sku?.trim() || null,
      available: pool.free > 0,
      availableQuantity: pool.free,
    });
  }
  items.push(
    ...[...byProduct.values()].sort((left, right) => left.name.localeCompare(right.name)),
  );
  return items;
}

const refuse = (reason: EquipmentRequestRefusal, detail: string): ResolvedEquipmentRequest => ({
  ok: false,
  reason,
  detail,
});

/**
 * Re-validates one submitted reference against the database at the moment it is used. The
 * browser's list is a convenience; this is the authority. Used at submit time and again when
 * the mapping runs, because either can be minutes or days after the form was rendered.
 */
export async function resolveEquipmentRequest(
  knex: Knex,
  tenant: string,
  clientId: string,
  rawRef: unknown,
): Promise<ResolvedEquipmentRequest> {
  const ref = parseEquipmentRef(rawRef);
  if (!ref) {
    return refuse('invalid_reference', 'The answer does not identify an asset or product');
  }
  if (!clientId) {
    return refuse('wrong_client', 'The request has no associated client');
  }
  const db = tenantDb(knex, tenant);

  if (ref.kind === 'asset') {
    const asset = (await db
      .table('assets')
      .where({ asset_id: ref.id })
      .first(
        'asset_id',
        'client_id',
        'name',
        'asset_tag',
        'requestable',
        'holder_kind',
        'holder_id',
      )) as AssetRow | undefined;
    if (!asset) {
      return refuse('not_found', 'The requested asset was not found');
    }
    if (asset.client_id !== clientId) {
      return refuse('wrong_client', 'The requested asset does not belong to the requester\'s client');
    }
    const name = asset.name?.trim() || asset.asset_tag?.trim() || asset.asset_id;
    if (asset.requestable !== true) {
      return refuse('not_requestable', `"${name}" is no longer requestable`);
    }
    const busy = await loadBusyAssetIds(knex, tenant, [asset.asset_id]);
    if (isHeld(asset) || busy.has(asset.asset_id)) {
      return refuse('unavailable', `"${name}" is no longer available`);
    }
    return { ok: true, kind: 'asset', id: asset.asset_id, name, stockLocationId: null };
  }

  // One lookup through the product's inventory settings: the portal needs the product's name
  // (name or SKU, never prices) and whether it is requestable. A product with no inventory
  // settings is not stock-tracked, so it can never be requested.
  const productQuery = db.table('product_inventory_settings as pis').where('pis.service_id', ref.id);
  db.tenantJoin(productQuery, 'service_catalog as sc', 'pis.service_id', 'sc.service_id');
  const service = (await productQuery.first(
    'pis.service_id',
    'pis.requestable',
    'sc.service_name',
    'sc.sku',
  )) as
    | { service_id: string; requestable: boolean | null; service_name: string | null; sku: string | null }
    | undefined;
  if (!service) {
    return refuse('not_found', 'The requested product was not found');
  }
  const name = service.service_name?.trim() || service.sku?.trim() || service.service_id;

  const pools = await loadProductPools(knex, tenant, clientId, service.service_id);
  if (pools.length === 0) {
    // Either the product is not requestable / not tracked, or the client has no pool for it.
    // Distinguish a product that exists in another client's pool only, without naming that client.
    return service.requestable === true
      ? refuse('wrong_client', `"${name}" is not stocked for the requester's client`)
      : refuse('not_requestable', `"${name}" is no longer requestable`);
  }
  const best = [...pools].sort((left, right) => right.free - left.free)[0];
  if (best.free < 1) {
    return refuse('unavailable', `"${name}" is no longer available`);
  }
  return { ok: true, kind: 'product', id: service.service_id, name, stockLocationId: best.location_id };
}

/**
 * The definition detail as this tenant may see it: with `asset-checkout` off, a published
 * Equipment field is dropped (hidden in the form, not required, not validated). This is the
 * one place the flag-off behaviour of an already-published field is decided.
 */
export async function applyEquipmentFlagToDetail<D extends ServiceRequestPortalDefinitionDetail>(
  tenant: string,
  detail: D,
): Promise<D> {
  if (!hasEquipmentField(detail.formSchema) || (await isEquipmentFieldEnabled(tenant))) {
    return detail;
  }
  return { ...detail, formSchema: omitEquipmentFields(detail.formSchema) };
}

/**
 * The portal form view, plus the requester's client's requestable items when the form has an
 * Equipment field and the flag is on. Options are computed here, on the server, from the
 * session's client — the browser never supplies a client id.
 */
export async function toPortalFormViewWithEquipment(
  knex: Knex,
  tenant: string,
  clientId: string,
  detail: ServiceRequestPortalDefinitionDetail,
): Promise<ServiceRequestPortalFormView> {
  const effective = await applyEquipmentFlagToDetail(tenant, detail);
  const view = toPortalFormView(effective);
  if (!hasEquipmentField(effective.formSchema)) {
    return view;
  }
  return { ...view, equipmentItems: await listRequestableEquipment(knex, tenant, clientId) };
}
