/**
 * The simulator must bill an hourly line's minimum / round-up terms exactly as
 * the engine does: the LINE's value wins (an explicit 0 included), the
 * per-service configuration applies only when the line carries none. Before
 * the scenario line carried the two columns, the simulator saw the per-service
 * copy only, so a line edited to 0/0 still simulated 15/15 while the invoice
 * billed raw minutes.
 *
 * Pure: the scenario is built in memory and the tax ports are fakes.
 */

import { selectHourlyMemberIds } from "@alga-psa/shared/billingClients/contractLineServiceConfigPolicy";
import { describe, expect, it } from "vitest";
import type {
  ContractScenario,
  IBillingPeriod,
  ScenarioLine,
  ScenarioLineService,
  SimulationDiagnostic,
} from "@alga-psa/types";
import type {
  ChargeComputeTaxContext,
  HourlyServiceConfigEntry,
} from "@alga-psa/billing/lib/billing/compute";
import { computeTimeBasedCharges } from "@alga-psa/billing/lib/billing/compute";
import type { ResolvedBillingTiming } from "@alga-psa/billing/lib/billing/domain";
import { calculateNormalizedContractCharge } from "@alga-psa/billing/lib/billing/domain/calculateContractCharge";
import {
  ScenarioChargeSource,
  createScenarioRunState,
} from "@ee/lib/billing/simulator/scenarioChargeSource";
import { aggregateActivityAssumptions } from "@ee/lib/billing/simulator/activityAssumptions";
import { assumptionKey } from "@ee/lib/billing/simulator/syntheticActivity";
import { applyScenarioUsageRate } from "@ee/lib/billing/simulator/scenarioUnitPricing";

const SERVICE_ID = "svc-remote-support";
const LINE_KEY = "line-hourly";
/** 0.1 h of assumed demand = 6 billable minutes, under every minimum tested. */
const ASSUMED_HOURS = 0.1;
const HOURLY_RATE = 12_000;

const NO_TAX: ChargeComputeTaxContext = {
  getTaxInfoFromService: () => ({ taxRegion: null, isTaxable: false }),
  getLocationTaxRegionCode: () => null,
  getClientDefaultTaxRegionCode: () => null,
  isTaxExemptForProfile: () => false,
  calculateTax: () => ({ taxRate: 0, taxAmount: 0 }),
};

const TIMING: ResolvedBillingTiming = {
  duePosition: "arrears",
  servicePeriodStart: "2026-08-01",
  servicePeriodEnd: "2026-08-31",
  servicePeriodStartExclusive: "2026-08-01",
  servicePeriodEndExclusive: "2026-09-01",
  coverageRatio: 1,
};

const BILLING_PERIOD: IBillingPeriod = {
  tenant: "tenant-1",
  startDate: "2026-08-01",
  endDate: "2026-09-01",
};

function hourlyService(terms: {
  minimum: number;
  roundUp: number;
}): ScenarioLineService {
  return {
    configuration_id: "cfg-hourly",
    service_id: SERVICE_ID,
    service_name: "Remote support",
    quantity: 1,
    custom_rate: null,
    default_rate: HOURLY_RATE,
    legacy_default_rate: HOURLY_RATE,
    tax_rate_id: null,
    item_kind: "service",
    is_license: false,
    configuration: {
      configuration_type: "Hourly",
      hourly_rate: HOURLY_RATE,
      minimum_billable_time: terms.minimum,
      round_up_to_nearest: terms.roundUp,
      user_type_rates: [],
    },
  };
}

function scenarioLine(overrides: Partial<ScenarioLine>): ScenarioLine {
  return {
    key: LINE_KEY,
    origin_contract_line_id: LINE_KEY,
    contract_line_name: "Hourly services",
    contract_line_type: "Hourly",
    billing_frequency: "monthly",
    billing_timing: "arrears",
    cadence_owner: "client",
    custom_rate: null,
    enable_proration: false,
    location_id: null,
    enable_overtime: false,
    overtime_threshold: null,
    overtime_rate: null,
    services: [hourlyService({ minimum: 15, roundUp: 15 })],
    ...overrides,
  };
}

function scenarioFor(line: ScenarioLine): ContractScenario {
  return {
    scenario_id: "scenario-1",
    name: "Hourly terms",
    contract_id: "contract-1",
    is_system_managed_default: false,
    client_binding: {
      kind: "client",
      client_id: "client-1",
      client_name: "Emerald City",
    },
    invoice_schedule: {
      billing_cycle: "monthly",
      anchor: {
        day_of_month: 1,
        month_of_year: null,
        day_of_week: null,
        reference_date: null,
      },
    },
    billing_frequency: "monthly",
    contract_start_date: "2026-01-01",
    contract_end_date: null,
    currency_code: "USD",
    lines: [line],
    pricing_schedules: [],
    assumptions: {
      ...Object.fromEntries(line.services.map((service) => [
        assumptionKey(LINE_KEY, service.service_id), { flat: ASSUMED_HOURS },
      ])),
    },
    horizon: { start_date: "2026-08-01", period_count: 1 },
  };
}

/** The simulator's charge source for one invoice window of this line. */
function chargeSource(
  line: ScenarioLine,
  diagnostics: SimulationDiagnostic[] = [],
  periodIndex = 0,
  scenario: ContractScenario = scenarioFor(line),
) {
  return new ScenarioChargeSource({
    scenario,
    line,
    lineFacts: {
      tenantId: "tenant-1",
      clientId: "client-1",
      clientContractId: "contract-1",
      clientContractLineId: line.key,
      contractLineId: line.key,
      contractLineName: line.contract_line_name,
      contractLineType: line.contract_line_type,
      billingTiming: line.billing_timing,
      currencyCode: "USD",
      locationId: null,
      customRate: null,
      endDate: null,
      enableProration: false,
      isSystemManagedDefault: false,
    },
    client: { client_id: "client-1", is_tax_exempt: false },
    billingPeriod: BILLING_PERIOD,
    timings: { line: TIMING },
    periodIndex,
    taxPorts: NO_TAX,
    currencyCode: "USD",
    lineCycle: "monthly",
    diagnostics,
    run: createScenarioRunState(),
  });
}

/** The charge the simulator produces for one invoice window of this line. */
async function simulatedHourlyCharge(
  line: ScenarioLine,
  assumption = { flat: ASSUMED_HOURS } as ContractScenario["assumptions"][string],
) {
  const scenario = scenarioFor(line);
  scenario.assumptions[assumptionKey(LINE_KEY, SERVICE_ID)] = assumption;
  const supplied = await chargeSource(line, [], 0, scenario).hourly(TIMING, null);
  if (!supplied) throw new Error("the scenario produced no hourly charge");
  const result = calculateNormalizedContractCharge(
    supplied.facts,
    "simulate",
    supplied.taxContext,
  );
  if (result.kind !== "hourly") throw new Error("expected an hourly charge");
  return { facts: supplied.facts, charges: result.charges };
}

/**
 * The same window billed the way the engine bills it: `plan` is the
 * contract_lines row, serviceConfigMap the per-service rows.
 */
function engineHourlyCharge(
  lineTerms: { minimum: number | null; roundUp: number | null },
  serviceTerms: { minimum: number; roundUp: number },
) {
  const config: HourlyServiceConfigEntry = {
    config: {
      config_id: "cfg-hourly",
      hourly_rate: HOURLY_RATE,
      minimum_billable_time: serviceTerms.minimum,
      round_up_to_nearest: serviceTerms.roundUp,
    },
    userTypeRates: new Map<string, number>(),
  };
  const start = new Date("2026-08-01T00:00:00Z");
  return computeTimeBasedCharges(
    {
      billingPeriod: BILLING_PERIOD,
      clientContractLine: {
        client_contract_line_id: "ccl-1",
        contract_line_id: LINE_KEY,
        client_id: "client-1",
        contract_line_type: "Hourly",
      } as never,
      timing: TIMING,
      client: { client_id: "client-1", is_tax_exempt: false },
      plan: {
        minimum_billable_time: lineTerms.minimum,
        round_up_to_nearest: lineTerms.roundUp,
      },
      serviceConfigMap: new Map([[SERVICE_ID, config]]),
      timeEntries: [
        {
          entry_id: `sim-${LINE_KEY}-${SERVICE_ID}-0`,
          user_id: "simulated-user",
          user_type: null,
          start_time: start,
          end_time: new Date(start.getTime() + ASSUMED_HOURS * 3_600_000),
          service_id: SERVICE_ID,
          service_name: "Remote support",
          tax_rate_id: null,
          custom_rate: HOURLY_RATE,
          currency_rate: HOURLY_RATE,
          billable_duration: ASSUMED_HOURS * 60,
        },
      ],
      contractCurrency: "USD",
    },
    NO_TAX,
  ).charges;
}

/** What the terms decide: the billed time and the money. Identities differ by construction. */
const billedShape = (charges: Awaited<ReturnType<typeof simulatedHourlyCharge>>["charges"]) =>
  charges.map((charge) => ({
    duration: charge.duration,
    rate: charge.rate,
    total: charge.total,
    billedMinutes: charge.workItemSnapshot?.billedMinutes,
  }));

describe("simulated hourly minimum / rounding", () => {
  it.each([
    { lastEntry: 30, expectedMinutes: 243, billedLastEntry: 30 },
    { lastEntry: 30.25, expectedMinutes: 243.25, billedLastEntry: 45 },
  ])("prefills and rounds historical entries ending in $lastEntry minutes", async ({
    lastEntry, expectedMinutes, billedLastEntry,
  }) => {
    const line = scenarioLine({ minimum_billable_time: 0, round_up_to_nearest: 15 });
    const scenario = scenarioFor(line);
    const periods = [
      { start: "2026-05-01", endExclusive: "2026-06-01" },
      { start: "2026-06-01", endExclusive: "2026-07-01" },
      { start: "2026-07-01", endExclusive: "2026-08-01" },
    ];
    const input = {
      scenario,
      periods,
      timeRows: periods.flatMap(({ start }) =>
        [31, 31, 31, 30, 30, 30, 30, lastEntry].map((minutes) => ({
          contract_line_id: LINE_KEY,
          service_id: SERVICE_ID,
          entry_date: start,
          billable_duration: minutes,
        })),
      ),
      usageRows: [],
    };
    const key = assumptionKey(LINE_KEY, SERVICE_ID);
    const average = aggregateActivityAssumptions({ ...input, mode: "average" })[key];
    const { charges } = await simulatedHourlyCharge(line, average);
    expect(charges.map((charge) => charge.workItemSnapshot?.billedMinutes))
      .toEqual([45, 45, 45, 30, 30, 30, 30, billedLastEntry]);
    expect(average).toEqual({ flat: expectedMinutes / 60, entries_per_period: 8 });

    const replay = aggregateActivityAssumptions({ ...input, mode: "replay" })[key];
    expect(replay.overrides).toEqual({ 0: 0, 1: expectedMinutes / 60, 2: expectedMinutes / 60 });
  });

  it("bills 8.05 hours across four entries as 8.75 hours at 15-minute rounding", async () => {
    const line = scenarioLine({ minimum_billable_time: 0, round_up_to_nearest: 15 });
    const { charges } = await simulatedHourlyCharge(line, { flat: 8.05, entries_per_period: 4 });
    expect(charges.map((charge) => charge.workItemSnapshot?.billedMinutes)).toEqual([135, 135, 135, 120]);
  });

  it("prices every split entry at an edited contract rate", async () => {
    const service = hourlyService({ minimum: 15, roundUp: 15 });
    if (service.configuration.configuration_type === "Hourly") service.configuration.hourly_rate = 20_000;
    const { charges } = await simulatedHourlyCharge(
      scenarioLine({ minimum_billable_time: 0, round_up_to_nearest: 15, services: [service] }),
      { flat: 100 / 60, entries_per_period: 2 },
    );
    expect(charges.map((charge) => [charge.rate, charge.total])).toEqual([[20_000, 20_000], [20_000, 20_000]]);
  });

  it("applies minimums per nonempty split when the requested count exceeds worked minutes", async () => {
    const line = scenarioLine({ minimum_billable_time: 15, round_up_to_nearest: 0 });
    const { charges } = await simulatedHourlyCharge(line, { flat: 2.5 / 60, entries_per_period: 10 });
    expect(charges.map((charge) => charge.workItemSnapshot?.billedMinutes)).toEqual([15, 15]);
  });

  it("produces no hourly charge at zero assumed hours even with a minimum and entry count", async () => {
    const line = scenarioLine({ minimum_billable_time: 15 });
    await expect(simulatedHourlyCharge(line, { flat: 0, entries_per_period: 10 }))
      .rejects.toThrow("the scenario produced no hourly charge");
  });

  it("carries the line's own terms into the charge facts", async () => {
    const { facts } = await simulatedHourlyCharge(
      scenarioLine({ minimum_billable_time: 0, round_up_to_nearest: 0 }),
    );
    if (facts.kind !== "hourly") throw new Error("expected hourly facts");
    expect(facts.lineTerms).toEqual({
      minimumBillableTime: 0,
      roundUpToNearest: 0,
    });
  });

  it("bills raw minutes for a line set to 0/0 over services carrying 15/15", async () => {
    const line = scenarioLine({
      minimum_billable_time: 0,
      round_up_to_nearest: 0,
      services: [hourlyService({ minimum: 15, roundUp: 15 })],
    });
    const { charges } = await simulatedHourlyCharge(line);

    expect(charges).toHaveLength(1);
    expect(charges[0].workItemSnapshot?.billedMinutes).toBe(6);
    expect(charges[0].total).toBe(Math.round((6 / 60) * HOURLY_RATE));
    expect(billedShape(charges)).toEqual(
      billedShape(engineHourlyCharge({ minimum: 0, roundUp: 0 }, { minimum: 15, roundUp: 15 })),
    );
  });

  it("falls back to the per-service 30/10 when the line carries no terms", async () => {
    const line = scenarioLine({
      minimum_billable_time: null,
      round_up_to_nearest: null,
      services: [hourlyService({ minimum: 30, roundUp: 10 })],
    });
    const { charges } = await simulatedHourlyCharge(line);

    expect(charges).toHaveLength(1);
    expect(charges[0].workItemSnapshot?.billedMinutes).toBe(30);
    expect(charges[0].total).toBe(Math.round(0.5 * HOURLY_RATE));
    expect(billedShape(charges)).toEqual(
      billedShape(engineHourlyCharge({ minimum: null, roundUp: null }, { minimum: 30, roundUp: 10 })),
    );
  });
});

describe("hourly membership repair pricing", () => {
  it.each([
    { mixed: false, repaired: false, expected: [1370] },
    { mixed: false, repaired: true, expected: [1370] },
    { mixed: true, repaired: false, expected: [0] },
    { mixed: true, repaired: true, expected: [0, 1370] },
  ])("matches live charges with mixed=$mixed and repaired=$repaired", async ({ mixed, repaired, expected }) => {
    const configuredService = { ...hourlyService({ minimum: 0, roundUp: 0 }), service_id: "configured" };
    if (configuredService.configuration.configuration_type !== "Hourly") throw new Error("expected hourly config");
    configuredService.configuration.hourly_rate = 0;
    const orphanService = { ...hourlyService({ minimum: 0, roundUp: 0 }), service_id: "orphan" };
    if (orphanService.configuration.configuration_type !== "Hourly") throw new Error("expected hourly config");
    orphanService.configuration.hourly_rate = null;
    // The future rate and the snapshot display rate must both lose to the
    // published currency price at the actual covered period start.
    orphanService.hourly_catalog_prices = [
      { effective_date: "2026-09-01", rate: 22000 },
      { effective_date: "2026-07-01", rate: 13700 },
    ];
    const configured = [ ...(mixed ? [configuredService] : []), ...(repaired ? [orphanService] : []) ];
    const members = [ ...(mixed ? [configuredService] : []), orphanService ];
    const eligible = selectHourlyMemberIds(
      members.map((service) => service.service_id),
      configured.map((service) => ({ serviceId: service.service_id, baseConfig: service.configuration })),
    );
    const selected = members.filter((service) => eligible.includes(service.service_id));
    const terms = { minimum_billable_time: 0, round_up_to_nearest: 0 };
    const { charges } = await simulatedHourlyCharge(scenarioLine({ ...terms, services: selected }));
    const live = computeTimeBasedCharges({
      billingPeriod: BILLING_PERIOD,
      clientContractLine: {
        client_contract_line_id: LINE_KEY, contract_line_id: LINE_KEY,
        client_id: "client-1", contract_line_type: "Hourly",
      } as never,
      timing: TIMING,
      client: { client_id: "client-1", is_tax_exempt: false },
      plan: terms,
      serviceConfigMap: new Map(configured.map(({ service_id, configuration }) => [
        service_id,
        {
          config: {
            config_id: service_id,
            hourly_rate: configuration.configuration_type === "Hourly" ? configuration.hourly_rate : null,
            ...terms,
          },
          userTypeRates: new Map(),
        },
      ])),
      timeEntries: selected.map((service) => ({
        entry_id: service.service_id,
        user_id: "simulated-user",
        start_time: new Date("2026-08-01T00:00:00Z"),
        end_time: new Date("2026-08-01T00:06:00Z"),
        service_id: service.service_id,
        service_name: service.service_name,
        tax_rate_id: null,
        currency_rate: 13700,
        billable_duration: 6,
      })),
      contractCurrency: "CAD",
    }, NO_TAX).charges;
    expect(charges.map((charge) => charge.total)).toEqual(expected);
    expect(billedShape(charges)).toEqual(billedShape(live));
  });
});

it("resizes a usage pool beside an edited usage rate, and ignores an hourly activity shape", async () => {
  const usage = member("usage", SERVICE_ID, "Backup", 200);
  applyScenarioUsageRate(usage, 500);
  const line = scenarioLine({
    contract_line_type: "Usage",
    services: [usage],
    pools: [{
      pool_id: "pool-1",
      pool_name: "Included units",
      covers_all_services: false,
      total_minutes: 20,
      billing_period: "monthly",
      overage_rate: 900,
      allow_rollover: false,
      after_hours_multiplier: 3,
      business_hours_schedule_id: "hours",
      members: [{ service_id: SERVICE_ID, burn_multiplier: 1 }],
    }],
  });
  const scenario = scenarioFor(line);
  scenario.assumptions[assumptionKey(LINE_KEY, SERVICE_ID)] = {
    flat: 14,
    entries_per_period: 4,
    after_hours_percent: 100,
  };
  const source = chargeSource(line, [], 0, scenario);
  const [pool] = await source.pools();
  const state = await source.poolPeriodState(pool, TIMING);
  expect(state.periods[0]).toMatchObject({ minutesUsed: 14, overageMinutes: 0 });
  const supplied = await source.usage(TIMING, []);
  const { charges } = calculateNormalizedContractCharge(supplied!.facts, "simulate", supplied!.taxContext);
  expect(charges.map((charge) => [charge.rate, charge.total])).toEqual([[500, 7_000]]);
});

it("keeps assumed hourly work in one continuous block when it is split into entries", async () => {
  const line = scenarioLine({ services: [hourlyService({ minimum: 0, roundUp: 0 })] });
  const scenario = scenarioFor(line);
  const spans = async (entries?: number) => {
    scenario.assumptions[assumptionKey(LINE_KEY, SERVICE_ID)] = { flat: 12, entries_per_period: entries };
    const supplied = await chargeSource(line, [], 0, scenario).hourly(TIMING, null);
    return supplied!.facts.activity.map(({ start, end }) => [start, end]);
  };
  expect(await spans()).toEqual([["2026-08-01T00:00:00.000Z", "2026-08-01T12:00:00.000Z"]]);
  expect(await spans(3)).toEqual([
    ["2026-08-01T00:00:00.000Z", "2026-08-01T04:00:00.000Z"],
    ["2026-08-01T04:00:00.000Z", "2026-08-01T08:00:00.000Z"],
    ["2026-08-01T08:00:00.000Z", "2026-08-01T12:00:00.000Z"],
  ]);
});

/** A member with a rate, or with none anywhere when `rate` is null. */
function member(
  kind: "hourly" | "usage",
  serviceId: string,
  serviceName: string,
  rate: number | null,
): ScenarioLineService {
  return {
    ...hourlyService({ minimum: 15, roundUp: 15 }),
    configuration_id: `cfg-${serviceId}`,
    service_id: serviceId,
    service_name: serviceName,
    default_rate: rate,
    legacy_default_rate: rate,
    configuration:
      kind === "hourly"
        ? {
            configuration_type: "Hourly",
            hourly_rate: rate,
            minimum_billable_time: 15,
            round_up_to_nearest: 15,
            user_type_rates: [],
          }
        : {
            configuration_type: "Usage",
            base_rate: rate,
            unit_of_measure: "device",
            minimum_usage: null,
            enable_tiered_pricing: false,
            tiers: [],
          },
  };
}

/** Bills every period onto one diagnostics array, as a run does. */
async function billPeriods(kind: "hourly" | "usage", services: ScenarioLineService[]) {
  const line = scenarioLine({
    contract_line_type: kind === "hourly" ? "Hourly" : "Usage",
    services,
  });
  const scenario: ContractScenario = {
    ...scenarioFor(line),
    assumptions: Object.fromEntries(
      services.map((service) => [
        assumptionKey(LINE_KEY, service.service_id),
        { flat: kind === "hourly" ? ASSUMED_HOURS : 5 },
      ]),
    ),
  };
  const diagnostics: SimulationDiagnostic[] = [];
  const totals: number[] = [];
  for (const periodIndex of [0, 1, 2]) {
    const source = chargeSource(line, diagnostics, periodIndex, scenario);
    const supplied =
      kind === "hourly" ? await source.hourly(TIMING, null) : await source.usage(TIMING, []);
    const charges = supplied
      ? calculateNormalizedContractCharge(supplied.facts, "simulate", supplied.taxContext).charges
      : [];
    totals.push(charges.reduce((sum, charge) => sum + Number(charge.total), 0));
  }
  return { totals, diagnostics };
}

describe.each([
  {
    kind: "hourly",
    messageKey: "contractSimulator.diagnostics.missingHourlyRate",
    message: "Remote support has no USD hourly rate, so its hours are omitted. Add a catalog or service rate to include it.",
    pricedTotal: 3_000,
  },
  {
    kind: "usage",
    messageKey: "contractSimulator.diagnostics.missingUsageRate",
    message: "Remote support has no USD usage rate, so its activity is omitted. Add a catalog or service rate to include it.",
    pricedTotal: 60_000,
  },
] as const)("the missing $kind rate warning", ({ kind, messageKey, message, pricedTotal }) => {
  const warning = (serviceId: string) => ({
    severity: "warning",
    line_key: LINE_KEY,
    service_id: serviceId,
    service_name: "Remote support",
    message,
    message_key: messageKey,
    message_params: { serviceName: "Remote support", currencyCode: "USD" },
  });
  const unpriced = member(kind, "svc-unpriced", "Remote support", null);
  const priced = member(kind, "svc-priced", "Onsite support", HOURLY_RATE);

  it("is said once across several periods, and the service adds no charge", async () => {
    const { totals, diagnostics } = await billPeriods(kind, [unpriced]);
    expect(totals).toEqual([0, 0, 0]);
    expect(diagnostics).toEqual([warning("svc-unpriced")]);
  });

  it("is said for each of two services that share a name", async () => {
    const twin = member(kind, "svc-twin", "Remote support", null);
    const { diagnostics } = await billPeriods(kind, [unpriced, twin]);
    expect(diagnostics).toEqual([warning("svc-unpriced"), warning("svc-twin")]);
  });

  it("stays quiet for a priced service, whose total an unpriced sibling leaves alone", async () => {
    const alone = await billPeriods(kind, [priced]);
    expect(alone.totals).toEqual([pricedTotal, pricedTotal, pricedTotal]);
    expect(alone.diagnostics).toEqual([]);

    const mixed = await billPeriods(kind, [priced, unpriced]);
    expect(mixed.totals).toEqual(alone.totals);
    expect(mixed.diagnostics).toEqual([warning("svc-unpriced")]);
  });
});
