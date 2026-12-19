/**
 * One resolver for the fixed/recurring rate decision.
 *
 * Historically the same decision was implemented five times (the billing engine
 * loader, the deferred-revenue report, the EE simulator, contractMonthlyValue,
 * and the server-side repository fork) and they drifted apart on null-schedule
 * handling, rounding, quantity fallback and config keying. This module is the
 * single pure implementation over already-loaded rows so every caller can agree.
 *
 * The precedence chains preserve the engine's existing semantics exactly. The
 * engine reads a schedule's latest effective row *before* deciding whether its
 * rate is null, so a null-rate latest schedule blocks older schedules rather
 * than falling through to them. We keep that deliberately (see plan §2.3).
 */

import logger from "@alga-psa/core/logger";
import {
  fixedMemberContributionCents,
  fixedRateBasisOf,
  legacyRecurringQuantity,
  type FixedRateBasis,
} from "./fixedMemberRate";

export type RateProvenance = "custom" | "inherited" | "unreviewed";

export type RateSource =
  | "pricing_schedule"
  | "line_override"
  | "derived"
  | "unit_revision"
  | "service_override"
  | "config_override"
  | "catalog"
  | "catalog_legacy";

/**
 * Scheduled unit-rate validity shared by invoicing and contract-impact preview.
 * A non-positive quantity contributes zero; otherwise the rate must be finite,
 * resolved, and non-negative. Zero is a valid unit rate.
 */
export function isScheduledUnitRateValid(
  quantity: number,
  rateCents: number | null,
): boolean {
  if (!(quantity > 0)) return true;
  return rateCents !== null && Number.isFinite(rateCents) && rateCents >= 0;
}

/** A provisional pricebook mirror cannot satisfy a positive unit obligation. */
export function isUnresolvedPriceBookUnitRate(
  quantity: number,
  rateCents: number | null,
  legacyCatalogRateEligible: boolean | undefined,
): boolean {
  return legacyCatalogRateEligible === false && !isScheduledUnitRateValid(quantity, rateCents);
}

export interface ResolvedRate {
  rateCents: number | null;
  source: RateSource | null;
  sourceId: string | null;
  provenance: RateProvenance;
  /**
   * What `rateCents` means (see fixedMemberRate.ts). Only a stored fixed-config
   * `base_rate` can be a `share`; every other source is a per-unit price. At
   * line level this is the basis of the line's `rateCents` (a line total is
   * reported as `share`: it is already the whole fee).
   */
  basis: FixedRateBasis;
  /** Governing unit-pricing revision, when one applied. */
  revisionId?: string | null;
  revisionVersion?: number | null;
  pricePolicy?: "override" | "catalog" | null;
  /** Catalog price that supplied a catalog-policy rate, when applicable. */
  catalogPriceId?: string | null;
  catalogEffectiveDate?: string | null;
}

export interface ContractLineRateRow {
  contract_line_id: string;
  custom_rate: number | string | null;
  rate_provenance?: RateProvenance | null;
}

export interface PlanServiceRateRow {
  service_id: string;
  config_id: string;
  quantity?: number | string | null;
  service_quantity?: number | string | null;
  configuration_quantity?: number | string | null;
  /** `contract_line_service_fixed_config.base_rate` (cents). */
  service_base_rate?: number | string | null;
  /** `contract_line_service_fixed_config.rate_provenance`. */
  base_rate_provenance?: RateProvenance | null;
  /** `contract_line_service_fixed_config.base_rate_basis`: share vs per-unit. */
  base_rate_basis?: string | null;
  /** `contract_line_service_configuration.custom_rate` (cents). */
  configuration_custom_rate?: number | string | null;
  /**
   * `contract_line_services.custom_rate` (cents): the legacy service-line
   * override. Consulted for products after the configuration override and
   * before the catalog price, mirroring the invoice engine's product chain.
   */
  service_line_custom_rate?: number | string | null;
  /** `service_catalog.default_rate` (cents, currency-untagged legacy). */
  default_rate?: number | string | null;
  /** Pricebook imports use default_rate only as a provisional mirror, not as legacy pricing. */
  legacy_catalog_rate_eligible?: boolean;
  pricing_basis?: string | null;
  /**
   * `service_catalog.item_kind`. `product` members never treat the wizard's
   * placeholder fixed `base_rate` as an override and may use the legacy
   * service-line override.
   */
  item_kind?: string | null;
  /** Contract hourly terms used by invoice pricing; cents in contract currency. */
  hourly_rate?: number | string | null;
  /** True when a usage configuration has configured tiers that own its price. */
  usage_tiered?: boolean | null;
  usage_tier_count?: number | null;
  /** Number of user-type overrides; hourly catalog fallback applies only to other types. */
  user_type_rate_count?: number | null;
  user_type_rates?: Array<{ userType: string; rateCents: number }>;
  usage_tiers?: Array<{ minQuantity: number; maxQuantity: number | null; rateCents: number }>;
}

export interface PricingScheduleRateRow {
  schedule_id?: string | null;
  contract_line_id?: string | null;
  effective_date: string | Date;
  end_date?: string | Date | null;
  custom_rate: number | string | null;
}

export interface UnitPricingRevisionRateRow {
  revision_id?: string | null;
  client_contract_id?: string | null;
  service_id: string;
  config_id: string;
  effective_period_start: string | Date;
  /** Effective member quantity. Older fixtures may omit it and use the stored configuration quantity. */
  quantity?: number | string | null;
  /** Null for a catalog-policy revision (inheritance carries no rate). */
  unit_rate_cents: number | string | null;
  /** `override` (explicit rate) or `catalog` (inherit the currency price). */
  price_policy?: string | null;
  version?: number | string | null;
  created_at?: string | Date | null;
}

export interface ServicePriceRateRow {
  price_id?: string | null;
  service_id: string;
  currency_code: string;
  rate: number | string;
  effective_date?: string | Date | null;
  /** `service_prices.created_at`; used only to break same-date ties. */
  created_at?: string | Date | null;
  /** Display order recorded by the published row; zero identifies that row's currency as primary. */
  display_order?: number | string | null;
  is_retired?: boolean | null;
}

export interface ResolveFixedLineRateInput {
  line: ContractLineRateRow;
  planServices: PlanServiceRateRow[];
  schedules: PricingScheduleRateRow[];
  revisions: UnitPricingRevisionRateRow[];
  catalogPrices: ServicePriceRateRow[];
  /** Covered period, `[start, end)`. Dates `YYYY-MM-DD`. */
  period: { start: string; end: string };
  currency: string;
  /** Tenant's default currency; gates the `catalog_legacy` fallback. */
  tenantDefaultCurrency?: string | null;
  /** Optional assignment scope for shared-template unit revisions. */
  clientContractId?: string | null;
}

export interface ResolveFixedLineRateResult {
  line: ResolvedRate;
  perService: Map<string, ResolvedRate>;
}

const PROVENANCE_VALUES: readonly RateProvenance[] = [
  "custom",
  "inherited",
  "unreviewed",
];

export function isRateProvenance(value: unknown): value is RateProvenance {
  return (
    typeof value === "string" &&
    (PROVENANCE_VALUES as readonly string[]).includes(value)
  );
}

/**
 * Treat a missing label as the migration's mechanical answer: a stored number
 * with no label is `unreviewed`; a null number is `inherited`. This keeps the
 * resolver correct for rows written before the provenance migration lands.
 */
export function normalizeProvenance(
  value: RateProvenance | null | undefined,
  rateCents: number | null,
): RateProvenance {
  if (isRateProvenance(value)) {
    return value;
  }
  return rateCents === null ? "inherited" : "unreviewed";
}

function toCents(value: number | string | null | undefined): number | null {
  if (value === null || value === undefined || value === "") {
    return null;
  }
  const parsed = typeof value === "string" ? parseFloat(value) : Number(value);
  return Number.isFinite(parsed) ? Math.round(parsed) : null;
}

/**
 * Normalise a pg `date` (materialised by node-postgres as a local-midnight JS
 * `Date`) or an already-`YYYY-MM-DD` string to its calendar date. Timestamps
 * are instants and must use `timestampCalendarDate` instead. This is the
 * one date-normalisation used by the pricing chain; callers that compare an
 * effective date must use it rather than `String(value).slice(0, 10)`, which
 * turns a `Date` into e.g. `"Thu Oct 01"` and never matches a calendar date.
 */
export function toCalendarDate(value: string | Date): string | null {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null;
    return `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, "0")}-${String(value.getDate()).padStart(2, "0")}`;
  }
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(String(value));
  return match ? match[1] : null;
}

function timestampCalendarDate(value: string | Date): string | null {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString().slice(0, 10);
  }
  return toCalendarDate(value);
}

function compareCalendarDates(a: string | null, b: string | null): number {
  if (a === null && b === null) return 0;
  if (a === null) return -1;
  if (b === null) return 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

function quantityOf(service: PlanServiceRateRow): number {
  const raw =
    service.configuration_quantity ?? service.service_quantity ?? service.quantity;
  const quantity = raw == null ? 1 : Number(raw);
  return Number.isFinite(quantity) ? quantity : 1;
}

function effectiveUnitPricingRevision(
  input: Pick<ResolveFixedLineRateInput, "period" | "revisions" | "clientContractId">,
  service: PlanServiceRateRow,
): UnitPricingRevisionRateRow | null {
  const scopeId = input.clientContractId ?? null;
  const applicable = input.revisions
    .filter((revision) => {
      const revScope = revision.client_contract_id ?? null;
      if (revScope !== null && (scopeId === null || revScope !== scopeId)) {
        return false;
      }
      return (
        revision.service_id === service.service_id &&
        revision.config_id === service.config_id &&
        compareCalendarDates(
          toCalendarDate(revision.effective_period_start),
          input.period.start,
        ) <= 0
      );
    })
    .sort((a, b) => {
      const byScope =
        Number((b.client_contract_id ?? null) !== null) -
        Number((a.client_contract_id ?? null) !== null);
      if (byScope !== 0) return byScope;
      const byDate = compareCalendarDates(
        toCalendarDate(b.effective_period_start),
        toCalendarDate(a.effective_period_start),
      );
      if (byDate !== 0) return byDate;
      const byVersion = Number(b.version ?? 1) - Number(a.version ?? 1);
      if (byVersion !== 0) return byVersion;
      return compareCalendarDates(
        timestampCalendarDate(b.created_at ?? ""),
        timestampCalendarDate(a.created_at ?? ""),
      );
    });
  return applicable[0] ?? null;
}

/**
 * Resolve the member quantity for a service period, including scheduled unit
 * revisions and the invoice legacy minimum for products without a revision.
 */
export function resolveEffectiveMemberQuantity(
  input: Pick<ResolveFixedLineRateInput, "period" | "revisions" | "clientContractId">,
  service: PlanServiceRateRow,
): number {
  const revision = effectiveUnitPricingRevision(input, service);
  if (revision?.quantity !== null && revision?.quantity !== undefined) {
    const quantity = Number(revision.quantity);
    return Number.isFinite(quantity) ? quantity : 1;
  }

  const rawQuantity =
    service.configuration_quantity ?? service.service_quantity ?? service.quantity;
  return service.item_kind === "product"
    ? legacyRecurringQuantity(rawQuantity)
    : quantityOf(service);
}

function eligibleLegacyDefaultRate(
  input: Pick<ResolveFixedLineRateInput, "period" | "currency" | "catalogPrices" | "tenantDefaultCurrency">,
  service: PlanServiceRateRow,
): number | null {
  if (service.legacy_catalog_rate_eligible === false) return null;
  if (!input.tenantDefaultCurrency || input.tenantDefaultCurrency !== input.currency) {
    return null;
  }
  const hasEffectiveCurrencyPrice =
    selectEffectiveServicePrice(
      input.catalogPrices,
      service.service_id,
      input.currency,
      input.period.start,
    ) !== null;
  const hasForeignPrimaryPrice = hasForeignPrimaryCurrencyPrice(
    input.catalogPrices,
    service.service_id,
    input.currency,
    input.period.start,
  );
  if (hasEffectiveCurrencyPrice || hasForeignPrimaryPrice) {
    return null;
  }
  return toCents(service.default_rate);
}

/** Member-level chain: first non-null wins. */
export function resolveMemberRate(
  input: Pick<
    ResolveFixedLineRateInput,
    "period" | "currency" | "revisions" | "catalogPrices" | "tenantDefaultCurrency" | "clientContractId"
  >,
  service: PlanServiceRateRow,
): ResolvedRate {
  const periodStart = input.period.start;

  // 1. Latest admitted unit-pricing revision, keyed on (service_id, config_id).
  const revision = effectiveUnitPricingRevision(input, service);
  if (revision) {
    const revisionIdentity = {
      revisionId: revision.revision_id ?? null,
      revisionVersion:
        revision.version === null || revision.version === undefined
          ? null
          : Number(revision.version),
    };
    // A catalog-policy revision fully replaces the baseline: it carries the
    // quantity and declares that the price follows the currency/period catalog.
    if (revision.price_policy === "catalog") {
      const catalogRate = selectEffectiveServicePrice(
        input.catalogPrices,
        service.service_id,
        input.currency,
        periodStart,
      );
      const rateCents = catalogRate
        ? catalogRate.rateCents
        : eligibleLegacyDefaultRate(input, service);
      return {
        rateCents,
        source: "unit_revision",
        sourceId: revision.revision_id ?? null,
        provenance: "inherited",
        basis: "per_unit",
        ...revisionIdentity,
        pricePolicy: "catalog",
        catalogPriceId: catalogRate?.price_id ?? null,
        catalogEffectiveDate: catalogRate?.effectiveDate ?? null,
      };
    }
    const rateCents = toCents(revision.unit_rate_cents);
    if (rateCents !== null) {
      return {
        rateCents,
        source: "unit_revision",
        sourceId: revision.revision_id ?? null,
        provenance: "custom",
        basis: "per_unit",
        ...revisionIdentity,
        pricePolicy: "override",
      };
    }
  }

  const isProduct = service.item_kind === "product";

  // 2. Per-service fixed-config snapshot, when the provenance says it governs.
  //    Products never read the wizard's placeholder fixed base_rate.
  if (!isProduct) {
    const baseRateCents = toCents(service.service_base_rate);
    const baseRateProvenance = normalizeProvenance(
      service.base_rate_provenance,
      baseRateCents,
    );
    if (
      baseRateCents !== null &&
      (baseRateProvenance === "custom" || baseRateProvenance === "unreviewed")
    ) {
      return {
        rateCents: baseRateCents,
        source: "service_override",
        sourceId: service.config_id,
        provenance: baseRateProvenance,
        basis: fixedRateBasisOf(service),
      };
    }
  }

  // 3. Per-configuration custom rate.
  const configRateCents = toCents(service.configuration_custom_rate);
  if (configRateCents !== null) {
    return {
      rateCents: configRateCents,
      source: "config_override",
      sourceId: service.config_id,
      provenance: "custom",
      basis: "per_unit",
    };
  }

  // 3b. Product legacy service-line override, before the catalog price.
  if (isProduct) {
    const serviceLineRateCents = toCents(service.service_line_custom_rate);
    if (serviceLineRateCents !== null) {
      return {
        rateCents: serviceLineRateCents,
        source: "service_override",
        sourceId: service.config_id,
        provenance: "custom",
        basis: "per_unit",
      };
    }
  }

  // 4. Effective catalog price in the contract's currency.
  const catalogPrice = selectEffectiveServicePrice(
    input.catalogPrices,
    service.service_id,
    input.currency,
    periodStart,
  );
  if (catalogPrice && catalogPrice.rateCents !== null) {
    return {
      rateCents: catalogPrice.rateCents,
      source: "catalog",
      sourceId: catalogPrice.price_id,
      provenance: "inherited",
      basis: "per_unit",
    };
  }

  // 5. Legacy `service_catalog.default_rate`, only for the tenant default
  //    currency and only when no `service_prices` row exists at all.
  const legacyRateCents = eligibleLegacyDefaultRate(input, service);
  if (legacyRateCents !== null) {
    // Transitional fallback made measurable: every hit is residue the
    // "retire service_catalog.default_rate" follow-up can shrink to zero.
    logger.warn(
      `[resolveFixedLineRate] catalog_legacy fallback used for service ${service.service_id} in ${input.currency}; migrate it to service_prices.`,
    );
    return {
      rateCents: legacyRateCents,
      source: "catalog_legacy",
      sourceId: service.service_id,
      provenance: "inherited",
      basis: "per_unit",
    };
  }

  return { rateCents: null, source: null, sourceId: null, provenance: "inherited", basis: "per_unit" };
}

/**
 * A resolved member's contribution to the line fee for one period. Callers that
 * value a member (rate review, monthly value) use this and never re-derive the
 * multiplication; the interpretation lives in fixedMemberRate.ts.
 */
export function memberContributionCents(
  resolved: Pick<ResolvedRate, "rateCents" | "basis">,
  service: PlanServiceRateRow,
): number | null {
  const quantity = quantityOf(service);
  if (resolved.basis === "per_unit" && quantity === 0) return 0;
  if (resolved.rateCents === null) return null;
  return fixedMemberContributionCents(resolved.rateCents, resolved.basis, quantity);
}

export interface EffectiveServicePrice {
  price_id: string | null;
  rateCents: number | null;
  effectiveDate: string | null;
  displayOrder: number | null;
}

/**
 * Order two candidate catalog-price rows for the same service + currency.
 * Newest effective date first; ties are broken explicitly so the winner never
 * depends on the input array order:
 *
 *  1. A row with no persisted `price_id` is an injected preview candidate — the
 *     rollout preview appends the proposed price without writing it. It is the
 *     caller's stated intent and must beat a persisted row at the same date, or
 *     the retained stale row can win the tie and the preview disagrees with
 *     what apply writes.
 *  2. Then the later `created_at`.
 *  3. Then the `price_id` string, a total, order-independent fallback.
 */
function compareServicePriceCandidates(
  a: ServicePriceRateRow,
  b: ServicePriceRateRow,
): number {
  const byDate = compareCalendarDates(
    toCalendarDate(b.effective_date ?? "1970-01-01"),
    toCalendarDate(a.effective_date ?? "1970-01-01"),
  );
  if (byDate !== 0) return byDate;

  const aInjected = (a.price_id ?? null) === null;
  const bInjected = (b.price_id ?? null) === null;
  if (aInjected !== bInjected) return aInjected ? -1 : 1;

  const byCreated = compareCalendarDates(
    timestampCalendarDate(b.created_at ?? ""),
    timestampCalendarDate(a.created_at ?? ""),
  );
  if (byCreated !== 0) return byCreated;

  const aId = a.price_id ?? "";
  const bId = b.price_id ?? "";
  return aId < bId ? -1 : aId > bId ? 1 : 0;
}

/**
 * Latest `service_prices` row effective at `asOf` for one service + currency.
 * Shared with the SQL join helper so the resolver and the engine cannot pick
 * different rows once a service carries more than one effective-dated price.
 */
export function selectEffectiveServicePrice(
  prices: ServicePriceRateRow[],
  serviceId: string,
  currency: string,
  asOf: string,
): EffectiveServicePrice | null {
  const admitted = prices
    .filter((price) => {
      if (price.service_id !== serviceId) return false;
      if (price.currency_code !== currency) return false;
      const effectiveDate = toCalendarDate(price.effective_date ?? "1970-01-01");
      return compareCalendarDates(effectiveDate, asOf) <= 0;
    })
    .sort(compareServicePriceCandidates);
  if (admitted.length === 0) {
    return null;
  }
  const winner = admitted[0];
  if (winner.is_retired) {
    return {
      price_id: winner.price_id ?? null,
      rateCents: null,
      effectiveDate: toCalendarDate(winner.effective_date ?? "1970-01-01"),
      displayOrder: winner.display_order == null ? null : Number(winner.display_order),
    };
  }
  return {
    price_id: winner.price_id ?? null,
    rateCents: toCents(winner.rate),
    effectiveDate: toCalendarDate(winner.effective_date ?? "1970-01-01"),
    displayOrder:
      winner.display_order == null ? null : Number(winner.display_order),
  };
}

function hasForeignPrimaryCurrencyPrice(
  prices: ServicePriceRateRow[],
  serviceId: string,
  currency: string,
  asOf: string,
): boolean {
  const currencies = new Set(
    prices
      .filter((price) => price.service_id === serviceId && price.currency_code !== currency)
      .map((price) => price.currency_code),
  );
  for (const candidateCurrency of currencies) {
    const effective = selectEffectiveServicePrice(
      prices,
      serviceId,
      candidateCurrency,
      asOf,
    );
    if (effective?.displayOrder === 0) return true;
  }
  return false;
}

export function isActivePricingSchedule(
  schedule: PricingScheduleRateRow,
  period: { start: string; end: string },
): boolean {
  const effectiveDate = toCalendarDate(schedule.effective_date);
  if (effectiveDate === null) return false;
  // [start, end): a schedule starting at/after period end does not apply.
  if (compareCalendarDates(effectiveDate, period.end) >= 0) return false;
  const endDate = toCalendarDate(schedule.end_date ?? "");
  // Exact engine parity (`billingEngine.ts` schedule lookup): the engine keeps
  // a schedule when `end_date IS NULL OR end_date > servicePeriodStartExclusive`,
  // where `servicePeriodStartExclusive` is the inclusive period start. An end
  // date equal to the period start is therefore excluded, not included.
  return endDate === null || compareCalendarDates(endDate, period.start) > 0;
}

/** Pick the active schedule: line-scoped rows preferred, then newest. */
export function selectActivePricingSchedule(
  schedules: PricingScheduleRateRow[],
  lineId: string,
  period: { start: string; end: string },
): PricingScheduleRateRow | null {
  const applicable = schedules
    .filter((schedule) => {
      const scope = schedule.contract_line_id ?? null;
      if (scope !== null && scope !== lineId) return false;
      return isActivePricingSchedule(schedule, period);
    })
    .sort((a, b) => {
      const byScope =
        Number((b.contract_line_id ?? null) !== null) -
        Number((a.contract_line_id ?? null) !== null);
      if (byScope !== 0) return byScope;
      return compareCalendarDates(
        toCalendarDate(b.effective_date),
        toCalendarDate(a.effective_date),
      );
    });
  return applicable[0] ?? null;
}

export function resolveFixedLineRate(
  input: ResolveFixedLineRateInput,
): ResolveFixedLineRateResult {
  const perService = new Map<string, ResolvedRate>();
  for (const service of input.planServices) {
    perService.set(service.config_id, resolveMemberRate(input, service));
  }

  // Line chain, first non-null wins.
  const activeSchedule = selectActivePricingSchedule(
    input.schedules,
    input.line.contract_line_id,
    input.period,
  );
  if (activeSchedule && activeSchedule.custom_rate !== null && activeSchedule.custom_rate !== undefined) {
    const rateCents = toCents(activeSchedule.custom_rate);
    if (rateCents !== null) {
      return {
        line: {
          rateCents,
          source: "pricing_schedule",
          sourceId: activeSchedule.schedule_id ?? null,
          provenance: "custom",
          basis: "share",
        },
        perService,
      };
    }
  }

  const lineRateCents = toCents(input.line.custom_rate);
  const lineProvenance = normalizeProvenance(
    input.line.rate_provenance,
    lineRateCents,
  );
  if (
    lineRateCents !== null &&
    (lineProvenance === "custom" || lineProvenance === "unreviewed")
  ) {
    return {
      line: {
        rateCents: lineRateCents,
        source: "line_override",
        sourceId: input.line.contract_line_id,
        provenance: lineProvenance,
        basis: "share",
      },
      perService,
    };
  }

  // inherited: derive the line total from its members.
  let derived = 0;
  let hasMemberRate = false;
  for (const service of input.planServices) {
    const member = perService.get(service.config_id);
    const effectiveService = {
      ...service,
      configuration_quantity: resolveEffectiveMemberQuantity(input, service),
    };
    const contribution = member
      ? memberContributionCents(member, effectiveService)
      : null;
    if (contribution === null) continue;
    derived += contribution;
    hasMemberRate = true;
  }

  return {
    line: {
      rateCents: hasMemberRate ? Math.round(derived) : null,
      source: hasMemberRate ? "derived" : null,
      sourceId: null,
      provenance: "inherited",
      basis: "share",
    },
    perService,
  };
}

export interface ResolveClonedRateInput {
  explicitRate?: number | null;
  templateRate?: number | null;
  templateProvenance?: RateProvenance | null;
  templateBaseRate?: number | null;
}

export interface ResolvedClonedRate {
  rateCents: number | null;
  provenance: RateProvenance;
}

/**
 * Clone-time rate decision, expressed once for all three clone sites and the
 * wizard. A template rate is a snapshot *source*; the catalog stays the live
 * authority for `inherited` lines. See the doctrine at
 * `contractLineRepository.ts:315-317`.
 */
export function resolveClonedRate(
  input: ResolveClonedRateInput,
): ResolvedClonedRate {
  const explicit = toCents(input.explicitRate);
  if (explicit !== null) {
    return { rateCents: explicit, provenance: "custom" };
  }

  const templateRate = toCents(input.templateRate);
  const templateBaseRate = toCents(input.templateBaseRate);
  const snapshotRate = templateRate ?? templateBaseRate ?? null;
  const provenance = normalizeProvenance(
    input.templateProvenance,
    snapshotRate,
  );

  if (provenance === "inherited" || snapshotRate === null) {
    return { rateCents: null, provenance: "inherited" };
  }
  return { rateCents: snapshotRate, provenance };
}
