/**
 * Display-only: the unit price a catalog-following seat-priced service bills on
 * a given date, resolved with the invoice engine's member-rate rules. Read-only,
 * and never a stored rate: callers must not write it back into a configuration.
 */
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { resolveMemberRate, type ServicePriceRateRow } from '@alga-psa/shared/billingClients/resolveFixedLineRate';
import { priceBookCreatedCatalogItemIds, publishedServicePriceRows } from '../../catalog/publishedPriceBookRows';
import { getEffectiveTenantDefaultCurrency } from '../../catalog/tenantDefaultCurrency';

export interface CatalogUnitRate {
  /** Null means the lookup ran and found no price. Zero is a real price. */
  rate_cents: number | null;
  currency_code: string;
  /** Calendar date the price was read for. */
  as_of: string;
}

export interface CatalogUnitRateMember {
  service_id: string;
  config_id: string;
  default_rate: number | string | null | undefined;
}

/** One set of queries for all members; results are keyed by `config_id`. */
export async function loadCatalogUnitRates(params: {
  trx: Knex.Transaction;
  tenant: string;
  contractLineId: string;
  asOf: string;
  members: CatalogUnitRateMember[];
}): Promise<Map<string, CatalogUnitRate>> {
  const { trx, tenant, contractLineId, asOf, members } = params;
  if (members.length === 0) return new Map();

  const db = tenantDb(trx, tenant);
  const lineQuery = db.table('contract_lines as cl').where({ 'cl.contract_line_id': contractLineId });
  db.tenantJoin(lineQuery, 'contracts as c', 'cl.contract_id', 'c.contract_id', { type: 'left' });
  const line = (await lineQuery.first('c.currency_code')) as { currency_code: string | null } | undefined;
  const tenantDefaultCurrency = await getEffectiveTenantDefaultCurrency(trx, tenant);
  const currency = line?.currency_code?.trim() || tenantDefaultCurrency;

  const serviceIds = [...new Set(members.map((member) => member.service_id))];
  // Every currency: the legacy fallback is refused when another currency is primary.
  const catalogPrices = (await publishedServicePriceRows(trx, tenant)
    .whereIn('service_id', serviceIds)
    .select(
      'price_id',
      'service_id',
      'currency_code',
      'rate',
      'effective_date',
      'created_at',
      'display_order',
      'is_retired',
    )) as ServicePriceRateRow[];
  const priceBookCreated = await priceBookCreatedCatalogItemIds(trx, tenant, serviceIds);

  return new Map(members.map((member) => {
    // Following the catalog means no stored rate applies, so none is passed in.
    const { rateCents } = resolveMemberRate(
      {
        period: { start: asOf, end: asOf },
        currency,
        revisions: [],
        catalogPrices,
        tenantDefaultCurrency,
      },
      {
        service_id: member.service_id,
        config_id: member.config_id,
        default_rate: member.default_rate,
        legacy_catalog_rate_eligible: !priceBookCreated.has(member.service_id),
        pricing_basis: 'unit',
      },
    );
    return [member.config_id, { rate_cents: rateCents, currency_code: currency, as_of: asOf }];
  }));
}
