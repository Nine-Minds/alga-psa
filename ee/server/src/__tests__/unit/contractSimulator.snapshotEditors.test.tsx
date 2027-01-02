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
import { runContractSimulation } from "@alga-psa/billing/actions/contractSimulationActions";
import ContractSimulatorWorkspace from "@ee/components/billing/simulator/ContractSimulatorWorkspace";
import { simulateContractScenario } from "@ee/lib/billing/simulator/simulateContractScenario";

vi.mock("server/src/context/TierContext", () => ({ useTierFeature: () => true }));
vi.mock("@alga-psa/billing/actions/invoiceTemplates", () => ({
  getInvoiceTemplates: async () => [],
  getClientInvoiceTemplate: async () => null,
}));
vi.mock("@alga-psa/billing/actions/contractSimulationActions", () => ({
  getContractScenarioSnapshot: vi.fn(),
  getRecentContractSimulationAssumptions: vi.fn(),
  getContractSimulationReplayAssumptions: vi.fn(),
  runContractSimulation: vi.fn(async (scenario: ContractScenario) => {
    catalogRates = new Map(scenario.lines.flatMap((line) =>
      line.services.map((service) => [service.service_id, service.default_rate] as const)));
    return simulateContractScenario({} as Knex, "tenant", scenario);
  }),
}));

// The effective catalog publishes each saved service's default rate; dated
// snapshot prices still decide the covered period's rate.
let catalogRates = new Map<string, number | null>();
vi.mock("@ee/lib/billing/simulator/effectiveScenarioCatalogPrices", () => ({
  loadScenarioCatalogPrices: async (_db: unknown, _currency: string, _asOf: string, serviceIds: string[]) =>
    new Map(serviceIds
      .filter((serviceId) => catalogRates.has(serviceId))
      .map((serviceId) => [serviceId, { rate: catalogRates.get(serviceId) ?? null, retired: false }])),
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
  const seats = service("Seats", {
    configuration_type: "Fixed",
    pricing_basis: "unit",
    base_rate_basis: "per_unit",
    base_rate: 40,
  });
  seats.configuration_id = "cfg-Seats";
  const revision = (effective_period_start: string, quantity: number, unit_rate_cents: number) => ({
    revision_id: `rev-${effective_period_start}`,
    client_contract_id: null,
    service_id: "Seats",
    config_id: "cfg-Seats",
    quantity,
    unit_rate_cents,
    price_policy: "override" as const,
    version: 1,
    effective_period_start,
    created_at: null,
  });
  seats.unit_pricing = {
    client_contract_id: null,
    tenant_default_currency: "JPY",
    legacy_catalog_rate_eligible: false,
    display_date: "2026-01-01",
    catalog_prices: [{
      price_id: "price-seats", service_id: "Seats", currency_code: "JPY", rate: 50,
      effective_date: "2026-01-01", created_at: null, display_order: null, is_retired: false,
    }],
    revisions: [revision("2026-02-01", 5, 125), revision("2026-01-01", 2, 40)],
  };
  return line("Fixed", [seats]);
}

function hourlyScenario(lineType: "Hourly" | "Fixed", savedOverride?: number): ContractScenario {
  const labor = service("Labor", {
    configuration_type: "Hourly",
    hourly_rate: savedOverride ?? null,
    minimum_billable_time: null,
    round_up_to_nearest: null,
    user_type_rates: [],
  });
  labor.custom_rate = savedOverride === undefined ? null : 7500;
  labor.configuration_custom_rate = labor.custom_rate;
  // The latest catalog amount cannot stand in for the covered period's price.
  labor.default_rate = 15000;
  labor.hourly_catalog_prices = [
    { effective_date: "2026-02-01", rate: 15000 },
    { effective_date: "2026-01-01", rate: 12500 },
  ];
  const recurring = line(lineType, [labor]);
  recurring.billing_timing = "arrears";
  recurring.custom_rate = lineType === "Fixed" ? 10000 : null;
  const saved = scenario([recurring], "USD");
  saved.assumptions[`${lineType}:Labor`] = { flat: 3 };
  return saved;
}

function lastProjectedService(): ScenarioLineService {
  return vi.mocked(runContractSimulation).mock.lastCall![0].lines[0].services[0];
}

const hourlyRate = () => screen.getByRole("button", { name: "Hourly rate" });

function openHourlyRate() {
  fireEvent.click(hourlyRate());
  return screen.getByRole("textbox", { name: "Hourly rate" });
}

async function simulate(button: string | RegExp = "Simulate") {
  const previous = periods;
  fireEvent.click(screen.getByRole("button", { name: button }));
  await waitFor(() => expect(periods).not.toBe(previous));
}

function selectInvoice(number: number) {
  fireEvent.click(screen.getByRole("button", { name: `Select invoice ${number}` }));
}

function editRate(button: HTMLElement, rate: string) {
  fireEvent.click(button);
  const input = screen.getByRole("textbox", { name: button.getAttribute("aria-label")! });
  fireEvent.change(input, { target: { value: rate } });
  fireEvent.keyDown(input, { key: "Enter" });
}

describe("contract simulator saved snapshot rate editors", () => {
  beforeEach(() => { periods = []; });

  describe.each(["Hourly", "Fixed"] as const)("%s line with an Hourly configuration", (lineType) => {
    const fee = lineType === "Fixed" ? 10000 : 0;

    function expectHourlyProjection(rates: number[]) {
      expect(periods.slice(1).map(({ subtotal }) => subtotal)).toEqual(rates.map((rate) => fee + rate * 3));
      expect(periods.slice(1).map(({ lines }) => lines.find(({ charge_type }) => charge_type === "time")))
        .toEqual(rates.map((rate) => expect.objectContaining({ unit_price: rate, quantity: 3, net_amount: rate * 3 })));
    }

    function expectDisplayedPrices(first: string, second: string) {
      selectInvoice(2);
      expect(hourlyRate()).toHaveTextContent(first);
      selectInvoice(3);
      expect(hourlyRate()).toHaveTextContent(second);
    }

    it("displays the published rate for each invoice's covered period", async () => {
      render(<ContractSimulatorWorkspace initialScenario={hourlyScenario(lineType)} />);
      fireEvent.click(screen.getByText("Edit rules"));
      await simulate();

      expectHourlyProjection([12500, 15000]);
      expectDisplayedPrices("$125.00", "$150.00");
      expect(lastProjectedService().configuration).toMatchObject({ hourly_rate: null });

      fireEvent.blur(openHourlyRate());
      await simulate("Simulate");
      expect(lastProjectedService().configuration).toMatchObject({ hourly_rate: null });
      expectHourlyProjection([12500, 15000]);

      selectInvoice(2);
      fireEvent.keyDown(openHourlyRate(), { key: "Enter" });
      await simulate("Simulate");
      expect(lastProjectedService().configuration).toMatchObject({ hourly_rate: null });
      expectHourlyProjection([12500, 15000]);

      selectInvoice(2);
      const openInput = openHourlyRate();
      expect(openInput).toHaveValue("125.00");
      selectInvoice(3);
      fireEvent.blur(openInput);
      await simulate("Simulate");
      expect(lastProjectedService().configuration).toMatchObject({ hourly_rate: null });
      expectHourlyProjection([12500, 15000]);
    });

    it.each(["blur", "save"])("preserves inheritance on unchanged %s after clearing an override", async (close) => {
      const saved = hourlyScenario(lineType, 10000);
      const original = structuredClone(saved);
      render(<ContractSimulatorWorkspace initialScenario={saved} />);
      fireEvent.click(screen.getByText("Edit rules"));
      await simulate();
      expectDisplayedPrices("$100.00", "$100.00");
      expectHourlyProjection([10000, 10000]);

      editRate(hourlyRate(), "");
      await simulate("Update simulation");
      expectHourlyProjection([12500, 15000]);

      selectInvoice(2);
      const input = openHourlyRate();
      if (close === "blur") fireEvent.blur(input);
      else fireEvent.keyDown(input, { key: "Enter" });
      await simulate(/^(Update simulation|Simulate)$/);
      expect(lastProjectedService()).toMatchObject({
        custom_rate: null,
        configuration_custom_rate: null,
        configuration: { hourly_rate: null },
      });
      expectHourlyProjection([12500, 15000]);
      expectDisplayedPrices("$125.00", "$150.00");

      editRate(hourlyRate(), "0");
      await simulate("Update simulation");
      expectDisplayedPrices("$0.00", "$0.00");
      expectHourlyProjection([0, 0]);
      expect(lastProjectedService().configuration).toMatchObject({ hourly_rate: 0 });
      expect(saved).toEqual(original);
    });

    it("keeps missing and retired prices unavailable without creating an override", async () => {
      const saved = hourlyScenario(lineType);
      saved.lines[0].services[0].hourly_catalog_prices = [
        { effective_date: "2026-02-01", rate: null },
      ];
      render(<ContractSimulatorWorkspace initialScenario={saved} />);
      fireEvent.click(screen.getByText("Edit rules"));
      await simulate();

      expectDisplayedPrices("N/A", "N/A");
      const input = openHourlyRate();
      expect(input).toHaveValue("");
      fireEvent.keyDown(input, { key: "Enter" });
      await simulate("Simulate");
      expect(lastProjectedService().configuration).toMatchObject({ hourly_rate: null });
      expect(periods.slice(1).map(({ subtotal }) => subtotal)).toEqual([fee, fee]);
    });
  });

  it("prices a line that starts mid-period from its own start date in the editor, the simulation and the invoice", async () => {
    // Monthly line starting January 11: $125 from January 1, $150 from January 10.
    // The line's own start narrows the covered service dates, so January is
    // covered from the 11th and the $150 price applies everywhere.
    const saved = hourlyScenario("Hourly");
    saved.lines[0].start_date = "2026-01-11";
    saved.lines[0].services[0].hourly_catalog_prices = [
      { effective_date: "2026-01-10", rate: 15000 },
      { effective_date: "2026-01-01", rate: 12500 },
    ];
    render(<ContractSimulatorWorkspace initialScenario={saved} />);
    fireEvent.click(screen.getByText("Edit rules"));
    await simulate();

    expect(periods.slice(1, 2).map(({ lines }) => lines.find(({ charge_type }) => charge_type === "time")))
      .toEqual([expect.objectContaining({ unit_price: 15000, quantity: 3, net_amount: 45000 })]);
    selectInvoice(2);
    expect(hourlyRate()).toHaveTextContent("$150.00");

    // An untouched field keeps inheriting: closing it unchanged stores no override.
    fireEvent.blur(openHourlyRate());
    await simulate("Simulate");
    expect(lastProjectedService().configuration).toMatchObject({ hourly_rate: null });
    expect(periods[1].lines.find(({ charge_type }) => charge_type === "time")).toEqual(
      expect.objectContaining({ unit_price: 15000 }),
    );
  });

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
    const fixedRate = () => screen.getByRole("button", { name: "Unit rate" });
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
    const usageInput = screen.getByRole("textbox", { name: "Usage rate" });
    expect(usageInput).toHaveValue("125");
    fireEvent.keyDown(usageInput, { key: "Escape" });
    expect(periods[2].lines.find(({ service_id }) => service_id === "Metered"))
      .toMatchObject({ unit_price: 125, total: 125 });
  });

  it("uses dated JPY Usage rates after unchanged edits, an override, and a zero clear", async () => {
    const metered = service("Metered", {
      configuration_type: "Usage",
      unit_of_measure: "unit",
      minimum_usage: null,
      enable_tiered_pricing: false,
      base_rate: null,
      tiers: [],
    });
    metered.custom_rate = null;
    metered.usage_catalog_prices = [
      { effective_date: "2026-03-01", rate: null },
      { effective_date: "2026-02-01", rate: 150 },
      { effective_date: "2026-01-01", rate: 125 },
    ];
    const saved = scenario([line("Usage", [metered])]);
    saved.horizon.period_count = 6;
    saved.assumptions["Usage:Metered"] = { flat: 1 };
    const original = structuredClone(saved);
    render(<ContractSimulatorWorkspace initialScenario={saved} />);
    fireEvent.click(screen.getByText("Edit rules"));

    const rate = () => screen.getByRole("button", { name: "Usage rate" });
    const assertInheritance = () => {
      expect(lastProjectedService().custom_rate).toBeNull();
      expect(periods.map(({ subtotal }) => subtotal)).toEqual([0, 125, 150, 0, 0, 0]);
      for (const [invoice, display] of [[2, "¥125"], [3, "¥150"], [4, "N/A"]] as const) {
        selectInvoice(invoice);
        expect(rate()).toHaveTextContent(display);
      }
    };
    await simulate();
    assertInheritance();

    selectInvoice(2);
    fireEvent.click(rate());
    const input = screen.getByRole("textbox", { name: "Usage rate" });
    expect(input).toHaveValue("125");
    fireEvent.blur(input);
    await simulate("Simulate");
    assertInheritance();

    // From the second covered period, entering 125 is a meaningful edit.
    selectInvoice(3);
    editRate(rate(), "125");
    await simulate("Update simulation");
    expect(lastProjectedService().custom_rate).toBe(125);
    expect(periods.map(({ subtotal }) => subtotal)).toEqual([0, 125, 125, 125, 125, 125]);
    selectInvoice(3);
    expect(rate()).toHaveTextContent("¥125");

    editRate(rate(), "0");
    await simulate("Update simulation");
    assertInheritance();
    expect(saved).toEqual(original);
  });

  it("keeps the two- and five-seat quantities through a Fixed rate edit", async () => {
    render(<ContractSimulatorWorkspace initialScenario={scenario([fixedLine()])} />);
    fireEvent.click(screen.getByText("Edit rules"));
    await simulate();
    expect(periods.map(({ total }) => total)).toEqual([80, 625, 625]);

    const rate = () => screen.getByRole("button", { name: "Unit rate" });
    fireEvent.click(rate());
    const fixedInput = screen.getByRole("textbox", { name: "Unit rate" });
    expect(fixedInput).toHaveValue("125");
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
