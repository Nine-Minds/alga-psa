/**
 * Synthetic activity expansion for the contract simulator: turns scenario
 * assumptions ("20 hrs/mo of remote support") into the activity rows the
 * shared pure compute layer expects, so assumed work is priced by exactly the
 * code that prices real approved time entries.
 */

import type {
  ISO8601String,
  ScenarioAssumption,
  ScenarioHourlyConfig,
  ScenarioLine,
  ScenarioLineService,
  ScenarioUsageConfig,
} from '@alga-psa/types';
import { toISODate, toPlainDate } from '@alga-psa/core';
import { resolveConfiguredHourlyRate } from '@alga-psa/billing/lib/billing/compute/hourlyTerms';
import type {
  HourlyServiceConfigEntry,
  TimeEntryComputeRow,
  UsageRecordComputeRow,
  UsageServiceConfigEntry,
} from '@alga-psa/billing/lib/billing/compute';

export function assumptionKey(lineKey: string, serviceId: string): string {
  return `${lineKey}:${serviceId}`;
}

/** Synthetic stable config id for a scenario line service. */
export function syntheticConfigId(lineKey: string, serviceId: string): string {
  return `${lineKey}:${serviceId}`;
}

/**
 * Resolves the assumed quantity (hours or units) for one line service in one
 * invoice period: the sparse per-period override wins over the flat value.
 */
export function resolveAssumedQuantity(
  assumptions: Record<string, ScenarioAssumption>,
  lineKey: string,
  serviceId: string,
  periodIndex: number,
): number {
  const assumption = assumptions[assumptionKey(lineKey, serviceId)];
  if (!assumption) {
    return 0;
  }
  return assumption.overrides?.[periodIndex] ?? assumption.flat;
}

/**
 * Even whole-minute entries, with spare whole minutes assigned first and
 * any fractional minute carried by the final entry. A count above the
 * available minutes never creates empty draws that could trigger minimums.
 */
export function splitAssumedMinutes(minutes: number, entries?: number): number[] {
  if (!(minutes > 0)) return [];
  if (entries === undefined) return [minutes];
  // Converting hours to minutes can leave a whole-minute value one floating-point step away.
  const nearest = Math.round(minutes);
  if (nearest > 0 && Math.abs(minutes - nearest) <= Number.EPSILON * nearest) {
    minutes = nearest;
  }
  const count = Math.min(entries, Math.max(1, Math.floor(minutes)));
  const whole = Math.floor(minutes);
  const base = Math.floor(whole / count);
  const remainder = whole % count;
  return Array.from({ length: count }, (_, index) =>
    base + Number(index < remainder) + (index === count - 1 ? minutes - whole : 0),
  );
}

export interface SyntheticTimeEntryInput {
  line: ScenarioLine;
  service: ScenarioLineService;
  periodIndex: number;
  assumedHours: number;
  entryIndex?: number;
  billableMinutes?: number;
  /** Covered service-period start ('YYYY-MM-DD' or midnight timestamp). */
  servicePeriodStart: ISO8601String;
  /**
   * Minutes of earlier entries in the same period. Entries run end to end, so
   * splitting activity into more entries does not move it all to midnight and
   * into the after-hours rate.
   */
  startOffsetMinutes?: number;
}

/**
 * One synthetic time entry anchored at the covered service period start.
 * Billable minutes come from the assumption. The span supplies billing-window eligibility. Rate resolution mirrors production time-entry pricing: the
 * entry custom_rate carries the contract's hourly config rate (or the
 * service-level custom rate), and currency_rate carries the
 * currency-resolved catalog rate as the fallback — the same precedence
 * computeTimeBasedCharges applies to real entries.
 */
export function buildSyntheticTimeEntry(
  input: SyntheticTimeEntryInput,
): TimeEntryComputeRow {
  const { line, service, periodIndex, assumedHours, servicePeriodStart } = input;
  if (!(assumedHours > 0)) {
    throw new Error(
      `Synthetic time entries require positive assumed hours; got ${assumedHours} ` +
        `for service ${service.service_id} on line ${line.key}`,
    );
  }
  const start = new Date(
    Date.parse(`${toISODate(toPlainDate(servicePeriodStart))}T00:00:00Z`) +
      (input.startOffsetMinutes ?? 0) * 60_000,
  );
  const end = new Date(start.getTime() + assumedHours * 3_600_000);

  return {
    entry_id: `sim-${line.key}-${service.service_id}-${periodIndex}` +
      (input.entryIndex === undefined ? "" : `-${input.entryIndex}`),
    user_id: 'simulated-user',
    user_type: null,
    start_time: start,
    end_time: end,
    service_id: service.service_id,
    service_name: service.service_name,
    tax_rate_id: service.tax_rate_id,
    custom_rate: hourlyCustomRate(service),
    currency_rate: service.default_rate,
    billable_duration: input.billableMinutes ?? assumedHours * 60,
  };
}

function hourlyServiceRates(service: ScenarioLineService) {
  return {
    hourly_rate: expectHourlyConfig(service).hourly_rate,
    custom_rate: service.configuration_custom_rate === undefined
      ? service.custom_rate
      : service.configuration_custom_rate,
  };
}

/**
 * Hourly service config map for computeTimeBasedCharges, built from scenario
 * configuration instead of contract_line_service_hourly_config rows.
 *
 * Minimums and rounding apply once per supplied entry.
 */
export function buildHourlyServiceConfigMap(
  line: ScenarioLine,
): Map<string, HourlyServiceConfigEntry> {
  const configMap = new Map<string, HourlyServiceConfigEntry>();

  for (const service of line.services) {
    if (service.configuration.configuration_type !== 'Hourly') {
      continue;
    }
    const hourly = service.configuration;
    configMap.set(service.service_id, {
      config: {
        config_id: syntheticConfigId(line.key, service.service_id),
        ...hourlyServiceRates(service),
        enable_after_hours_rate: hourly.enable_after_hours_rate,
        after_hours_multiplier: hourly.hourly_after_hours_multiplier,
        minimum_billable_time: hourly.minimum_billable_time ?? 0,
        round_up_to_nearest: hourly.round_up_to_nearest ?? 0,
      },
      userTypeRates: new Map(hourly.user_type_rates.map((rate) => [rate.user_type, rate.rate])),
    });
  }

  return configMap;
}

export function buildSyntheticUsageRecord(input: {
  line: ScenarioLine;
  service: ScenarioLineService;
  periodIndex: number;
  assumedQuantity: number;
}): UsageRecordComputeRow {
  const { line, service, periodIndex, assumedQuantity } = input;
  if (!(assumedQuantity > 0)) {
    throw new Error(
      `Synthetic usage records require a positive quantity; got ${assumedQuantity} ` +
        `for service ${service.service_id} on line ${line.key}`,
    );
  }
  expectUsageConfig(service);
  return {
    usage_id: `sim-${line.key}-${service.service_id}-${periodIndex}`,
    service_id: service.service_id,
    service_name: service.service_name,
    quantity: assumedQuantity,
    tax_rate_id: service.tax_rate_id,
    currency_rate: service.default_rate,
  };
}

export function buildUsageServiceConfigMap(
  line: ScenarioLine,
): Map<string, UsageServiceConfigEntry> {
  const configMap = new Map<string, UsageServiceConfigEntry>();
  for (const service of line.services) {
    if (service.configuration.configuration_type !== 'Usage') continue;
    const usage = service.configuration;
    configMap.set(service.service_id, {
      config: {
        config_id: syntheticConfigId(line.key, service.service_id),
        custom_rate: usageCustomRate(service),
        minimum_usage: usage.minimum_usage,
        enable_tiered_pricing: usage.enable_tiered_pricing,
      },
      rateTiers: usage.tiers,
    });
  }
  return configMap;
}

export function usageCustomRate(service: ScenarioLineService): number | null {
  const usage = expectUsageConfig(service);
  // Live billing uses the base configuration override. The typed base rate
  // remains available to draft/template scenarios that author amounts there.
  // Billing reads only the configuration's own override, so a snapshot that
  // states it (even as null) is authoritative over the service row.
  const rate = service.configuration_custom_rate !== undefined
    ? service.configuration_custom_rate
    : service.usage_catalog_prices ? service.custom_rate : service.custom_rate ?? usage.base_rate;
  // Live Usage treats a zero override as catalog inheritance.
  return rate || null;
}

export function setUsageCustomRate(service: ScenarioLineService, rate: number | null): void {
  const usage = expectUsageConfig(service);
  service.custom_rate = rate || null;
  service.configuration_custom_rate = rate || null;
  usage.base_rate = null;
  for (const revision of usage.pricing_revisions ?? []) {
    delete revision.custom_rate;
    delete revision.terms.base_rate;
  }
}

/** The contract rate synthetic hourly time bills at, by the engine's rule; null falls to the catalog. */
export function hourlyCustomRate(service: ScenarioLineService): number | null {
  return resolveConfiguredHourlyRate(hourlyServiceRates(service)) ?? null;
}

export function setHourlyCustomRate(service: ScenarioLineService, rate: number | null): void {
  expectHourlyConfig(service).hourly_rate = rate;
  if (rate === null) {
    // Lines clears the base configuration override along with the hourly rate.
    service.custom_rate = null;
    service.configuration_custom_rate = null;
  }
}

export function hasResolvableUsageRate(service: ScenarioLineService): boolean {
  const usage = expectUsageConfig(service);
  return (
    Boolean(usageCustomRate(service)) ||
    service.default_rate != null ||
    (usage.enable_tiered_pricing && usage.tiers.length > 0)
  );
}

/**
 * True when the service's assumed hours can be priced: computeTimeBasedCharges
 * fails fast on entries with no resolvable rate, so the simulator pre-checks
 * and surfaces a diagnostic instead of aborting the whole timeline.
 */
export function hasResolvableHourlyRate(service: ScenarioLineService): boolean {
  return hourlyCustomRate(service) != null || service.default_rate != null;
}

function expectHourlyConfig(service: ScenarioLineService): ScenarioHourlyConfig {
  if (service.configuration.configuration_type !== 'Hourly') {
    throw new Error(
      `Service ${service.service_id} is configured as ` +
        `${service.configuration.configuration_type}, not Hourly`,
    );
  }
  return service.configuration;
}

function expectUsageConfig(service: ScenarioLineService): ScenarioUsageConfig {
  if (service.configuration.configuration_type !== 'Usage') {
    throw new Error(
      `Service ${service.service_id} is configured as ` +
        `${service.configuration.configuration_type}, not Usage`,
    );
  }
  return service.configuration;
}
