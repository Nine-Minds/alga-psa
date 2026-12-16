/**
 * "The schedule is in force and changed nothing" notes. DB-free: the note
 * builder is a pure function over the resolved facts and the calculation.
 *
 * A pricing schedule replaces a fixed fee and cannot create one, so on a
 * product-only line, a per-unit line or a line with no service the simulated
 * total is the same with or without it — which reads as the simulator ignoring
 * the schedule unless it says why.
 */
import { describe, expect, it } from "vitest";
import type { ContractScenario, ScenarioLine } from "@alga-psa/types";
import type {
  ContractBillingCalculationResult,
  ResolvedChargeTaxPolicy,
  UnpricedContractBillingObligation,
} from "@alga-psa/billing/lib/billing/domain";
import { inertPricingScheduleNotes } from "@ee/lib/billing/simulator/inertPricingScheduleNotes";

const TENANT = "11111111-1111-1111-1111-111111111111";

function line(key: string, services: ScenarioLine["services"]): ScenarioLine {
  return {
    key,
    origin_contract_line_id: key,
    contract_line_name: `Line ${key}`,
    contract_line_type: "Fixed",
    billing_frequency: "monthly",
    billing_timing: "advance",
    cadence_owner: "contract",
    custom_rate: null,
    enable_proration: false,
    location_id: null,
    enable_overtime: false,
    overtime_threshold: null,
    overtime_rate: null,
    services,
  };
}

function productService(serviceId: string): ScenarioLine["services"][number] {
  return {
    service_id: serviceId,
    service_name: "Managed appliance",
    quantity: 1,
    custom_rate: 200,
    default_rate: 200,
    tax_rate_id: null,
    item_kind: "product",
    is_license: false,
    configuration: {
      configuration_type: "Fixed",
      base_rate: null,
      base_rate_basis: "share",
    },
  };
}

function scenarioWith(lines: ScenarioLine[]): ContractScenario {
  return {
    scenario_id: "scenario-1",
    name: "Inert schedule scenario",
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
    pricing_schedules: [
      {
        effective_date: "2026-11-01T00:00:00Z",
        end_date: null,
        custom_rate: 20000,
        contract_line_key: null,
      },
    ],
    assumptions: {},
    horizon: { start_date: "2026-11-01T00:00:00Z", period_count: 1 },
  };
}

/** A fixed obligation whose rate came from the schedule, as the source resolves it. */
function scheduledFixedObligation(
  scenarioLine: ScenarioLine,
  services: Array<{ pricingBasis?: string | null }> = [],
): UnpricedContractBillingObligation {
  return {
    obligationId: "fixed:1",
    tenantId: TENANT,
    contractLineId: scenarioLine.key,
    chargeFamily: "fixed",
    taxContextKey: "fixed:1",
    facts: {
      kind: "fixed",
      line: {
        tenantId: TENANT,
        clientId: "client-1",
        clientContractLineId: scenarioLine.key,
        contractLineId: scenarioLine.key,
        contractLineName: scenarioLine.contract_line_name,
        currencyCode: "USD",
      },
      client: { clientId: "client-1" },
      contractLine: { type: "Fixed", customRate: null },
      effectiveCustomRate: 20000,
      customRateSource: "pricing_schedule",
      services,
      fallbackService: null,
    },
  } as unknown as UnpricedContractBillingObligation;
}

const EMPTY_CALCULATION: ContractBillingCalculationResult = {
  schemaVersion: 1,
  calculationId: "calc-1",
  mode: "simulate",
  currencyCode: "USD",
  invoiceWindow: { start: "2026-11-01", endExclusive: "2026-12-01" },
  lines: [],
  discounts: [],
  adjustments: [],
  subtotal: 0,
  taxTotal: 0,
  total: 0,
  diagnostics: [],
  sourceCharges: [],
};

function notesFor(
  scenario: ContractScenario,
  obligations: UnpricedContractBillingObligation[],
  calculation: ContractBillingCalculationResult = EMPTY_CALCULATION,
) {
  return inertPricingScheduleNotes({
    scenario,
    period: {
      window: {
        index: 0,
        startDate: "2026-11-01",
        endDateExclusive: "2026-12-01",
      } as never,
      obligations,
      taxContexts: {} as Record<string, ResolvedChargeTaxPolicy>,
    },
    calculation,
    currencyCode: "USD",
  });
}

describe("simulator notes for a schedule that prices nothing", () => {
  it("says the schedule had no fixed fee to replace on a product-only line", async () => {
    const productLine = line("line-products", [productService("prod-1")]);
    const scenario = scenarioWith([productLine]);

    // Products are billed by their own family, so the fixed facts carry no
    // bundle member for a fee the schedule could replace.
    const notes = notesFor(scenario, [scheduledFixedObligation(productLine)]);

    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({
      severity: "info",
      message_key: "contractSimulator.diagnostics.scheduleWithoutFixedFee",
      line_key: "line-products",
      message_params: { rateCents: 20000, currencyCode: "USD", periodStart: "2026-11-01", periodEnd: "2026-12-01" },
    });
    expect(notes[0].message).toContain("200 USD");
    expect(notes[0].message).toContain("2026-11-01");
  });

  it("says a per-unit line has no fixed fee for the schedule either", async () => {
    const seatLine = line("line-seats", [productService("seat-1")]);
    const scenario = scenarioWith([seatLine]);

    const notes = notesFor(scenario, [
      scheduledFixedObligation(seatLine, [{ pricingBasis: "unit" }]),
    ]);

    expect(notes).toHaveLength(1);
    expect(notes[0].message_key).toBe(
      "contractSimulator.diagnostics.scheduleWithoutFixedFee",
    );
  });

  it("says the line has no service to bill the fee on", async () => {
    const emptyLine = line("line-no-service", []);
    const scenario = scenarioWith([emptyLine]);

    const notes = notesFor(scenario, [scheduledFixedObligation(emptyLine)]);

    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({
      severity: "info",
      message_key: "contractSimulator.diagnostics.scheduleWithoutService",
      line_key: "line-no-service",
    });
    expect(notes[0].message).toContain("200 USD");
  });

  it("stays quiet when a charge was priced off the schedule", async () => {
    const bundleLine = line("line-bundle", [productService("svc-1")]);
    const scenario = scenarioWith([bundleLine]);

    const notes = notesFor(
      scenario,
      [scheduledFixedObligation(bundleLine, [{ pricingBasis: null }])],
      {
        ...EMPTY_CALCULATION,
        lines: [
          {
            contractLineId: bundleLine.key,
            markers: ["pricing_schedule_override"],
          } as never,
        ],
      },
    );

    expect(notes).toEqual([]);
  });

  it("stays quiet when no schedule was in force", async () => {
    const bundleLine = line("line-bundle", [productService("svc-1")]);
    const scenario = scenarioWith([bundleLine]);
    const obligation = scheduledFixedObligation(bundleLine);
    (obligation.facts as { customRateSource: string | null }).customRateSource =
      "assignment";

    expect(notesFor(scenario, [obligation])).toEqual([]);
  });
});
