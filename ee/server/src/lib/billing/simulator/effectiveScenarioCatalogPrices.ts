import type { Knex } from "knex";
import type { TenantDb } from "@alga-psa/db";
import { joinEffectiveServicePrice } from "@alga-psa/billing/lib/billing/pricing/joinEffectiveServicePrice";

export function scenarioCatalogQuery(db: TenantDb, currency: string, asOf: string): Knex.QueryBuilder {
  const query = db.table("service_catalog as sc");
  return joinEffectiveServicePrice({
    db,
    query,
    catalogExpression: "service_catalog as sc",
    catalogServiceColumn: "sc.service_id",
    currency,
    asOf,
  });
}

export async function loadScenarioCatalogPrices(
  db: TenantDb,
  currency: string,
  asOf: string,
  serviceIds: string[],
): Promise<Map<string, { rate: number | null; retired: boolean }>> {
  if (serviceIds.length === 0) return new Map();
  const rows = await scenarioCatalogQuery(db, currency, asOf)
    .whereIn("sc.service_id", serviceIds)
    .select("sc.service_id", "esp.rate", "esp.is_retired");
  return new Map(rows.map((row) => [
    row.service_id,
    { rate: row.is_retired || row.rate == null ? null : Number(row.rate), retired: Boolean(row.is_retired) },
  ]));
}
