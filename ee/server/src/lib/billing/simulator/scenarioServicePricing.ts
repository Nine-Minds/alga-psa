import type { ScenarioFixedConfig, ScenarioLineService } from "@alga-psa/types";

/** The saved Fixed unit price and quantity for a covered service-period start. */
export function resolveScenarioFixedUnitPricing(
  configuration: ScenarioFixedConfig,
  currencyCode: string,
  servicePeriodStart: string,
): { quantity: number; rate: number | null } | null {
  const pricing = configuration.unit_pricing;
  const revision = pricing?.revisions.find((row) => row.effective_date <= servicePeriodStart);
  if (!pricing || !revision) return null;
  if (revision.price_policy === "override") return { quantity: revision.quantity, rate: revision.rate };
  if (pricing.currency_code !== currencyCode) return { quantity: revision.quantity, rate: null };
  const catalogPrice = pricing.catalog_prices.find((row) => row.effective_date <= servicePeriodStart);
  return {
    quantity: revision.quantity,
    rate: catalogPrice ? catalogPrice.rate : pricing.legacy_catalog_rate ?? null,
  };
}

export function setScenarioFixedRate(configuration: ScenarioFixedConfig, rate: number | null): void {
  configuration.base_rate = rate;
  // An inline edit applies to the whole projection. Retain the dated seat
  // counts and only replace the rate policy at each boundary.
  for (const revision of configuration.unit_pricing?.revisions ?? []) {
    revision.rate = rate;
    revision.price_policy = rate === null ? "catalog" : "override";
  }
}

export function resolveScenarioUsagePricing(
  service: ScenarioLineService,
  servicePeriodStart: string,
): ScenarioLineService {
  const configuration = service.configuration;
  if (configuration.configuration_type !== "Usage") return service;

  const revision = configuration.pricing_revisions?.find((row) => row.effective_date <= servicePeriodStart);
  return {
    ...service,
    default_rate: service.usage_catalog_prices
      ? service.usage_catalog_prices.find((price) => price.effective_date <= servicePeriodStart)?.rate ?? null
      : service.default_rate,
    custom_rate: revision?.custom_rate === undefined ? service.custom_rate : revision.custom_rate,
    configuration: revision ? { ...configuration, ...revision.terms } : configuration,
  };
}

export function hasDatedScenarioServicePricing(service: ScenarioLineService): boolean {
  if (service.item_kind === "product") return false;
  const configuration = service.configuration;
  return (configuration.configuration_type === "Fixed" && configuration.unit_pricing != null) ||
    (configuration.configuration_type === "Usage" &&
      (configuration.pricing_revisions != null || service.usage_catalog_prices != null));
}
