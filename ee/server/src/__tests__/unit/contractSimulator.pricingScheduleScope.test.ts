/**
 * Pricing-schedule scope inside the simulator. DB-free: ScenarioChargeSource is
 * a pure adapter over a ContractScenario.
 *
 * The rule under test is the engine's (billingEngine.ts and the shared
 * selectActivePricingSchedule): a schedule scoped to a line prices THAT line
 * only and wins over contract-wide rows; a contract-wide row prices every fixed
 * line; newest effective date first; a null rate on the winning row blocks
 * older rows.
 */
import { describe, expect, it } from "vitest";
import type {
  ContractScenario,
  ScenarioLine,
  ScenarioPricingSchedule,
} from "@alga-psa/types";
import type { ResolvedBillingTiming } from "@alga-psa/billing/lib/billing/domain";
import {
  ScenarioChargeSource,
  createScenarioRunState,
} from "@ee/lib/billing/simulator/scenarioChargeSource";

const TENANT = "11111111-1111-1111-1111-111111111111";

function fixedService(serviceId: string, baseRate: number | null) {
  return {
    service_id: serviceId,
    service_name: `Service ${serviceId}`,
    quantity: 1,
    custom_rate: null,
    default_rate: baseRate,
    tax_rate_id: null,
    item_kind: "service" as const,
    is_license: false,
    configuration: {
      configuration_type: "Fixed" as const,
      base_rate: baseRate,
      base_rate_basis: "share" as const,
    },
  };
}

function fixedLine(
  key: string,
  customRate: number | null,
  services: ScenarioLine["services"],
): ScenarioLine {
  return {
    key,
    origin_contract_line_id: key,
    contract_line_name: `Line ${key}`,
    contract_line_type: "Fixed",
    billing_frequency: "monthly",
    billing_timing: "advance",
    cadence_owner: "contract",
    custom_rate: customRate,
    enable_proration: false,
    location_id: null,
    enable_overtime: false,
    overtime_threshold: null,
    overtime_rate: null,
    services,
  };
}

function scenarioWith(
  lines: ScenarioLine[],
  schedules: ScenarioPricingSchedule[],
): ContractScenario {
  return {
    scenario_id: "scenario-1",
    name: "Scope scenario",
    contract_id: "contract-1",
    is_system_managed_default: false,
    client_binding: {
      kind: "client",
      client_id: "client-1",
      client_name: "Acme",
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
    contract_start_date: "2026-11-01T00:00:00Z",
    contract_end_date: null,
    currency_code: "USD",
    lines,
    pricing_schedules: schedules,
    assumptions: {},
    horizon: { start_date: "2026-11-01T00:00:00Z", period_count: 3 },
  };
}

function timingFor(start: string, endExclusive: string): ResolvedBillingTiming {
  return {
    duePosition: "advance",
    servicePeriodStart: start,
    servicePeriodEnd: endExclusive,
    servicePeriodStartExclusive: start,
    servicePeriodEndExclusive: endExclusive,
    coverageRatio: 1,
  };
}

const TAX_PORTS = {
  getTaxInfoFromService: () => ({ taxRegion: null, taxRateId: null }),
} as never;

/** The effective rate the simulator would price `line` at for one period. */
async function simulatedFixedFacts(
  scenario: ContractScenario,
  line: ScenarioLine,
  timing: ResolvedBillingTiming,
) {
  const source = new ScenarioChargeSource({
    scenario,
    line,
    lineFacts: {
      tenantId: TENANT,
      clientId: "client-1",
      clientContractId: scenario.contract_id,
      clientContractLineId: line.key,
      contractLineId: line.key,
      contractName: scenario.name,
      contractLineName: line.contract_line_name,
      contractLineType: line.contract_line_type,
      billingTiming: line.billing_timing,
      currencyCode: scenario.currency_code,
      customRate: line.custom_rate,
      endDate: null,
      enableProration: line.enable_proration,
    },
    client: { client_id: "client-1" },
    billingPeriod: {
      tenant: TENANT,
      startDate: timing.servicePeriodStartExclusive,
      endDate: timing.servicePeriodEndExclusive,
    },
    timings: { recurring: timing },
    periodIndex: 0,
    taxPorts: TAX_PORTS,
    currencyCode: scenario.currency_code,
    lineCycle: "monthly",
    diagnostics: [],
    run: createScenarioRunState(),
  });
  const supplied = await source.fixed(timing);
  return supplied!.facts;
}

describe("simulator pricing-schedule scope", () => {
  const scopedLine = fixedLine("line-scoped", 50000, [
    fixedService("svc-1", 50000),
  ]);
  const otherLine = fixedLine("line-other", 10000, [
    fixedService("svc-2", 10000),
  ]);
  // A contract-wide 200.00 and, overlapping it, a 900.00 scoped to the first
  // line — the shape the operator's contract carries.
  const schedules: ScenarioPricingSchedule[] = [
    {
      effective_date: "2026-11-01T00:00:00Z",
      end_date: null,
      custom_rate: 90000,
      contract_line_key: "line-scoped",
    },
    {
      effective_date: "2026-11-23T00:00:00Z",
      end_date: "2027-01-01T00:00:00Z",
      custom_rate: 20000,
      contract_line_key: null,
    },
  ];
  const scenario = scenarioWith([scopedLine, otherLine], schedules);
  const november = timingFor("2026-11-01", "2026-12-01");
  const january = timingFor("2027-01-01", "2027-02-01");

  it("prices a scoped schedule on its own line only, even against a newer contract-wide row", async () => {
    const scoped = await simulatedFixedFacts(scenario, scopedLine, november);
    const other = await simulatedFixedFacts(scenario, otherLine, november);

    expect(scoped).toMatchObject({
      effectiveCustomRate: 90000,
      customRateSource: "pricing_schedule",
    });
    // Before the scope was carried, the newer contract-wide 200.00 won here too.
    expect(other).toMatchObject({
      effectiveCustomRate: 20000,
      customRateSource: "pricing_schedule",
    });
  });

  it("drops back to each line's own rate once the schedules no longer overlap", async () => {
    // The contract-wide row ended 2027-01-01; the scoped row never ends.
    const scoped = await simulatedFixedFacts(scenario, scopedLine, january);
    const other = await simulatedFixedFacts(scenario, otherLine, january);

    expect(scoped).toMatchObject({
      effectiveCustomRate: 90000,
      customRateSource: "pricing_schedule",
    });
    expect(other).toMatchObject({
      effectiveCustomRate: 10000,
      customRateSource: "assignment",
    });
  });

  it("lets a null-rate scoped row block an older scoped row on that line only", async () => {
    const blocked = scenarioWith([scopedLine, otherLine], [
      ...schedules,
      {
        effective_date: "2026-11-10T00:00:00Z",
        end_date: null,
        custom_rate: null,
        contract_line_key: "line-scoped",
      },
    ]);

    expect(await simulatedFixedFacts(blocked, scopedLine, november)).toMatchObject({
      effectiveCustomRate: 50000,
      customRateSource: "assignment",
    });
    // The other line still takes the contract-wide rate.
    expect(await simulatedFixedFacts(blocked, otherLine, november)).toMatchObject({
      effectiveCustomRate: 20000,
      customRateSource: "pricing_schedule",
    });
  });
});
