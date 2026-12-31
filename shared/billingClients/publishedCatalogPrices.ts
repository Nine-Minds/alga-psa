import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';

/**
 * Which catalog rows count as real prices. Owned here so that billing
 * (`packages/billing`, which re-exports these) and the template clones in
 * `shared`, which cannot import it, read the same rows.
 */

/**
 * Draft book rows are persisted separately, but this guard also protects any
 * service_prices row tied to a book that has not successfully published.
 */
export function onlyPublishedPriceBookRows(query: Knex.QueryBuilder, alias: string): Knex.QueryBuilder {
  return query.whereRaw(
    `(${alias}.price_book_id IS NULL OR EXISTS (
      SELECT 1 FROM catalog_price_books AS published_book
      WHERE published_book.tenant = ${alias}.tenant
        AND published_book.price_book_id = ${alias}.price_book_id
        AND published_book.status IN ('scheduled', 'superseded')
    ))`,
  );
}

/** Tenant-facade query for items introduced by a price-book import. */
export function buildPriceBookCreatedCatalogItemQuery(
  db: ReturnType<typeof tenantDb>,
  serviceIds?: string[],
): Knex.QueryBuilder {
  const query = db.table('migration_record_outcomes as outcome');
  db.tenantJoin(
    query,
    'migration_jobs as job',
    'outcome.migration_job_id',
    'job.migration_job_id',
  );
  query
    .whereNotNull('job.price_book_id')
    .where({ 'outcome.action': 'created' })
    .whereIn('outcome.target_entity_type', ['product', 'service'])
    .whereNotNull('outcome.target_entity_id');
  if (serviceIds) query.whereIn('outcome.target_entity_id', serviceIds);
  return query
    .distinct('outcome.target_entity_id')
    .select('outcome.target_entity_id');
}

/** Items introduced by a price-book import must not treat its provisional legacy mirror as a price. */
export async function priceBookCreatedCatalogItemIds(
  conn: Knex | Knex.Transaction,
  tenant: string,
  serviceIds?: string[],
): Promise<Set<string>> {
  const query = buildPriceBookCreatedCatalogItemQuery(tenantDb(conn, tenant), serviceIds);
  const rows = await query;
  return new Set(rows.map((row: any) => String(row.target_entity_id)));
}
