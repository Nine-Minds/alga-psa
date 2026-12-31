/**
 * The prepaid block price terms of a scenario line, in the shape the shared
 * resolver (`resolvePrepaidBlockPrice`) prices from. Pure: the ledger checks
 * every simulated issue with them and the charge source hands them to the
 * shared charge rules, so a simulated block costs what invoicing would charge
 * on the same date.
 */
import type {
  ContractScenario,
  ScenarioLine,
  ScenarioLineService,
  ScenarioPrepaidBlockConfig,
} from "@alga-psa/types";
import type { PrepaidBlockPriceTerms } from "@alga-psa/shared/billingClients/prepaidBlockPrice";
import { normalizeProvenance } from "@alga-psa/shared/billingClients/resolveFixedLineRate";

/** The service a line's blocks are sold as: the configured one, else the first hourly service. */
export function prepaidBlockSoldAsService(line: ScenarioLine): ScenarioLineService | undefined {
  const config = line.prepaid_block;
  if (!config) return undefined;
  return (
    line.services.find((service) => service.service_id === config.sold_as_service_id) ??
    line.services.find(
      (service) =>
        service.item_kind !== "product" && service.configuration.configuration_type === "Hourly",
    )
  );
}

export function scenarioPrepaidBlockPriceTerms(
  scenario: ContractScenario,
  line: ScenarioLine,
  config: ScenarioPrepaidBlockConfig,
  soldAs: ScenarioLineService,
): PrepaidBlockPriceTerms {
  return {
    contractLineId: line.key,
    blockMinutes: config.block_minutes,
    storedPrice: config.block_price,
    provenance: normalizeProvenance(config.block_price_provenance, config.block_price),
    soldAsServiceId: soldAs.service_id,
    soldAsDefaultRate: soldAs.legacy_default_rate ?? null,
    soldAsItemKind: soldAs.item_kind,
    legacyCatalogRateEligible: config.catalog?.legacy_catalog_rate_eligible ?? false,
    contractCurrency: scenario.currency_code,
    tenantDefaultCurrency: config.catalog?.tenant_default_currency ?? null,
    catalogPrices: config.catalog?.catalog_prices ?? [],
    // Line scoping is the resolver's: only a schedule on this line prices its blocks.
    schedules: scenario.pricing_schedules.map((schedule) => ({
      schedule_id: null,
      contract_line_id: schedule.contract_line_key ?? null,
      effective_date: schedule.effective_date,
      end_date: schedule.end_date,
      custom_rate: schedule.custom_rate,
    })),
  };
}
