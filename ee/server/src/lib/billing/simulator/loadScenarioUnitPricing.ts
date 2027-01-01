/**
 * Attaches saved unit-pricing revisions to a snapshot's services, matched on
 * (line, service, configuration) as the billing engine matches them. Read-only.
 */
import type { Knex } from "knex";
import { Temporal } from "@js-temporal/polyfill";
import type { ScenarioCatalogPrice, ScenarioLine, ScenarioUnitPricingRevision } from "@alga-psa/types";
import { toCalendarDateString } from "@alga-psa/core";
import { tenantDb } from "@alga-psa/db";
import { resolveUnitPricingViewDate } from "@alga-psa/billing/lib/billing/seatRevisions";
import {
  priceBookCreatedCatalogItemIds,
  publishedServicePriceRows,
} from "@alga-psa/billing/lib/catalog/publishedPriceBookRows";
import { getEffectiveTenantDefaultCurrency } from "@alga-psa/billing/lib/catalog/tenantDefaultCurrency";

const toTimestamp = (value: unknown): string | null =>
  value ? new Date(value as string | Date).toISOString() : null;

export async function loadScenarioUnitPricing(
  knex: Knex,
  tenant: string,
  params: {
    lines: ScenarioLine[];
    clientContractId: string | null;
    contractStartDate: string | null;
  },
): Promise<void> {
  const lineIds = params.lines.map((line) => line.key);
  if (lineIds.length === 0) return;
  const db = tenantDb(knex, tenant);

  const lineWide = (await db
    .table("contract_line_unit_pricing_revisions")
    .whereIn("contract_line_id", lineIds)
    .select("*")) as any[];
  const assigned =
    params.clientContractId &&
    (await knex.schema.hasTable("contract_assignment_unit_pricing_revisions"))
      ? ((await db
          .table("contract_assignment_unit_pricing_revisions")
          .whereIn("contract_line_id", lineIds)
          .where({ client_contract_id: params.clientContractId })
          .select("*")) as any[])
      : [];
  const rows = [
    ...lineWide.map((row) => ({ ...row, client_contract_id: null })),
    ...assigned,
  ];
  if (rows.length === 0) return;

  const serviceIds = Array.from(new Set(rows.map((row) => String(row.service_id))));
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

  const today = Temporal.Now.plainDateISO("UTC").toString();
  const contractStart = params.contractStartDate?.slice(0, 10);
  const asOf = contractStart && contractStart > today ? contractStart : today;

  for (const line of params.lines) {
    const lineRows = rows.filter((row) => row.contract_line_id === line.key);
    if (lineRows.length === 0) continue;
    const displayDate = await resolveUnitPricingViewDate({
      trx: knex as Knex.Transaction,
      tenant,
      contractLineId: line.key,
      asOf,
    });
    for (const service of line.services) {
      const revisions: ScenarioUnitPricingRevision[] = lineRows
        .filter(
          (row) =>
            row.service_id === service.service_id &&
            row.config_id === service.configuration_id,
        )
        .map((row) => ({
          revision_id: row.revision_id,
          client_contract_id: row.client_contract_id,
          service_id: row.service_id,
          config_id: row.config_id,
          quantity: Number(row.quantity),
          unit_rate_cents: row.unit_rate_cents == null ? null : Number(row.unit_rate_cents),
          price_policy: row.price_policy === "catalog" ? "catalog" : "override",
          version: Number(row.version ?? 1),
          effective_period_start: toCalendarDateString(row.effective_period_start),
          created_at: toTimestamp(row.updated_at ?? row.created_at),
        }));
      if (revisions.length === 0) continue;
      service.unit_pricing = {
        revisions,
        client_contract_id: params.clientContractId,
        catalog_prices: prices.filter((price) => price.service_id === service.service_id),
        tenant_default_currency: defaultCurrency,
        legacy_catalog_rate_eligible: !priceBookCreated.has(service.service_id),
        display_date: displayDate,
      };
    }
  }
}
