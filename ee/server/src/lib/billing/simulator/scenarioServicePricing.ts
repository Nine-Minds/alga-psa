import type { ScenarioLineService } from "@alga-psa/types";
import { baselineFixedRateCents, resolveScenarioUnitPricing } from "./scenarioUnitPricing";
import { hourlyCustomRate, usageCustomRate } from "./syntheticActivity";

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
    configuration_custom_rate: revision?.custom_rate === undefined
      ? service.configuration_custom_rate
      : revision.custom_rate,
    configuration: revision ? { ...configuration, ...revision.terms } : configuration,
  };
}

export function resolveScenarioHourlyPricing(
  service: ScenarioLineService,
  servicePeriodStart: string,
): ScenarioLineService {
  if (!service.hourly_catalog_prices) return service;
  return {
    ...service,
    default_rate: service.hourly_catalog_prices.find((price) => price.effective_date <= servicePeriodStart)?.rate ?? null,
  };
}

export function hasDatedScenarioServicePricing(service: ScenarioLineService): boolean {
  if (service.item_kind === "product") return false;
  const configuration = service.configuration;
  return (configuration.configuration_type === "Fixed" && service.unit_pricing != null) ||
    (configuration.configuration_type === "Hourly" && service.hourly_catalog_prices != null) ||
    (configuration.configuration_type === "Usage" &&
      (configuration.pricing_revisions != null || service.usage_catalog_prices != null));
}


/** Resolve the base rate for the covered periods on the invoice. An invoice can
 * cover multiple periods at different rates, or no eligible period for a line. */
export function resolveScenarioServiceRateDisplay(
  service: ScenarioLineService,
  currencyCode: string,
  servicePeriodStarts: readonly string[] | undefined,
): { rate: number | null; varies: boolean } {
  const dates = hasDatedScenarioServicePricing(service) ? servicePeriodStarts : undefined;
  const configuration = service.configuration;
  const rates = (dates ?? [undefined]).map((date) => {
    switch (configuration.configuration_type) {
      case "Fixed": {
        // Without covered periods the saved schedule is read at its display date.
        const at = date ?? service.unit_pricing?.display_date;
        const unit = at === undefined ? null : resolveScenarioUnitPricing(service, at, currencyCode);
        return unit ? unit.rateCents : baselineFixedRateCents(service) ?? service.default_rate;
      }
      case "Hourly": {
        const priced = date === undefined ? service : resolveScenarioHourlyPricing(service, date);
        return hourlyCustomRate(priced) ?? priced.default_rate;
      }
      case "Usage": {
        const priced = date === undefined ? service : resolveScenarioUsagePricing(service, date);
        const rate = usageCustomRate(priced) ?? priced.default_rate;
        // Usage compute rounds fractional overrides up to the billed minor unit.
        return rate === null ? null : Math.ceil(rate);
      }
      case "Bucket":
        return null;
    }
  });
  const first = rates[0] ?? null;
  const varies = rates.some((rate) => rate !== first);
  return { rate: varies ? null : first, varies };
}
