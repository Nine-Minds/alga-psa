// @vitest-environment jsdom
/**
 * The invoice preview uses the layout of the client the loaded scenario is bound
 * to, and follows that binding when the scenario is replaced.
 */
import React from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ContractScenario, ScenarioClientBinding } from "@alga-psa/types";
import ContractSimulatorWorkspace from "@ee/components/billing/simulator/ContractSimulatorWorkspace";

vi.mock("@alga-psa/ui/lib/i18n/client", () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) => String(options?.defaultValue ?? key),
  }),
  useFormatters: () => ({ formatCurrency: () => "$0.00" }),
}));

vi.mock("server/src/context/TierContext", () => ({
  useTierFeature: () => true,
}));

vi.mock("@alga-psa/billing/actions/contractSimulationActions", () => ({
  getContractScenarioSnapshot: vi.fn(),
  getContractSimulationReplayAssumptions: vi.fn(),
  getRecentContractSimulationAssumptions: vi.fn(),
  runContractSimulation: vi.fn(async (scenario: ContractScenario) => ({
    scenario_id: "scenario-1",
    currency_code: "USD",
    horizon: scenario.horizon,
    periods: [{ index: 0, label: "P1", total: 0, period_start: "2026-10-01T00:00:00Z", lines: [] }],
    diagnostics: [],
  })),
}));

const layouts = vi.hoisted(() => ({
  requests: [] as Array<{ clientId: string | null; respond: (name: string) => void }>,
}));

vi.mock("@alga-psa/billing/actions/invoiceTemplates", () => ({
  getClientInvoiceTemplate: vi.fn(
    (clientId: string | null) =>
      new Promise((resolve) => {
        layouts.requests.push({ clientId, respond: (name) => resolve({ template_id: name, name }) });
      }),
  ),
}));

vi.mock("@alga-psa/ui/components/Button", () => ({
  Button: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button {...props}>{children}</button>
  ),
}));
vi.mock("@alga-psa/ui/components/CustomSelect", () => ({
  default: ({ id, value }: { id: string; value: string }) => <input id={id} value={value} readOnly />,
}));
vi.mock("@ee/components/billing/simulator/AssumptionsPanel", () => ({ default: () => null }));
vi.mock("@ee/components/billing/simulator/ScenarioPanel", () => ({ default: () => null }));
vi.mock("@ee/components/billing/simulator/SimulationTimeline", () => ({ default: () => null }));
vi.mock("@ee/components/billing/simulator/SimulatedInvoiceDetail", () => ({
  default: ({ template }: { template: { name: string } | null }) => (
    <div data-testid="layout">{template?.name ?? "none"}</div>
  ),
}));
vi.mock("@ee/components/billing/simulator/ChargeExplanationPanel", () => ({ default: () => null }));

const clientBinding = (clientId: string): ScenarioClientBinding =>
  ({ kind: "client", client_id: clientId, client_name: clientId });

const scenarioFor = (binding: ScenarioClientBinding): ContractScenario =>
  ({
    client_binding: binding,
    currency_code: "USD",
    horizon: { period_count: 6 },
    lines: [],
    available_services: [],
    pricing_schedules: [],
    discounts: [],
    adjustments: [],
    assumptions: {},
  }) as unknown as ContractScenario;

const workspace = (binding: ScenarioClientBinding) => (
  <ContractSimulatorWorkspace initialScenario={scenarioFor(binding)} readOnlyScenario />
);

const simulate = async () => {
  await act(async () => {
    fireEvent.click(screen.getByText("Simulate"));
  });
};

describe("contract simulator invoice layout", () => {
  beforeEach(() => {
    layouts.requests.length = 0;
  });

  it("asks for the scenario client's layout and ignores a late answer for an earlier client", async () => {
    const { rerender } = render(workspace(clientBinding("client-a")));
    expect(layouts.requests.map((request) => request.clientId)).toEqual(["client-a"]);

    await act(async () => {
      rerender(workspace(clientBinding("client-b")));
    });
    expect(layouts.requests.map((request) => request.clientId)).toEqual(["client-a", "client-b"]);
    await simulate();

    await act(async () => {
      layouts.requests[1].respond("B layout");
    });
    await act(async () => {
      layouts.requests[0].respond("A layout");
    });
    expect(screen.getByTestId("layout")).toHaveTextContent("B layout");
  });

  it("asks without a client for a hypothetical binding", async () => {
    render(workspace({ kind: "profile", tax_region: null, currency_code: "USD" } as ScenarioClientBinding));
    expect(layouts.requests.map((request) => request.clientId)).toEqual([null]);
    await simulate();
    await act(async () => {
      layouts.requests[0].respond("Tenant default");
    });
    expect(screen.getByTestId("layout")).toHaveTextContent("Tenant default");
  });
});
