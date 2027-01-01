import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { selectEffectiveCatalogRate } from './effectiveCatalogRate';
import { priceBookCreatedCatalogItemIds, publishedServicePriceRows, type EffectivePriceRow } from './publishedPriceBookRows';
import { todayCalendarDate } from './serviceCatalogPricing';
import { getEffectiveTenantDefaultCurrency } from './tenantDefaultCurrency';

type CurrentCatalogPriceRow = EffectivePriceRow & { rate: number | string };

export async function getPartsPricedKitIds(
  trx: Knex.Transaction,
  tenant: string,
  serviceIds: readonly string[],
): Promise<Set<string>> {
  if (serviceIds.length === 0) return new Set();
  return new Set(await tenantDb(trx, tenant).table('product_inventory_settings')
    .where({ is_kit: true, kit_pricing_mode: 'sum' })
    .whereIn('service_id', serviceIds)
    .pluck('service_id'));
}

export async function resolveCurrentCatalogRates(
  trx: Knex.Transaction,
  tenant: string,
  items: ReadonlyArray<{ service_id: string; default_rate: number | string | null }>,
  currencyCode: string,
  pricingContext: 'contract' | 'quote' = 'contract',
): Promise<Record<string, number | null>> {
  if (items.length === 0) return {};
  const serviceIds = items.map((item) => item.service_id);
  const today = todayCalendarDate();
  const [tenantCurrency, priceRows, importedItemIds, partsPricedKitIds] = await Promise.all([
    getEffectiveTenantDefaultCurrency(trx, tenant),
    publishedServicePriceRows(trx, tenant)
      .whereIn('service_id', serviceIds)
      .where('effective_date', '<=', today)
      .select<CurrentCatalogPriceRow[]>('service_id', 'currency_code', 'rate', 'effective_date', 'display_order', 'is_retired'),
    priceBookCreatedCatalogItemIds(trx, tenant, serviceIds),
    pricingContext === 'contract' ? getPartsPricedKitIds(trx, tenant, serviceIds) : new Set<string>(),
  ]);
  const rowsByService = new Map<string, typeof priceRows>();
  for (const row of priceRows) {
    const rows = rowsByService.get(row.service_id);
    if (rows) rows.push(row);
    else rowsByService.set(row.service_id, [row]);
  }

  return Object.fromEntries(items.map(({ service_id, default_rate }) => [
    service_id,
    // Inventory's catalog projection represents a kit priced from its parts.
    // A contract needs an explicitly authored unit price for that kit.
    partsPricedKitIds.has(service_id) ? null : selectEffectiveCatalogRate({
      serviceId: service_id,
      priceRows: rowsByService.get(service_id) ?? [],
      currencyCode,
      tenantCurrency,
      defaultRate: default_rate,
      createdByPriceBook: importedItemIds.has(service_id),
      today,
    }),
  ]));
}
