import type { Knex } from "knex";
import type { TenantDb } from "@alga-psa/db";
import { onlyPublishedPriceBookRows } from "../../catalog/priceBooks";

export interface JoinEffectiveServicePriceOptions {
  db: TenantDb;
  /** Query builder that already joins `service_catalog`. */
  query: Knex.QueryBuilder;
  /** Alias of the already-joined `service_catalog`, e.g. `service_catalog as sc`. */
  catalogExpression: string;
  /** Fully-qualified service id column on the catalog join, e.g. `sc.service_id`. */
  catalogServiceColumn: string;
  /** Date (`YYYY-MM-DD`) the price must be effective on or before. */
  asOf: string;
  /** Contract currency; a service price in another currency is not a match. */
  currency: string;
  /** Alias for the joined price row. Defaults to `esp`. */
  alias?: string;
}

function aliasOf(expression: string): string {
  const match = /(?:\s+as\s+|\s+)([A-Za-z_][A-Za-z0-9_]*)\s*$/i.exec(expression);
  return match ? match[1] : expression.trim();
}

/**
 * Join the effective `service_prices` row for a catalog service in the
 * contract's currency: latest `effective_date <= asOf`.
 *
 * `service_prices` is effective-dated (one row per
 * `(tenant, service, currency, effective_date)`), so a plain equality join would
 * fan a line out across every historical price once a service has more than one.
 * This builds a `DISTINCT ON (tenant, service_id)` lateral of the newest
 * admitted row and left-joins it, exposing `rate` as `<alias>.rate`.
 */
export function joinEffectiveServicePrice(
  options: JoinEffectiveServicePriceOptions,
): Knex.QueryBuilder {
  const alias = options.alias ?? "esp";
  const bookAlias = `__${alias}_book`;
  const catalogAlias = aliasOf(options.catalogExpression);
  return options.db.tenantJoinFirstMatching(
    options.query,
    "service_prices",
    alias,
    options.catalogServiceColumn,
    "service_id",
    {
      type: "left",
      rootTenantColumn: `${catalogAlias}.tenant`,
      where: (query, sourceAlias) => {
        // Colocated LEFT JOIN keeps Citus execution pushdown-safe even when
        // the outer query also joins local tables (e.g. contract_line_services).
        options.db.tenantJoin(
          query,
          `catalog_price_books as ${bookAlias}`,
          `${sourceAlias}.price_book_id`,
          `${bookAlias}.price_book_id`,
          {
            type: "left",
            rootTenantColumn: `${sourceAlias}.tenant`,
          },
        );
        query.where(function () {
          this.whereNull(`${sourceAlias}.price_book_id`).orWhereIn(
            `${bookAlias}.status`,
            ["scheduled", "superseded"],
          );
        });
        query.where(`${sourceAlias}.currency_code`, options.currency);
        query.where(`${sourceAlias}.effective_date`, "<=", options.asOf);
      },
      orderBy: [{ column: "effective_date", order: "desc" }],
    },
  );
}

/**
 * Return the subset of `serviceIds` whose latest published `service_prices` row
 * as of `asOf` in any currency other than `currency` owns the primary display
 * position (`display_order = 0`). Queries `service_prices` directly with
 * colocated `onlyPublishedPriceBookRows` rather than nesting a correlated
 * `NOT EXISTS` subquery inside a multi-table join, keeping distributed Citus
 * execution pushdown-safe.
 */
export async function findServicesWithForeignPrimaryPrice(options: {
  db: TenantDb;
  serviceIds: string[];
  asOf: string;
  currency: string;
}): Promise<Set<string>> {
  const uniqueIds = [...new Set(options.serviceIds.filter(Boolean))];
  if (uniqueIds.length === 0) {
    return new Set();
  }
  const rows = await onlyPublishedPriceBookRows(
    options.db.table("service_prices as sp"),
    "sp",
  )
    .whereIn("sp.service_id", uniqueIds)
    .where("sp.currency_code", "<>", options.currency)
    .where("sp.effective_date", "<=", options.asOf)
    .select(
      "sp.service_id",
      "sp.currency_code",
      "sp.effective_date",
      "sp.display_order",
      "sp.created_at",
    )
    .orderBy("sp.effective_date", "desc")
    .orderBy("sp.created_at", "desc");

  const latestByServiceCurrency = new Set<string>();
  const foreignPrimary = new Set<string>();
  for (const row of rows as Array<{
    service_id: string;
    currency_code: string;
    display_order: number | null;
  }>) {
    const key = `${row.service_id}|${row.currency_code}`;
    if (latestByServiceCurrency.has(key)) {
      continue;
    }
    latestByServiceCurrency.add(key);
    if (Number(row.display_order) === 0) {
      foreignPrimary.add(String(row.service_id));
    }
  }
  return foreignPrimary;
}
