// @vitest-environment jsdom
import React from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ContractScenario } from "@alga-psa/types";
import ContractSimulatorWorkspace from "@ee/components/billing/simulator/ContractSimulatorWorkspace";
import ContractDraftSimulator from "@ee/components/billing/simulator/ContractDraftSimulator";
import en from "../../../../../server/public/locales/en/msp/contracts.json";

const actions = vi.hoisted(() => ({
  getContractScenarioSnapshot: vi.fn(),
  getContractDraftSimulationScenario: vi.fn(),
  getContractSimulationReplayAssumptions: vi.fn(),
  getRecentContractSimulationAssumptions: vi.fn(),
  runContractSimulation: vi.fn(),
}));

vi.mock("@alga-psa/ui/lib/i18n/client", () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) => {
      let translated: unknown = en;
      for (const segment of key.split(".")) {
        translated =
          translated && typeof translated === "object"
            ? (translated as Record<string, unknown>)[segment]
            : undefined;
      }
      return String(typeof translated === "string" ? translated : (options?.defaultValue ?? key));
    },
  }),
  useFormatters: () => ({ formatCurrency: () => "$0.00" }),
}));
vi.mock("server/src/context/TierContext", () => ({ useTierFeature: () => true }));
vi.mock("@alga-psa/billing/actions/contractSimulationActions", () => actions);
vi.mock("@alga-psa/billing/actions/invoiceTemplates", () => ({
  getClientInvoiceTemplate: vi.fn(async () => null),
}));
vi.mock("@alga-psa/ui/components/Button", () => ({
  Button: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button {...props}>{children}</button>
  ),
}));
vi.mock("@alga-psa/ui/components/CustomSelect", () => ({ default: () => null }));
vi.mock("@ee/components/billing/simulator/AssumptionsPanel", () => ({
  default: (props: any) => (
    <div>
      <button data-testid="recent" onClick={props.onUseRecentAverages} />
      <button data-testid="replay" onClick={() => props.onReplay("2026-01-01", "2026-02-01")} />
      {props.prefillError && <p data-testid="prefill-error">{props.prefillError}</p>}
    </div>
  ),
}));
vi.mock("@ee/components/billing/simulator/ScenarioPanel", () => ({ default: () => null }));
vi.mock("@ee/components/billing/simulator/SimulationTimeline", () => ({ default: () => <div data-testid="timeline" /> }));
vi.mock("@ee/components/billing/simulator/SimulatedInvoiceDetail", () => ({ default: () => null }));
vi.mock("@ee/components/billing/simulator/ChargeExplanationPanel", () => ({ default: () => null }));

const scenario = {
  client_binding: { kind: "client", client_id: "client-1", client_name: "Client" },
  currency_code: "USD",
  horizon: { period_count: 6 },
  lines: [],
  available_services: [],
  pricing_schedules: [],
  discounts: [],
  adjustments: [],
  assumptions: {},
} as unknown as ContractScenario;

const forbidden = {
  severity: "error",
  code: "CONTRACT_SIMULATOR_FORBIDDEN",
  message: "English fallback",
  message_key: "msp/contracts:contractSimulator.errors.permissionDenied",
};
const RAW = "Minified React error #441 raw server text";
const permissionText = en.contractSimulator.errors.permissionDenied;
const genericText = en.contractSimulator.errors.genericFailure;

const renderWorkspace = () =>
  render(<ContractSimulatorWorkspace initialScenario={scenario} readOnlyScenario />);
const runButton = () =>
  screen.getAllByRole("button").find((b) => !b.getAttribute("data-testid"))!;

describe("contract simulator access denial", () => {
  beforeEach(() => {
    for (const fn of Object.values(actions) as Array<ReturnType<typeof vi.fn>>) fn.mockReset();
  });

  it("renders the permission message for a denied snapshot load", async () => {
    actions.getContractScenarioSnapshot.mockResolvedValue({ refused: true, diagnostic: forbidden });
    render(<ContractSimulatorWorkspace contractId="c1" />);
    expect(await screen.findByText(permissionText)).toBeTruthy();
  });

  it("renders the plan message for a tier-refused snapshot load", async () => {
    actions.getContractScenarioSnapshot.mockResolvedValue({
      refused: true,
      diagnostic: {
        severity: "error",
        code: "CONTRACT_SIMULATOR_TIER_REQUIRED",
        message: "English fallback",
        message_key: "msp/contracts:contractSimulator.errors.tierRequired",
      },
    });
    render(<ContractSimulatorWorkspace contractId="c1" />);
    expect(await screen.findByText(en.contractSimulator.errors.tierRequired)).toBeTruthy();
  });

  it("renders the permission message for a denied draft scenario", async () => {
    actions.getContractDraftSimulationScenario.mockResolvedValue({ refused: true, diagnostic: forbidden });
    render(<ContractDraftSimulator draft={{} as any} />);
    expect(await screen.findByText(permissionText)).toBeTruthy();
  });

  it("renders the permission message for a denied simulate, even when the baseline run succeeds", async () => {
    actions.runContractSimulation.mockResolvedValue({
      scenario_id: "s1",
      currency_code: "USD",
      horizon: { start_date: "", period_count: 0 },
      periods: [],
      diagnostics: [forbidden],
    });
    renderWorkspace();
    await act(async () => {
      fireEvent.click(runButton());
    });
    expect(await screen.findByText(permissionText)).toBeTruthy();
    expect(screen.queryByTestId("timeline")).toBeNull();
  });

  it.each(["recent", "replay"])("renders the permission message for a denied %s prefill", async (which) => {
    actions.getRecentContractSimulationAssumptions.mockResolvedValue({ refused: true, diagnostic: forbidden });
    actions.getContractSimulationReplayAssumptions.mockResolvedValue({ refused: true, diagnostic: forbidden });
    renderWorkspace();
    await act(async () => {
      fireEvent.click(await screen.findByTestId(which));
    });
    expect((await screen.findByTestId("prefill-error")).textContent).toBe(permissionText);
  });

  it("shows the generic failure, never the raw message, when actions throw", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    actions.getContractScenarioSnapshot.mockRejectedValue(new Error(RAW));
    actions.getContractDraftSimulationScenario.mockRejectedValue(new Error(RAW));
    actions.runContractSimulation.mockRejectedValue(new Error(RAW));
    actions.getRecentContractSimulationAssumptions.mockRejectedValue(new Error(RAW));
    actions.getContractSimulationReplayAssumptions.mockRejectedValue(new Error(RAW));

    const load = render(<ContractSimulatorWorkspace contractId="c1" />);
    expect(await screen.findByText(genericText)).toBeTruthy();
    load.unmount();

    const draft = render(<ContractDraftSimulator draft={{} as any} />);
    expect(await screen.findByText(genericText)).toBeTruthy();
    draft.unmount();

    renderWorkspace();
    await act(async () => {
      fireEvent.click(runButton());
    });
    expect(await screen.findByText(genericText)).toBeTruthy();
    for (const which of ["recent", "replay"]) {
      await act(async () => {
        fireEvent.click(screen.getByTestId(which));
      });
      await waitFor(() => expect(screen.getByTestId("prefill-error").textContent).toBe(genericText));
    }
    expect(document.body.textContent).not.toContain(RAW);
    // The raw error stays available to developers in the browser console.
    expect(consoleError).toHaveBeenCalledWith(expect.stringContaining("failed"), expect.objectContaining({ message: RAW }));
    consoleError.mockRestore();
  });
});
