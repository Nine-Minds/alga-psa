import type { Knex } from 'knex';
import { selectEffectiveCatalogRate } from './effectiveCatalogRate';
import { priceBookCreatedCatalogItemIds, publishedServicePriceRows, type EffectivePriceRow } from './publishedPriceBookRows';
import { todayCalendarDate } from './serviceCatalogPricing';
import { getEffectiveTenantDefaultCurrency } from './tenantDefaultCurrency';

type CurrentCatalogPriceRow = EffectivePriceRow & { rate: number | string };

export async function resolveCurrentCatalogRates(
  trx: Knex.Transaction,
  tenant: string,
  items: ReadonlyArray<{ service_id: string; default_rate: number | string | null }>,
  currencyCode: string,
): Promise<Record<string, number | null>> {
  if (items.length === 0) return {};
  const serviceIds = items.map((item) => item.service_id);
  const today = todayCalendarDate();
  const [tenantCurrency, priceRows, importedItemIds] = await Promise.all([
    getEffectiveTenantDefaultCurrency(trx, tenant),
    publishedServicePriceRows(trx, tenant)
      .whereIn('service_id', serviceIds)
      .where('effective_date', '<=', today)
      .select<CurrentCatalogPriceRow[]>('service_id', 'currency_code', 'rate', 'effective_date', 'display_order', 'is_retired'),
    priceBookCreatedCatalogItemIds(trx, tenant, serviceIds),
  ]);
  const rowsByService = new Map<string, typeof priceRows>();
  for (const row of priceRows) {
    const rows = rowsByService.get(row.service_id);
    if (rows) rows.push(row);
    else rowsByService.set(row.service_id, [row]);
  }

  return Object.fromEntries(items.map(({ service_id, default_rate }) => [
    service_id,
    selectEffectiveCatalogRate({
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
