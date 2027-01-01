import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { isMspPrincipalUserType, type AssetOwnership, type IService, type IUser } from '@alga-psa/types';
import { hasPermission } from './rbac';
import { hasCatalogCostAccess } from './catalogCostAccess';

export type CatalogPrincipal = Pick<IUser, 'user_id' | 'user_type'>;

export type CatalogChoice = Pick<IService,
  'service_id' | 'service_name' | 'item_kind' | 'billing_method' | 'unit_of_measure'>;

export type CatalogMappingChoice = CatalogChoice & Pick<IService, 'sku'>;

export type CatalogPicker = CatalogMappingChoice & Pick<IService,
  'description' | 'product_category' | 'tax_rate_id' | 'cost' | 'cost_currency' | 'unit_code'> & {
  default_rate: number;
};

export type MaterialCatalogPicker = CatalogPicker & {
  track_stock: boolean;
  on_hand_total: number | null;
  free_total: number | null;
  reorder_point: number | null;
  creates_asset_on_delivery: boolean;
  default_asset_ownership: AssetOwnership | null;
};

type CatalogDetail = CatalogPicker & Pick<IService,
  'tenant' | 'custom_service_type_id' | 'category_id' | 'is_active' | 'barcode' |
  'vendor' | 'manufacturer' | 'is_license' | 'license_term' | 'license_billing_cadence' | 'service_type_name'>;

type StockQuantityFields = 'on_hand_total' | 'free_total' | 'reorder_point';

/** The project picker: product settings for any catalog reader, stock quantities with inventory:read. */
export type ProjectMaterialCatalogPicker = Omit<MaterialCatalogPicker, StockQuantityFields> &
  Partial<Pick<MaterialCatalogPicker, StockQuantityFields>>;

interface CatalogProjections {
  choice: CatalogChoice;
  mapping: CatalogMappingChoice;
  picker: CatalogPicker;
  material: MaterialCatalogPicker;
  projectMaterial: ProjectMaterialCatalogPicker;
  detail: CatalogDetail;
}

export interface CatalogQueryOptions {
  page?: number;
  limit?: number | null;
  search?: string;
  category_id?: string | null;
  service_ids?: string[];
  is_active?: boolean;
  item_kinds?: Array<'service' | 'product'>;
  billing_methods?: Array<'fixed' | 'hourly' | 'usage' | 'per_unit'>;
  custom_service_type_id?: string;
  sort?: 'service_name' | 'billing_method' | 'default_rate' | 'sku';
  order?: 'asc' | 'desc';
}

export async function canReadMaterialCatalog(trx: Knex.Transaction, tenant: string, user: CatalogPrincipal) {
  const principal = { ...user, tenant };
  return isMspPrincipalUserType(user.user_type)
    && await hasPermission(principal, 'service', 'read', trx)
    && await hasPermission(principal, 'inventory', 'read', trx);
}

export async function canReadProjectMaterialCatalog(trx: Knex.Transaction, tenant: string, user: CatalogPrincipal) {
  return isMspPrincipalUserType(user.user_type) && hasPermission({ ...user, tenant }, 'service', 'read', trx);
}

export async function canReadCatalogCost(trx: Knex.Transaction, tenant: string, user: CatalogPrincipal) {
  return hasCatalogCostAccess(user, () => hasPermission({ ...user, tenant }, 'service', 'update', trx));
}

const choiceColumns = ['sc.service_id', 'sc.service_name', 'sc.item_kind', 'sc.billing_method', 'sc.unit_of_measure'];

/**
 * Explicit tenant catalog projections. The commercial picker can also
 * use billing:read. Stock quantities come only from the two material projections
 * and always require inventory:read,
 * and adding the cost-bearing columns always requires service:update.
 */
export async function queryAuthorizedCatalog<P extends keyof CatalogProjections>(
  trx: Knex.Transaction,
  tenant: string,
  user: CatalogPrincipal,
  projection: P,
  options: CatalogQueryOptions = {},
): Promise<{ items: CatalogProjections[P][]; totalCount: number } | null> {
  if (!isMspPrincipalUserType(user.user_type)) return null;
  const principal = { ...user, tenant };
  if (projection === 'material') {
    if (!await canReadMaterialCatalog(trx, tenant, principal)) return null;
  } else if (!await hasPermission(principal, 'service', 'read', trx)) {
    if (projection !== 'picker' || !await hasPermission(principal, 'billing', 'read', trx)) return null;
  }

  const scope = tenantDb(trx, tenant);
  const base = scope.table('service_catalog as sc');
  const search = options.search?.trim();
  if (search) {
    const term = `%${search}%`;
    base.where((query) => query.whereILike('sc.service_name', term)
      .orWhereILike('sc.description', term)
      .orWhereILike('sc.sku', term)
      .orWhereILike('sc.product_category', term));
  }
  if (options.service_ids) base.whereIn('sc.service_id', options.service_ids);
  if (options.item_kinds?.length) base.whereIn('sc.item_kind', options.item_kinds);
  if (options.billing_methods?.length) base.whereIn('sc.billing_method', options.billing_methods);
  if (options.is_active !== undefined) base.where('sc.is_active', options.is_active);
  if (options.category_id === null) base.whereNull('sc.category_id');
  else if (options.category_id) base.where('sc.category_id', options.category_id);
  if (options.custom_service_type_id) base.where('sc.custom_service_type_id', options.custom_service_type_id);

  const query = base.clone().select(choiceColumns);
  if (projection !== 'choice') query.select('sc.sku');
  if (projection !== 'choice' && projection !== 'mapping') {
    query.select('sc.description', 'sc.product_category', 'sc.tax_rate_id', 'sc.unit_code',
      trx.raw('CAST(sc.default_rate AS FLOAT) as default_rate'));
    if (await canReadCatalogCost(trx, tenant, principal)) {
      query.select(trx.raw('CAST(sc.cost AS FLOAT) as cost'), 'sc.cost_currency');
    }
  }
  if (projection === 'detail') {
    scope.tenantJoin(query, 'service_types as st', 'sc.custom_service_type_id', 'st.id', { type: 'left' });
    query.select('sc.tenant', 'sc.custom_service_type_id', 'sc.category_id', 'sc.is_active',
      'sc.barcode', 'sc.vendor', 'sc.manufacturer', 'sc.is_license', 'sc.license_term',
      'sc.license_billing_cadence', 'st.name as service_type_name');
  }
  const isMaterial = projection === 'material' || projection === 'projectMaterial';
  // The `material` projection has already required inventory:read.
  const includeStock = projection === 'material'
    || (projection === 'projectMaterial' && await hasPermission(principal, 'inventory', 'read', trx));
  if (isMaterial) {
    scope.tenantJoin(query, 'product_inventory_settings as pis', 'sc.service_id', 'pis.service_id', { type: 'left' });
    query.select('pis.track_stock', 'pis.creates_asset_on_delivery', 'pis.default_asset_ownership');
    if (search) query.orderByRaw('CASE WHEN LOWER(sc.sku) = LOWER(?) THEN 0 ELSE 1 END', [search]);
  }
  if (includeStock) {
    query.select(
      'pis.reorder_point',
      trx.raw(`(SELECT COALESCE(SUM(sl.quantity_on_hand), 0) FROM stock_levels sl
        WHERE sl.tenant = sc.tenant AND sl.service_id = sc.service_id) as on_hand_total`),
      // Match recordStockConsumption's default location and available quantity.
      trx.raw(`(SELECT COALESCE(SUM(sl.quantity_on_hand - sl.reserved_quantity - sl.held_quantity), 0)
        FROM stock_levels sl WHERE sl.tenant = sc.tenant AND sl.service_id = sc.service_id
          AND sl.location_id = COALESCE(pis.default_location_id,
            (SELECT loc.location_id FROM stock_locations loc WHERE loc.tenant = sc.tenant AND loc.is_default LIMIT 1)
          )) as free_total`),
    );
  }

  const sort = projection === 'detail' ? options.sort ?? 'service_name' : 'service_name';
  query.orderBy(`sc.${sort}`, options.order ?? 'asc', sort === 'sku' ? 'last' : undefined);
  if (sort !== 'service_name') query.orderBy('sc.service_name', 'asc');
  query.orderBy('sc.service_id', 'asc');

  if (options.limit !== null) {
    const limit = options.limit ?? 10;
    query.limit(limit).offset(((options.page ?? 1) - 1) * limit);
  }
  const count = await base.count('sc.service_id as count').first();
  const rows = await query;
  const items = isMaterial
    ? rows.map((row) => ({
        ...row,
        track_stock: Boolean(row.track_stock),
        ...(includeStock ? {
          on_hand_total: row.track_stock ? Number(row.on_hand_total ?? 0) : null,
          free_total: row.track_stock ? Number(row.free_total ?? 0) : null,
        } : {}),
        creates_asset_on_delivery: Boolean(row.creates_asset_on_delivery),
      }))
    : rows;
  return { items: items as CatalogProjections[P][], totalCount: Number(count?.count ?? 0) };
}
