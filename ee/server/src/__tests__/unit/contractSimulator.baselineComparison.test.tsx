// @vitest-environment jsdom
/**
 * "Show changes from current contract" prices the current contract terms under
 * the scenario's assumed activity, so a changed term shows what it does to the
 * same work.
 */
import React from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ContractScenario, ScenarioLine, ScenarioLineService, ScenarioPool } from "@alga-psa/types";
import ContractSimulatorWorkspace from "@ee/components/billing/simulator/ContractSimulatorWorkspace";
import { buildBaselineScenario } from "@ee/lib/billing/simulator/baselineScenario";
import { updateLineOwnedPool } from "@ee/lib/billing/simulator/scenarioPools";
import {
  ScenarioChargeSource,
  createScenarioRunState,
} from "@ee/lib/billing/simulator/scenarioChargeSource";

vi.mock("@alga-psa/ui/lib/i18n/client", () => ({
  useOptionalI18n: () => null,
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown> | string) => {
      if (typeof options === "string") return options;
      let value = String(options?.defaultValue ?? key);
      for (const [name, replacement] of Object.entries(options ?? {})) {
        value = value.replaceAll(`{{${name}}}`, String(replacement));
      }
      return value;
    },
  }),
  useFormatters: () => ({
    formatCurrency: (amount: number) => `$${amount.toFixed(2)}`,
    formatDate: (value: string) => value.slice(0, 10),
    formatNumber: (value: number) => String(value),
  }),
}));

vi.mock("server/src/context/TierContext", () => ({ useTierFeature: () => true }));

const simulation = vi.hoisted(() => ({ scenarios: [] as ContractScenario[] }));

// Pool overage only, measured by the simulator's own pool source.
vi.mock("@alga-psa/billing/actions/contractSimulationActions", () => ({
  getContractScenarioSnapshot: vi.fn(),
  getContractSimulationReplayAssumptions: vi.fn(),
  getRecentContractSimulationAssumptions: vi.fn(),
  runContractSimulation: vi.fn(async (scenario: ContractScenario) => {
    simulation.scenarios.push(scenario);
    const periods = [];
    for (let index = 0; index < scenario.horizon.period_count; index += 1) {
      const lines = [];
      for (const line of scenario.lines) {
        const overage = await poolMinutes(scenario, line);
        const total = (Number(overage.over) / 60) * (line.pools?.[0]?.overage_rate ?? 0);
        if (total) {
          lines.push({ line_key: line.key, service_id: "support", charge_type: "bucket", service_name: "Support", total });
        }
      }
      periods.push({
        index,
        label: `P${index + 1}`,
        period_start: `2027-0${index + 1}-01`,
        period_end: `2027-0${index + 2}-01`,
        total: lines.reduce((sum, line) => sum + line.total, 0),
        lines,
        markers: [],
      });
    }
    return { scenario_id: "s1", currency_code: "USD", horizon: scenario.horizon, periods, diagnostics: [] };
  }),
}));

vi.mock("@alga-psa/billing/actions/invoiceTemplates", () => ({
  getClientInvoiceTemplate: vi.fn(async () => null),
}));

vi.mock("@alga-psa/ui/components/CustomSelect", () => ({
  default: ({ id, value }: { id: string; value: string }) => <input id={id} value={value} readOnly />,
}));

// Stands in for the pool editor, applying its edit through the same helper.
vi.mock("@ee/components/billing/simulator/ScenarioPanel", () => ({
  default: ({ lines, onLinesChange }: { lines: ScenarioLine[]; onLinesChange: (lines: ScenarioLine[]) => void }) => (
    <button
      onClick={() =>
        onLinesChange(
          lines.map((line) =>
            updateLineOwnedPool(line, "support", "pool-1", {
              total_minutes: 1200,
              overage_rate: 15_000,
              allow_rollover: false,
            }) ?? line,
          ),
        )
      }
    >
      Grow pool to 20 hours
    </button>
  ),
}));
vi.mock("@ee/components/billing/simulator/SimulatedInvoiceDetail", () => ({ default: () => null }));
vi.mock("@ee/components/billing/simulator/ChargeExplanationPanel", () => ({ default: () => null }));

async function poolMinutes(scenario: ContractScenario, line: ScenarioLine) {
  const timing = { servicePeriodStart: "2027-01-01", servicePeriodEnd: "2027-01-31" };
  const source = new ScenarioChargeSource({
    scenario,
    line,
    lineFacts: {} as never,
    client: { client_id: "client-1" },
    billingPeriod: {} as never,
    timings: {},
    periodIndex: 0,
    taxPorts: {} as never,
    currencyCode: "USD",
    lineCycle: "monthly",
    diagnostics: [],
    run: createScenarioRunState(),
  });
  const [pool] = await source.pools();
  if (!pool) return { used: 0, over: 0 };
  const state = await source.poolPeriodState(pool, timing as never);
  return { used: state.periods[0].minutesUsed, over: state.periods[0].overageMinutes };
}

const support = (serviceId = "support"): ScenarioLineService =>
  ({
    service_id: serviceId,
    service_name: "Support",
    item_kind: "service",
    configuration: { configuration_type: "Hourly", hourly_rate: 15_000, user_type_rates: [] },
  }) as unknown as ScenarioLineService;

const pool = (terms: Partial<ScenarioPool> = {}): ScenarioPool => ({
  pool_id: "pool-1",
  pool_name: "Included hours",
  covers_all_services: false,
  total_minutes: 600,
  billing_period: "monthly",
  overage_rate: 15_000,
  allow_rollover: false,
  after_hours_multiplier: null,
  business_hours_schedule_id: null,
  members: [{ service_id: "support", burn_multiplier: 1 }],
  ...terms,
});

const supportLine = (key: string, terms: Partial<ScenarioPool> = {}): ScenarioLine =>
  ({
    key,
    contract_line_name: "Support plan",
    contract_line_type: "Hourly",
    billing_timing: "arrears",
    services: [support()],
    pools: [pool(terms)],
  }) as unknown as ScenarioLine;

const contract = (lines: ScenarioLine[] = [supportLine("line-1")]): ContractScenario =>
  ({
    client_binding: { kind: "client", client_id: "client-1", client_name: "Client" },
    currency_code: "USD",
    horizon: { start_date: "2027-01-01", period_count: 6 },
    lines,
    available_services: [],
    pricing_schedules: [],
    discounts: [],
    adjustments: [],
    assumptions: Object.fromEntries(lines.map((line) => [`${line.key}:support`, { flat: 0 }])),
  }) as unknown as ContractScenario;

const hoursField = () => screen.getByLabelText("Assumed hrs per service period — Support");

describe("comparison with the current contract", () => {
  beforeEach(() => {
    simulation.scenarios.length = 0;
  });

  it("shows the monthly saving of a pool grown from 10 to 20 hours under 14 hours of work", async () => {
    render(<ContractSimulatorWorkspace initialScenario={contract()} />);
    fireEvent.change(hoursField(), { target: { value: "14" } });
    fireEvent.click(screen.getByRole("button", { name: "Grow pool to 20 hours" }));
    fireEvent.click(screen.getByRole("switch"));
    await act(async () => {
      fireEvent.click(document.getElementById("simulate-scenario-button")!);
    });

    // 4 overage hours at $150 are gone from each of the 6 periods.
    expect(screen.getAllByText("−$600.00 from current contract")).toHaveLength(6);
    expect(screen.getByText("−$3600.00")).toBeInTheDocument();
    expect(screen.queryByText("No simulated change")).not.toBeInTheDocument();
  });

  it("refuses to run while an activity shape field holds bad input", async () => {
    render(<ContractSimulatorWorkspace initialScenario={contract()} />);
    fireEvent.change(hoursField(), { target: { value: "14" } });
    const entries = screen.getByRole("textbox", { name: /Entries per period/ });
    for (const bad of ["2.5", "0", "-1"]) {
      fireEvent.focus(entries);
      fireEvent.change(entries, { target: { value: bad } });
      fireEvent.blur(entries);
      expect(entries).toHaveValue(bad);
      expect(entries).toHaveAttribute("aria-invalid", "true");
      await act(async () => {
        fireEvent.click(document.getElementById("simulate-scenario-button")!);
      });
      expect(entries).toHaveFocus();
    }
    expect(simulation.scenarios).toEqual([]);
  });
});

describe("baseline scenario", () => {
  const shaped = { flat: 14, entries_per_period: 3, after_hours_percent: 50, overrides: { 1: 20 } };

  it("takes the scenario's activity and horizon, and keeps the current terms", () => {
    const pristine = contract();
    const scenario = structuredClone(pristine);
    scenario.horizon = { start_date: "2027-03-01", period_count: 3 };
    scenario.lines = [supportLine("line-1", { total_minutes: 1200 })];
    scenario.assumptions["line-1:support"] = shaped;
    const before = structuredClone({ pristine, scenario });

    const baseline = buildBaselineScenario(pristine, scenario);

    expect(baseline.lines).toEqual(pristine.lines);
    expect(baseline.horizon).toEqual(scenario.horizon);
    expect(baseline.assumptions["line-1:support"]).toEqual(shaped);
    baseline.assumptions["line-1:support"].overrides![1] = 99;
    expect({ pristine, scenario }).toEqual(before);
  });

  it("counts work on a line the scenario removed", async () => {
    const pristine = contract([supportLine("line-1"), supportLine("line-2")]);
    const scenario = structuredClone(pristine);
    scenario.assumptions["line-2:support"] = { flat: 14 };
    scenario.lines = [scenario.lines[0]];

    const baseline = buildBaselineScenario(pristine, scenario);

    expect(await poolMinutes(baseline, baseline.lines[1])).toEqual({ used: 840, over: 240 });
    expect(await poolMinutes(baseline, baseline.lines[0])).toEqual({ used: 0, over: 0 });
  });

  it("ignores activity on lines and services only the scenario has", () => {
    const pristine = contract();
    const scenario = structuredClone(pristine);
    scenario.lines.push(supportLine("scenario-new"));
    scenario.lines[0].services.push(support("added"));
    scenario.assumptions["scenario-new:support"] = { flat: 9 };
    scenario.assumptions["line-1:added"] = { flat: 7 };

    const baseline = buildBaselineScenario(pristine, scenario);

    expect(baseline.lines).toEqual(pristine.lines);
    expect(baseline.assumptions).toEqual(pristine.assumptions);
  });

  it("gives an after-hours share no effect where the current pool has no after-hours rule", async () => {
    const pristine = contract();
    const scenario = structuredClone(pristine);
    scenario.lines = [supportLine("line-1", { after_hours_multiplier: 2, business_hours_schedule_id: "hours" })];
    scenario.assumptions["line-1:support"] = { flat: 14, after_hours_percent: 100 };

    const baseline = buildBaselineScenario(pristine, scenario);

    expect((await poolMinutes(scenario, scenario.lines[0])).used).toBe(1680);
    expect((await poolMinutes(baseline, baseline.lines[0])).used).toBe(840);
  });
});
