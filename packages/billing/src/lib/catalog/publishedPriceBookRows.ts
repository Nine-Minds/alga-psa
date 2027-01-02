import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import type { IServicePrice } from '@alga-psa/types';
import { calendarDateFromSqlDate } from '../billing/dateOnly';
import {
  buildPriceBookCreatedCatalogItemQuery,
  onlyPublishedPriceBookRows,
  priceBookCreatedCatalogItemIds,
} from '@alga-psa/shared/billingClients/publishedCatalogPrices';

export { buildPriceBookCreatedCatalogItemQuery, onlyPublishedPriceBookRows, priceBookCreatedCatalogItemIds };

export function publishedServicePriceRows(conn: Knex | Knex.Transaction, tenant: string): Knex.QueryBuilder<IServicePrice, IServicePrice[]> {
  return tenantDb(conn, tenant).table<IServicePrice>('service_prices')
    .modify((query) => onlyPublishedPriceBookRows(query, 'service_prices'));
}

/**
 * Left-join the tenant-scoped set of catalog items originally created by a
 * price-book import (`<alias>.target_entity_id IS NOT NULL`), avoiding
 * correlated `EXISTS` subqueries in multi-table joins on Citus.
 */
export function joinPriceBookCreatedCatalogItems(
  db: ReturnType<typeof tenantDb>,
  query: Knex.QueryBuilder,
  catalogTenantColumn: string,
  catalogServiceColumn: string,
  alias = 'pb_created',
): Knex.QueryBuilder {
  const subquery = db.table('migration_record_outcomes as outcome');
  db.tenantJoin(
    subquery,
    'migration_jobs as job',
    'outcome.migration_job_id',
    'job.migration_job_id',
  );
  subquery
    .distinctOn(['outcome.tenant', 'outcome.target_entity_id'])
    .select('outcome.tenant', 'outcome.target_entity_id')
    .whereRaw('job.price_book_id IS NOT NULL')
    .where({ 'outcome.action': 'created' })
    .whereIn('outcome.target_entity_type', ['product', 'service'])
    .whereRaw('outcome.target_entity_id IS NOT NULL');

  return db.tenantJoinSubquery(
    query,
    subquery.as(alias),
    catalogServiceColumn,
    `${alias}.target_entity_id`,
    {
      type: 'left',
      rootTenantColumn: catalogTenantColumn,
      joinedTenantColumn: `${alias}.tenant`,
    },
  );
}

export interface EffectivePriceRow {
  service_id: string;
  currency_code: string;
  effective_date: unknown;
  display_order?: number | null;
  is_retired?: boolean | null;
}

const dateOf = calendarDateFromSqlDate;

/** Latest row per item and currency at a date; callers supply only published rows. */
export function latestEffectivePriceRowsByCurrency<T extends EffectivePriceRow>(
  rows: ReadonlyArray<T>,
  asOf: string,
): Map<string, T> {
  return new Map([...latestEffectivePriceRowsIncludingRetiredByCurrency(rows, asOf)]
    .filter(([, row]) => !row.is_retired));
}

/** Latest effective row including retirement markers, so callers can distinguish "no rate" from "no row". */
export function latestEffectivePriceRowsIncludingRetiredByCurrency<T extends EffectivePriceRow>(
  rows: ReadonlyArray<T>,
  asOf: string,
): Map<string, T> {
  const latest = new Map<string, T>();
  for (const row of rows) {
    const effectiveDate = dateOf(row.effective_date);
    if (effectiveDate > asOf) continue;
    const key = `${row.service_id}|${row.currency_code}`;
    const previous = latest.get(key);
    if (!previous) {
      latest.set(key, row);
      continue;
    }
    const previousDate = dateOf(previous.effective_date);
    if (
      effectiveDate > previousDate ||
      (effectiveDate === previousDate && Number(row.display_order ?? 0) < Number(previous.display_order ?? 0))
    ) latest.set(key, row);
  }
  return latest;
}

/** Current published prices for authoring in one contract currency. */
export async function loadPublishedCatalogRates(
  knex: Knex | Knex.Transaction,
  tenant: string,
  serviceIds: string[],
  currency: string,
  asOf = new Date().toISOString().slice(0, 10),
): Promise<Map<string, number>> {
  if (serviceIds.length === 0 || !currency) return new Map();
  const rows = await publishedServicePriceRows(knex, tenant)
    .where('currency_code', currency)
    .whereIn('service_id', serviceIds)
    .where('effective_date', '<=', asOf)
    .select('service_id', 'currency_code', 'effective_date', 'display_order', 'is_retired', 'rate');
  const rates = new Map<string, number>();
  for (const row of latestEffectivePriceRowsByCurrency(
    rows.map((row) => ({ ...row, effective_date: row.effective_date })), asOf,
  ).values()) {
    if (row.rate == null) continue;
    const rate = Number(row.rate);
    if (Number.isFinite(rate) && rate >= 0) rates.set(row.service_id, rate);
  }
  return rates;
}

/** Primary currency is the currency whose own effective row has display_order 0. */
export function primaryCurrencyFromEffectiveRows<T extends EffectivePriceRow>(
  rows: Iterable<T>,
  serviceId: string,
): string | null {
  let retiredOwner: string | null = null;
  for (const row of rows) {
    if (row.service_id !== serviceId || Number(row.display_order ?? 0) !== 0) continue;
    if (!row.is_retired) return row.currency_code;
    retiredOwner ??= row.currency_code;
  }
  return retiredOwner;
}
