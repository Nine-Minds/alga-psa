/**
 * The unit-pricing terms a scenario service bills for one service period. Pure
 * (the scenario editor uses it too). Selection and rate rules are the shared
 * ones the billing engine applies; this file only adds the what-if precedence:
 * a rate or quantity the user edited replaces that term in every saved
 * revision, and the other term keeps following the saved schedule.
 */
import type { ScenarioLineService } from "@alga-psa/types";
import {
  selectEffectiveRecurringUnitPricing,
  toRecurringUnitRevisionCandidate,
} from "@alga-psa/shared/billingClients/recurringUnitPricing";
import {
  isScheduledUnitRateValid,
  resolveMemberRate,
  selectEffectiveServicePrice,
} from "@alga-psa/shared/billingClients/resolveFixedLineRate";

export interface ScenarioEffectiveUnitPricing {
  quantity: number;
  /** Per unit, minor units; null when nothing prices the period. */
  rateCents: number | null;
  pricePolicy: "override" | "catalog";
  revisionId: string;
  version: number;
  effectivePeriodStart: string;
}

export function isUnitPricingResolved(pricing: ScenarioEffectiveUnitPricing): boolean {
  return isScheduledUnitRateValid(pricing.quantity, pricing.rateCents);
}

/**
 * The rate a Fixed service bills at when no saved revision applies, in the
 * order real billing picks it. Only a per-unit service is priced by its own
 * custom rate; a bundle never reads it, and neither reads the service row's.
 */
export function baselineFixedRateCents(service: ScenarioLineService): number | null {
  const config = service.configuration;
  if (config.configuration_type !== "Fixed") return null;
  const customRate = config.pricing_basis === "unit" ? service.configuration_custom_rate : null;
  return config.base_rate ?? customRate ?? service.default_rate;
}

/**
 * The stored rate a usage service bills at, as real billing reads it: only the
 * configuration's custom rate, and only above zero. Null means the catalog price.
 */
export function scenarioUsageRateCents(service: ScenarioLineService): number | null {
  const rate = service.configuration_custom_rate;
  return rate != null && rate > 0 ? rate : null;
}

/**
 * A what-if usage rate, stored where billing reads it. Null returns the service
 * to the catalog price, and so does 0.
 */
export function applyScenarioUsageRate(service: ScenarioLineService, cents: number | null): void {
  service.configuration_custom_rate = cents;
  service.custom_rate = cents;
}

/** Null when no saved revision covers `boundary`: the baseline fields apply. */
export function resolveScenarioUnitPricing(
  service: ScenarioLineService,
  boundary: string,
  currency: string,
): ScenarioEffectiveUnitPricing | null {
  const pricing = service.unit_pricing;
  if (!pricing) return null;
  const config = service.configuration;
  const isProduct = service.item_kind === "product";
  // The user may have changed the billing method in the scenario.
  if (config.configuration_type !== "Fixed") return null;
  if (!isProduct && config.pricing_basis !== "unit") return null;

  const userRate = isProduct
    ? (service.configuration_custom_rate ?? service.custom_rate)
    : config.base_rate;
  const revisions = pricing.rate_edited
    ? pricing.revisions.map((revision) => ({
        ...revision,
        // A cleared rate means "use the catalog price".
        price_policy: userRate == null ? ("catalog" as const) : ("override" as const),
        unit_rate_cents: userRate,
      }))
    : pricing.revisions;

  const selected = selectEffectiveRecurringUnitPricing({
    boundary,
    baseline: { quantity: service.quantity, unitRateCents: null },
    revisions: revisions.map(toRecurringUnitRevisionCandidate),
    clientContractId: pricing.client_contract_id,
  });
  if (
    selected.source !== "revision" ||
    selected.revisionId === null ||
    selected.version === null ||
    selected.effectivePeriodStart === null
  ) {
    return null;
  }

  let rateCents: number | null;
  if (isProduct) {
    // Products take an explicit override or the currency catalog price.
    rateCents =
      selected.pricePolicy === "override"
        ? selected.unitRateCents
        : (selectEffectiveServicePrice(pricing.catalog_prices, service.service_id, currency, boundary)
            ?.rateCents ?? null);
  } else {
    rateCents = resolveMemberRate(
      {
        period: { start: boundary, end: boundary },
        currency,
        revisions,
        catalogPrices: pricing.catalog_prices,
        tenantDefaultCurrency: pricing.tenant_default_currency,
        clientContractId: pricing.client_contract_id,
      },
      {
        service_id: service.service_id,
        config_id: service.configuration_id as string,
        service_base_rate: config.base_rate,
        base_rate_basis: config.base_rate_basis,
        configuration_custom_rate: service.configuration_custom_rate,
        service_line_custom_rate: service.service_custom_rate,
        default_rate: service.legacy_default_rate,
        legacy_catalog_rate_eligible: pricing.legacy_catalog_rate_eligible,
        pricing_basis: "unit",
      },
    ).rateCents;
  }

  return {
    quantity: pricing.quantity_edited ? service.quantity : selected.quantity,
    rateCents,
    pricePolicy: selected.pricePolicy,
    revisionId: selected.revisionId,
    version: selected.version,
    effectivePeriodStart: selected.effectivePeriodStart,
  };
}
