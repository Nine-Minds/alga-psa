import type { Knex } from 'knex';
import type { AssetOwnership, IProductInventorySettings, ProductAssetRole } from '@alga-psa/types';
import { resolveTenantCurrency } from './tenantCurrency';

export interface EnableInventoryInput {
  is_serialized?: boolean;
  is_kit?: boolean;
  creates_asset_on_delivery?: boolean;
  reorder_point?: number | null;
  reorder_quantity?: number | null;
  default_location_id?: string | null;
  default_asset_ownership?: AssetOwnership | null;
  asset_role?: ProductAssetRole;
  requestable?: boolean;
}

async function assertProduct(trx: Knex.Transaction, tenant: string, serviceId: string): Promise<{ cost_currency: string | null }> {
  const svc = await trx('service_catalog')
    .where({ tenant, service_id: serviceId })
    .select('item_kind', 'cost_currency')
    .first();
  if (!svc) throw new Error('Service not found');
  if (svc.item_kind !== 'product') throw new Error('Inventory can only be enabled on products (item_kind=product)');
  return { cost_currency: svc.cost_currency ?? null };
}

/**
 * Turn on stock tracking for a product in the caller's transaction. Shared by the enableInventory
 * action and the ordered-quote import; permission checks and input validation stay with the caller.
 */
export async function enableInventoryInTransaction(
  trx: Knex.Transaction,
  tenant: string,
  serviceId: string,
  input?: EnableInventoryInput,
): Promise<IProductInventorySettings> {
  const { cost_currency } = await assertProduct(trx, tenant, serviceId);
  const defaultCurrency = await resolveTenantCurrency(trx, tenant);

  // Default preferred vendor from the legacy freeform service_catalog.vendor, if it maps to a vendor.
  const svc = await trx('service_catalog').where({ tenant, service_id: serviceId }).select('vendor').first();
  let preferredVendorId: string | null = null;
  if (svc?.vendor && String(svc.vendor).trim()) {
    const vendor = await trx('vendors')
      .where({ tenant })
      .whereRaw('LOWER(vendor_name) = LOWER(?)', [String(svc.vendor).trim()])
      .first();
    preferredVendorId = vendor?.vendor_id ?? null;
  }

  const mergePayload: Record<string, unknown> = { track_stock: true };
  if (input?.asset_role !== undefined) {
    mergePayload.asset_role = input.asset_role;
  }
  if (input?.requestable !== undefined) {
    mergePayload.requestable = input.requestable === true;
  }

  const [row] = await trx('product_inventory_settings')
    .insert({
      tenant,
      service_id: serviceId,
      track_stock: true,
      is_serialized: input?.is_serialized ?? false,
      is_kit: input?.is_kit ?? false,
      creates_asset_on_delivery: input?.creates_asset_on_delivery ?? false,
      reorder_point: input?.reorder_point ?? null,
      reorder_quantity: input?.reorder_quantity ?? null,
      cost_currency: cost_currency ?? defaultCurrency,
      default_location_id: input?.default_location_id ?? null,
      default_asset_ownership: input?.default_asset_ownership ?? null,
      asset_role: input?.asset_role ?? 'none',
      requestable: input?.requestable === true,
      preferred_vendor_id: preferredVendorId,
    })
    .onConflict(['tenant', 'service_id'])
    .merge(mergePayload)
    .returning('*');
  return row as IProductInventorySettings;
}
