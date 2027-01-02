/**
 * Prepaid block price resolution.
 *
 * Plan: docs/plans/2026-12-31-prepaid-block-catalog-pricing/PRD.md (FR2, FR3).
 *
 * A block is priced once per issuance, on the issuance's own calendar date, so
 * a catalog price change effective 1/1 reaches every block issued on or after
 * 1/1 and none issued before. Precedence mirrors `resolveFixedLineRate`:
 *
 *   1. the newest line-scoped pricing schedule active on that date; a schedule
 *      without a rate blocks older schedules and falls through (plan 2.3 of
 *      2026-09-12-catalog-price-changes-reach-existing-contracts)
 *   2. the stored block price (`custom` / `unreviewed`)
 *   3. block hours x the sold-as service's hourly catalog rate (`inherited`),
 *      through the shared member chain `resolveMemberRate`: the effective
 *      published `service_prices` row in the contract currency, then the
 *      legacy `default_rate` only where that chain admits it
 *
 * Every consumer (engine, follow-on invoice, due work, contract value, the EE
 * simulator) resolves through `resolvePrepaidBlockPrice`, so they cannot
 * disagree about what a block costs.
 */

import type { Knex } from "knex";
import { tenantDb } from "@alga-psa/db";
import { onlyPublishedPriceBookRows, priceBookCreatedCatalogItemIds } from "./publishedCatalogPrices";
import {
  normalizeProvenance,
  resolveMemberRate,
  selectActivePricingSchedule,
  toCalendarDate,
  type PricingScheduleRateRow,
  type RateProvenance,
  type ServicePriceRateRow,
} from "./resolveFixedLineRate";

/** Everything needed to price one line's blocks on any date. */
export interface PrepaidBlockPriceTerms {
  contractLineId: string;
  blockMinutes: number;
  /** Stored price in minor units; null when the block follows the catalog. */
  storedPrice: number | null;
  provenance: RateProvenance;
  soldAsServiceId: string | null;
  /** `service_catalog.default_rate` of the sold-as service (legacy, currency-untagged). */
  soldAsDefaultRate?: number | string | null;
  soldAsItemKind?: string | null;
  /** False for pricebook-created items, whose `default_rate` is only a mirror. */
  legacyCatalogRateEligible?: boolean;
  /** `contracts.currency_code` of the line's contract. */
  contractCurrency?: string | null;
  /** Tenant default billing currency; gates the legacy `default_rate` fallback. */
  tenantDefaultCurrency?: string | null;
  /** Published `service_prices` rows of the sold-as service (any currency). */
  catalogPrices: ServicePriceRateRow[];
  /** Line-scoped `contract_pricing_schedules` rows of this line. */
  schedules: PricingScheduleRateRow[];
}

export type PrepaidBlockPriceSource = "pricing_schedule" | "block_price" | "catalog" | "catalog_legacy";

export interface ResolvedPrepaidBlockPrice {
  priceCents: number;
  source: PrepaidBlockPriceSource;
  /** `schedule_id` or `price_id` of the winning row; null for a stored price. */
  sourceId: string | null;
  provenance: RateProvenance;
}

/** hours x hourly rate in minor units, rounded once. */
export function blockPriceFromHourlyRate(blockMinutes: number, hourlyRateCents: number): number {
  return Math.round((blockMinutes * hourlyRateCents) / 60);
}

function toWholeCents(value: number | string | null | undefined): number | null {
  if (value === null || value === undefined || value === "") return null;
  const parsed = typeof value === "string" ? parseFloat(value) : Number(value);
  return Number.isFinite(parsed) ? Math.round(parsed) : null;
}

function nextCalendarDate(date: string): string {
  const [year, month, day] = date.split("-").map(Number);
  const next = new Date(Date.UTC(year, month - 1, day + 1));
  return next.toISOString().slice(0, 10);
}

/**
 * The pricing schedule governing a block on `asOf`: the newest line-scoped
 * schedule active that day, chosen by the shared `selectActivePricingSchedule`.
 * Contract-wide schedules carry a fixed-line fee and never price a block. A
 * selected schedule without a rate is returned too, so the caller can let it
 * block older schedules exactly as the fixed chain does.
 */
export function selectPrepaidBlockSchedule(
  schedules: readonly PricingScheduleRateRow[],
  contractLineId: string,
  asOf: string,
): PricingScheduleRateRow | null {
  const lineScoped = schedules.filter((schedule) => (schedule.contract_line_id ?? null) === contractLineId);
  return selectActivePricingSchedule(lineScoped, contractLineId, { start: asOf, end: nextCalendarDate(asOf) });
}

/**
 * Whether a block without an active line schedule is priced from the catalog:
 * it has no stored price, or its stored price follows the catalog.
 */
export function prepaidBlockFollowsCatalog(
  storedPrice: number | null,
  provenance: RateProvenance | null | undefined,
): boolean {
  return storedPrice === null || normalizeProvenance(provenance, storedPrice) === "inherited";
}

/**
 * Price one block of `terms` issued on `asOf` (`YYYY-MM-DD`). The currency is
 * the caller's, else the contract's, else the tenant default, matching the
 * engine's `currency_code || tenantDefaultCurrency`.
 */
export function resolvePrepaidBlockPrice(
  terms: PrepaidBlockPriceTerms,
  options: { currencyCode?: string | null; asOf: string },
): ResolvedPrepaidBlockPrice {
  const asOf = toCalendarDate(options.asOf);
  if (asOf === null) {
    throw new Error(
      `Cannot price prepaid block for line ${terms.contractLineId}: "${options.asOf}" is not a calendar date.`,
    );
  }
  const provenance = normalizeProvenance(terms.provenance, terms.storedPrice);

  const schedule = selectPrepaidBlockSchedule(terms.schedules, terms.contractLineId, asOf);
  const scheduledPrice = schedule ? toWholeCents(schedule.custom_rate) : null;
  if (scheduledPrice !== null) {
    return {
      priceCents: scheduledPrice,
      source: "pricing_schedule",
      sourceId: schedule?.schedule_id ?? null,
      provenance: "custom",
    };
  }

  if (!prepaidBlockFollowsCatalog(terms.storedPrice, provenance)) {
    return { priceCents: terms.storedPrice as number, source: "block_price", sourceId: null, provenance };
  }

  if (!terms.soldAsServiceId) {
    throw new Error(
      `Cannot price prepaid block for line ${terms.contractLineId}: it follows the catalog but has no sold-as service.`,
    );
  }
  const currency = options.currencyCode || terms.contractCurrency || terms.tenantDefaultCurrency;
  if (!currency) {
    throw new Error(
      `Cannot price prepaid block for line ${terms.contractLineId}: no contract or tenant default currency is configured.`,
    );
  }
  const catalog = resolveMemberRate(
    {
      period: { start: asOf, end: nextCalendarDate(asOf) },
      currency,
      revisions: [],
      catalogPrices: terms.catalogPrices,
      tenantDefaultCurrency: terms.tenantDefaultCurrency ?? null,
    },
    {
      service_id: terms.soldAsServiceId,
      config_id: terms.contractLineId,
      item_kind: terms.soldAsItemKind ?? null,
      default_rate: terms.soldAsDefaultRate ?? null,
      legacy_catalog_rate_eligible: terms.legacyCatalogRateEligible ?? false,
    },
  );
  if (catalog.rateCents === null || (catalog.source !== "catalog" && catalog.source !== "catalog_legacy")) {
    throw new Error(
      `Cannot price prepaid block for line ${terms.contractLineId}: service ${terms.soldAsServiceId} has no ` +
        `catalog price in ${currency} on ${asOf}. Add a catalog price or set a block price on the line.`,
    );
  }
  return {
    priceCents: blockPriceFromHourlyRate(terms.blockMinutes, catalog.rateCents),
    source: catalog.source,
    sourceId: catalog.sourceId,
    provenance,
  };
}

/** Like `resolvePrepaidBlockPrice`, but null when the price cannot be resolved (display paths). */
export function tryResolvePrepaidBlockPrice(
  terms: PrepaidBlockPriceTerms,
  options: { currencyCode?: string | null; asOf: string },
): ResolvedPrepaidBlockPrice | null {
  try {
    return resolvePrepaidBlockPrice(terms, options);
  } catch {
    return null;
  }
}

type Conn = Knex | Knex.Transaction;

/**
 * Batch-load the price terms of the given Prepaid Block lines (tenant-scoped):
 * their block configuration, their line-scoped pricing schedules, and, for
 * blocks that follow the catalog, the contract currency and the published
 * catalog prices of their sold-as services. Blocks with a stored price get no
 * catalog data (they never read it). Lines without a block configuration are
 * absent from the map.
 */
export async function loadPrepaidBlockPriceTerms(
  conn: Conn,
  tenant: string,
  contractLineIds: readonly string[],
): Promise<Map<string, PrepaidBlockPriceTerms>> {
  const ids = [...new Set(contractLineIds.filter(Boolean))];
  const terms = new Map<string, PrepaidBlockPriceTerms>();
  if (ids.length === 0) return terms;

  const db = tenantDb(conn, tenant);
  const configs = (await db
    .table("contract_line_prepaid_blocks")
    .whereIn("contract_line_id", ids)
    .select(
      "contract_line_id",
      "block_minutes",
      "block_price",
      "block_price_provenance",
      "sold_as_service_id",
    )) as any[];
  if (configs.length === 0) return terms;

  const scheduleRows = (await db
    .table("contract_pricing_schedules")
    .whereIn("contract_line_id", ids)
    .select("schedule_id", "contract_line_id", "effective_date", "end_date", "custom_rate")) as any[];

  // Only a block that follows the catalog reads the currency and the catalog;
  // a stored price (or a line schedule) prices the others on its own.
  const catalogConfigs = configs.filter((config) => {
    const storedPrice = toWholeCents(config.block_price);
    return prepaidBlockFollowsCatalog(storedPrice, normalizeProvenance(config.block_price_provenance, storedPrice));
  });
  const catalogLineIds = catalogConfigs.map((config) => String(config.contract_line_id));

  const lineRows = catalogLineIds.length > 0
    ? ((await db
        .table("contract_lines")
        .whereIn("contract_line_id", catalogLineIds)
        .select("contract_line_id", "contract_id")) as Array<{ contract_line_id: string; contract_id: string }>)
    : [];
  const contractIds = [...new Set(lineRows.map((row) => String(row.contract_id)))];
  const contractRows = contractIds.length > 0
    ? ((await db
        .table("contracts")
        .whereIn("contract_id", contractIds)
        .select("contract_id", "currency_code")) as Array<{ contract_id: string; currency_code: string | null }>)
    : [];
  const currencyByContract = new Map(
    contractRows.map((row) => [String(row.contract_id), String(row.currency_code ?? "").trim() || null] as const),
  );
  const contractIdByLine = new Map(lineRows.map((row) => [String(row.contract_line_id), String(row.contract_id)] as const));
  const settings = catalogConfigs.length > 0
    ? await db.table("default_billing_settings").first("default_currency_code")
    : undefined;
  const tenantDefaultCurrency = String(settings?.default_currency_code ?? "").trim() || "USD";

  const serviceIds = [
    ...new Set(catalogConfigs.map((row) => row.sold_as_service_id).filter((id): id is string => Boolean(id))),
  ];
  const priceRows =
    serviceIds.length > 0
      ? ((await onlyPublishedPriceBookRows(db.table("service_prices"), "service_prices")
          .whereIn("service_id", serviceIds)
          .select(
            "price_id",
            "service_id",
            "currency_code",
            "rate",
            "effective_date",
            "created_at",
            "display_order",
            "is_retired",
          )) as any[])
      : [];
  const serviceRows = serviceIds.length > 0
    ? ((await db
        .table("service_catalog")
        .whereIn("service_id", serviceIds)
        .select("service_id", "default_rate", "item_kind")) as Array<{
        service_id: string;
        default_rate: number | string | null;
        item_kind: string | null;
      }>)
    : [];
  const serviceById = new Map(serviceRows.map((row) => [String(row.service_id), row] as const));
  const priceBookCreated = serviceIds.length > 0
    ? await priceBookCreatedCatalogItemIds(conn, tenant, serviceIds)
    : new Set<string>();

  for (const config of configs) {
    const lineId = String(config.contract_line_id);
    const storedPrice = toWholeCents(config.block_price);
    const soldAs = config.sold_as_service_id ? String(config.sold_as_service_id) : null;
    const service = soldAs ? serviceById.get(soldAs) : undefined;
    const contractId = contractIdByLine.get(lineId);
    terms.set(lineId, {
      contractLineId: lineId,
      blockMinutes: Number(config.block_minutes),
      storedPrice,
      provenance: normalizeProvenance(config.block_price_provenance, storedPrice),
      soldAsServiceId: soldAs,
      soldAsDefaultRate: service?.default_rate ?? null,
      soldAsItemKind: service?.item_kind ?? null,
      legacyCatalogRateEligible: soldAs ? !priceBookCreated.has(soldAs) : false,
      contractCurrency: contractId ? currencyByContract.get(contractId) ?? null : null,
      tenantDefaultCurrency,
      catalogPrices: soldAs
        ? priceRows
            .filter((row) => String(row.service_id) === soldAs)
            .map((row) => ({
              ...row,
              effective_date: row.effective_date == null ? null : toCalendarDate(row.effective_date),
            }))
        : [],
      schedules: scheduleRows
        .filter((row) => String(row.contract_line_id) === lineId)
        .map((row) => ({
          ...row,
          effective_date: toCalendarDate(row.effective_date) ?? row.effective_date,
          end_date: row.end_date == null ? null : toCalendarDate(row.end_date),
        })),
    });
  }
  return terms;
}

/** Load the terms of one line; throws when the line has no block configuration. */
export async function loadPrepaidBlockPriceTermsForLine(
  conn: Conn,
  tenant: string,
  contractLineId: string,
): Promise<PrepaidBlockPriceTerms> {
  const terms = (await loadPrepaidBlockPriceTerms(conn, tenant, [contractLineId])).get(contractLineId);
  if (!terms) {
    throw new Error(`Contract line ${contractLineId} has no prepaid block configuration.`);
  }
  return terms;
}
