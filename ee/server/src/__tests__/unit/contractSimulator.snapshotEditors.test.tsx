// @vitest-environment jsdom
import React from "react";
import type { Knex } from "knex";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ContractScenario,
  ScenarioLine,
  ScenarioLineService,
  ScenarioServiceConfig,
  SimulatedPeriod,
} from "@alga-psa/types";
import ContractSimulatorWorkspace from "@ee/components/billing/simulator/ContractSimulatorWorkspace";
import { simulateContractScenario } from "@ee/lib/billing/simulator/simulateContractScenario";

vi.mock("server/src/context/TierContext", () => ({ useTierFeature: () => true }));
vi.mock("@alga-psa/billing/actions/invoiceTemplates", () => ({
  getInvoiceTemplates: async () => [],
}));
vi.mock("@alga-psa/billing/actions/contractSimulationActions", () => ({
  getContractScenarioSnapshot: vi.fn(),
  getRecentContractSimulationAssumptions: vi.fn(),
  getContractSimulationReplayAssumptions: vi.fn(),
  runContractSimulation: vi.fn(async (scenario: ContractScenario) =>
    simulateContractScenario({} as Knex, "tenant", scenario),
  ),
}));

// Isolate database reads while keeping the actual timing, charge resolution and
// calculation pipeline behind the workspace's simulation action.
vi.mock("@alga-psa/db", () => ({ tenantDb: () => ({}) }));
vi.mock("@ee/lib/billing/simulator/validateScenarioTenantScope", () => ({
  validateScenarioTenantScope: async () => undefined,
}));
vi.mock("@ee/lib/billing/simulator/invoicePreviewContext", () => ({
  loadSimulatorInvoiceParties: async () => ({
    customer: { name: "Test client", address: "" },
    tenantClient: null,
  }),
}));
vi.mock("@ee/lib/billing/simulator/readOnlyTaxPorts", async () => {
  const { buildChargeComputeTaxContext } = await import("@alga-psa/billing/lib/billing/compute");
  return {
    createReadOnlyTaxPorts: async () => buildChargeComputeTaxContext({
      clientId: "simulated-client",
      clientIsTaxExempt: true,
      reverseCharge: false,
      clientDefaultRegion: null,
      locationRegions: new Map(),
      rates: [],
    }),
  };
});

vi.mock("@alga-psa/ui/components/CustomSelect", () => ({ default: () => null }));
vi.mock("@ee/components/billing/simulator/AssumptionsPanel", () => ({ default: () => null }));
vi.mock("@ee/components/billing/simulator/ChargeExplanationPanel", () => ({ default: () => null }));
vi.mock("@ee/components/billing/simulator/SimulatedInvoiceDetail", () => ({ default: () => null }));

let periods: SimulatedPeriod[] = [];
vi.mock("@ee/components/billing/simulator/SimulationTimeline", () => ({
  default: ({ periods: result, onSelectPeriod }: {
    periods: SimulatedPeriod[];
    onSelectPeriod: (index: number) => void;
  }) => {
    periods = result;
    return result.map(({ index }) => (
      <button key={index} type="button" onClick={() => onSelectPeriod(index)}>
        Select invoice {index + 1}
      </button>
    ));
  },
}));

function service(id: string, configuration: ScenarioServiceConfig): ScenarioLineService {
  return {
    service_id: id,
    service_name: id,
    quantity: 1,
    custom_rate: 40,
    default_rate: 50,
    tax_rate_id: null,
    item_kind: "service",
    is_license: false,
    configuration,
  };
}

function line(type: ScenarioLine["contract_line_type"], services: ScenarioLineService[]): ScenarioLine {
  return {
    key: type,
    origin_contract_line_id: null,
    contract_line_name: `${type} line`,
    contract_line_type: type,
    billing_frequency: "monthly",
    billing_timing: type === "Fixed" ? "advance" : "arrears",
    cadence_owner: "client",
    custom_rate: null,
    enable_proration: false,
    location_id: null,
    enable_overtime: false,
    overtime_threshold: null,
    overtime_rate: null,
    services,
  };
}

function scenario(lines: ScenarioLine[], currency = "JPY"): ContractScenario {
  return {
    scenario_id: "test",
    name: "Saved contract",
    contract_id: null,
    is_system_managed_default: false,
    client_binding: { kind: "profile", tax_region: null, currency_code: currency },
    contract_start_date: "2026-01-01",
    contract_end_date: null,
    billing_frequency: "monthly",
    currency_code: currency,
    invoice_schedule: {
      billing_cycle: "monthly",
      anchor: { day_of_month: 1, month_of_year: null, day_of_week: null, reference_date: null },
    },
    horizon: { start_date: "2026-01-01", period_count: 3 },
    lines,
    pricing_schedules: [],
    assumptions: {},
  };
}

function fixedLine() {
  return line("Fixed", [service("Seats", {
    configuration_type: "Fixed",
    pricing_basis: "unit",
    base_rate_basis: "per_unit",
    base_rate: 40,
    unit_pricing: {
      currency_code: "JPY",
      legacy_catalog_rate: null,
      catalog_prices: [{ effective_date: "2026-01-01", rate: 50 }],
      revisions: [
        { effective_date: "2026-02-01", quantity: 5, rate: 125, price_policy: "override" },
        { effective_date: "2026-01-01", quantity: 2, rate: 40, price_policy: "override" },
      ],
    },
  })]);
}

async function simulate(button = "Simulate") {
  const previous = periods;
  fireEvent.click(screen.getByRole("button", { name: button }));
  await waitFor(() => expect(periods).not.toBe(previous));
}

function selectInvoice(number: number) {
  fireEvent.click(screen.getByRole("button", { name: `Select invoice ${number}` }));
}

function editRate(button: HTMLElement, rate: string) {
  fireEvent.click(button);
  const input = screen.getByRole("spinbutton", { name: button.getAttribute("aria-label")! });
  fireEvent.change(input, { target: { value: rate } });
  fireEvent.keyDown(input, { key: "Enter" });
}

describe("contract simulator saved snapshot rate editors", () => {
  beforeEach(() => { periods = []; });

  it("displays saved JPY Fixed and Usage rates on the invoices that bill their effective service periods", async () => {
    const metered = service("Metered", {
      configuration_type: "Usage",
      unit_of_measure: "unit",
      minimum_usage: null,
      enable_tiered_pricing: false,
      base_rate: 40,
      tiers: [],
      pricing_revisions: [{ effective_date: "2026-02-01", custom_rate: 125, terms: {} }],
    });
    metered.usage_catalog_prices = [{ effective_date: "2026-01-01", rate: 50 }];
    const saved = scenario([fixedLine(), line("Usage", [metered])]);
    saved.assumptions["Usage:Metered"] = { flat: 1 };
    render(<ContractSimulatorWorkspace initialScenario={saved} />);
    screen.getAllByText("Edit rules").forEach((button) => fireEvent.click(button));

    await simulate();
    const fixedRate = () => screen.getByRole("button", { name: "Service base rate" });
    const usageRate = () => screen.getByRole("button", { name: "Usage rate" });

    // February invoices advance Fixed seats and January's arrears Usage.
    selectInvoice(2);
    expect(fixedRate()).toHaveTextContent("¥125");
    expect(usageRate()).toHaveTextContent("¥40");
    expect(periods[1].lines.map(({ service_id, unit_price }) => [service_id, unit_price]))
      .toEqual(expect.arrayContaining([["Seats", 125], ["Metered", 40]]));

    selectInvoice(3);
    expect(usageRate()).toHaveTextContent("¥125");
    fireEvent.click(usageRate());
    const usageInput = screen.getByRole("spinbutton", { name: "Usage rate" });
    expect(usageInput).toHaveValue(125);
    fireEvent.keyDown(usageInput, { key: "Escape" });
    expect(periods[2].lines.find(({ service_id }) => service_id === "Metered"))
      .toMatchObject({ unit_price: 125, total: 125 });
  });

  it("keeps the two- and five-seat quantities through a Fixed rate edit", async () => {
    render(<ContractSimulatorWorkspace initialScenario={scenario([fixedLine()])} />);
    fireEvent.click(screen.getByText("Edit rules"));
    await simulate();
    expect(periods.map(({ total }) => total)).toEqual([80, 625, 625]);

    const rate = () => screen.getByRole("button", { name: "Service base rate" });
    fireEvent.click(rate());
    const fixedInput = screen.getByRole("spinbutton", { name: "Service base rate" });
    expect(fixedInput).toHaveValue(125);
    fireEvent.blur(fixedInput);
    selectInvoice(1);
    expect(rate()).toHaveTextContent("¥40");

    editRate(rate(), "200");
    await simulate("Update simulation");
    expect(periods.map(({ total }) => total)).toEqual([400, 1000, 1000]);
    expect(periods.map(({ lines }) => [lines[0].quantity, lines[0].unit_price]))
      .toEqual([[2, 200], [5, 200], [5, 200]]);

    editRate(rate(), "0");
    expect(rate()).toHaveTextContent("¥0");
    await simulate("Update simulation");
    expect(periods.map(({ total }) => total)).toEqual([0, 0, 0]);

    editRate(rate(), "");
    expect(rate()).toHaveTextContent("¥50");
    await simulate("Update simulation");
    expect(periods.map(({ total }) => total)).toEqual([100, 250, 250]);
  });

  it("edits the shared Bucket pool's rate while preserving member and catch-all coverage", async () => {
    const bucket = {
      configuration_type: "Bucket" as const,
      pool_id: "shared",
      total_minutes: 120,
      billing_period: "monthly",
      overage_rate: 800,
      allow_rollover: false,
    };
    const shared = line("Bucket", [service("Explicit", bucket), service("Catch-all", bucket)]);
    shared.pools = [{
      ...bucket,
      pool_name: "Shared allowance",
      covers_all_services: true,
      after_hours_multiplier: null,
      business_hours_schedule_id: null,
      members: [{ service_id: "Explicit", burn_multiplier: 2 }],
      overage_rate: 1000,
    }];
    const saved = scenario([shared], "USD");
    saved.assumptions = { "Bucket:Explicit": { flat: 1 }, "Bucket:Catch-all": { flat: 1 } };

    render(<ContractSimulatorWorkspace initialScenario={saved} />);
    fireEvent.click(screen.getByText("Edit rules"));
    await simulate();

    const charge = () => periods[1].lines.map(({ charge_type, quantity, unit_price, total }) =>
      ({ charge_type, quantity, unit_price, total }),
    );
    expect(charge()).toEqual([
      { charge_type: "bucket", quantity: 2 / 3, unit_price: 1000, total: 667 },
      { charge_type: "bucket", quantity: 1 / 3, unit_price: 1000, total: 333 },
    ]);

    const rateFor = (name: string) => within(screen.getByText(name).parentElement!)
      .getByRole("button", { name: "Overage rate" });
    expect(rateFor("Explicit")).toHaveTextContent("$10.00");
    expect(rateFor("Catch-all")).toHaveTextContent("$10.00");
    editRate(rateFor("Catch-all"), "15");
    expect(rateFor("Explicit")).toHaveTextContent("$15.00");
    await simulate("Update simulation");
    expect(charge()).toEqual([
      { charge_type: "bucket", quantity: 2 / 3, unit_price: 1500, total: 1000 },
      { charge_type: "bucket", quantity: 1 / 3, unit_price: 1500, total: 500 },
    ]);
  });
});
