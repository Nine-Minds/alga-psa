/**
 * Attaches the catalog terms a scenario Prepaid Block is priced from when it
 * follows the catalog: the sold-as service's published prices, the tenant
 * default currency and the legacy-rate gate, read with the helpers invoicing
 * uses. Blocks with a typed price are left alone. Read-only.
 */
import type { Knex } from "knex";
import type { ScenarioCatalogPrice, ScenarioLine } from "@alga-psa/types";
import { toCalendarDateString } from "@alga-psa/core";
import {
  priceBookCreatedCatalogItemIds,
  publishedServicePriceRows,
} from "@alga-psa/billing/lib/catalog/publishedPriceBookRows";
import { getEffectiveTenantDefaultCurrency } from "@alga-psa/billing/lib/catalog/tenantDefaultCurrency";
import { prepaidBlockFollowsCatalog } from "@alga-psa/shared/billingClients/prepaidBlockPrice";
import { prepaidBlockSoldAsService } from "./scenarioPrepaidBlockPrice";

const toTimestamp = (value: unknown): string | null =>
  value ? new Date(value as string | Date).toISOString() : null;

export async function loadScenarioPrepaidBlockCatalog(
  knex: Knex,
  tenant: string,
  lines: ScenarioLine[],
): Promise<void> {
  const blockLines = lines.flatMap((line) => {
    const config = line.prepaid_block;
    const soldAs = config ? prepaidBlockSoldAsService(line) : undefined;
    // A typed price never reaches the catalog, so only catalog-following blocks need the terms.
    return config && soldAs && prepaidBlockFollowsCatalog(config.block_price, config.block_price_provenance)
      ? [{ config, soldAsId: soldAs.service_id }]
      : [];
  });
  if (blockLines.length === 0) return;

  const serviceIds = Array.from(new Set(blockLines.map((entry) => entry.soldAsId)));
  const prices: ScenarioCatalogPrice[] = (
    (await publishedServicePriceRows(knex, tenant).whereIn("service_id", serviceIds)) as any[]
  ).map((price) => ({
    price_id: price.price_id,
    service_id: price.service_id,
    currency_code: price.currency_code,
    rate: Number(price.rate),
    effective_date: price.effective_date ? toCalendarDateString(price.effective_date) : null,
    created_at: toTimestamp(price.created_at),
    display_order: price.display_order == null ? null : Number(price.display_order),
    is_retired: Boolean(price.is_retired),
  }));
  const defaultCurrency = await getEffectiveTenantDefaultCurrency(knex, tenant);
  const priceBookCreated = await priceBookCreatedCatalogItemIds(knex, tenant, serviceIds);

  for (const { config, soldAsId } of blockLines) {
    config.catalog = {
      catalog_prices: prices.filter((price) => price.service_id === soldAsId),
      tenant_default_currency: defaultCurrency,
      legacy_catalog_rate_eligible: !priceBookCreated.has(soldAsId),
    };
  }
}
