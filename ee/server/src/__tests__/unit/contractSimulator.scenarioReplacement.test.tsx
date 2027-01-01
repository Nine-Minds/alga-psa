// @vitest-environment jsdom
// The workspace and the real Contract changes panel together: replacing the
// pristine scenario must discard the bundle terms the panel remembered for it.
import React from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { ContractScenario } from "@alga-psa/types";
import { getContractScenarioSnapshot } from "@alga-psa/billing/actions/contractSimulationActions";
import ContractSimulatorWorkspace from "@ee/components/billing/simulator/ContractSimulatorWorkspace";

vi.mock("@alga-psa/ui/lib", () => ({
  useCurrencyFormat: () => ({ symbol: () => "$" }),
}));

vi.mock("@alga-psa/ui/lib/i18n/client", () => {
  const t = (key: string, options?: Record<string, unknown>) =>
    String(options?.defaultValue ?? key).replace(
      /\{\{(\w+)\}\}/g,
      (_match, name: string) => String(options?.[name]),
    );
  return {
    useOptionalI18n: () => ({ locale: "en" }),
    useTranslation: () => ({ t }),
    useFormatters: () => ({ formatCurrency: (v: number) => `$${v.toFixed(2)}` }),
  };
});

vi.mock("server/src/context/TierContext", () => ({
  useTierFeature: () => true,
}));

vi.mock("@alga-psa/billing/actions/contractSimulationActions", () => ({
  getContractScenarioSnapshot: vi.fn(),
  getContractSimulationReplayAssumptions: vi.fn(),
  getRecentContractSimulationAssumptions: vi.fn(),
  runContractSimulation: vi.fn(),
}));

vi.mock("@alga-psa/billing/actions/invoiceTemplates", () => ({
  getClientInvoiceTemplate: vi.fn(async () => null),
}));

vi.mock("@alga-psa/ui/components/Button", () => ({
  Button: ({
    children,
    variant: _variant,
    size: _size,
    ...props
  }: React.ButtonHTMLAttributes<HTMLButtonElement> & {
    variant?: string;
    size?: string;
  }) => <button {...props}>{children}</button>,
}));

vi.mock("@alga-psa/ui/components/CustomSelect", () => ({ default: () => null }));
vi.mock("@ee/components/billing/simulator/AssumptionsPanel", () => ({ default: () => null }));
vi.mock("@ee/components/billing/simulator/SimulationTimeline", () => ({ default: () => null }));
vi.mock("@ee/components/billing/simulator/SimulatedInvoiceDetail", () => ({ default: () => null }));
vi.mock("@ee/components/billing/simulator/ChargeExplanationPanel", () => ({ default: () => null }));

/** One fixed-fee service, saved as a per-unit service. */
const scenario = (lineName: string): ContractScenario =>
  ({
    client_binding: { kind: "client", client_id: "client-1", client_name: "Client" },
    currency_code: "USD",
    horizon: { period_count: 6 },
    lines: [
      {
        key: "line-1",
        contract_line_name: lineName,
        contract_line_type: "Fixed",
        billing_frequency: "monthly",
        billing_timing: "advance",
        cadence_owner: "client",
        custom_rate: null,
        enable_proration: false,
        enable_overtime: false,
        services: [
          {
            configuration_id: "cfg-support",
            service_id: "support",
            service_name: "Support",
            quantity: 3,
            configuration_quantity: 3,
            custom_rate: null,
            default_rate: 4_000,
            item_kind: "service",
            configuration: {
              configuration_type: "Fixed",
              base_rate: 7_500,
              base_rate_basis: "per_unit",
              pricing_basis: "unit",
            },
          },
        ],
      },
    ],
    available_services: [],
    pricing_schedules: [],
    discounts: [],
    adjustments: [],
    assumptions: {},
  }) as unknown as ContractScenario;

const chooseBasis = (value: "bundle" | "unit") =>
  fireEvent.change(
    screen.getByRole("combobox", { name: "How does this service price?" }),
    { target: { value } },
  );
const rateButton = () => document.getElementById("edit-rate-line-1-support")!;

/** Leaves $77.00 remembered as the service's bundle rate, with it billing per unit. */
const rememberBundleRate = () => {
  chooseBasis("bundle");
  fireEvent.click(rateButton());
  const input = document.getElementById("edit-rate-line-1-support-input")!;
  fireEvent.change(input, { target: { value: "77" } });
  fireEvent.blur(input);
  chooseBasis("unit");
};

describe("contract simulator scenario replacement", () => {
  it("keeps bundle terms across an identical rebuild and discards them on a new draft", async () => {
    const draft = scenario("Managed services");
    const { rerender } = render(<ContractSimulatorWorkspace initialScenario={draft} />);
    fireEvent.click(await screen.findByText("Edit rules"));
    rememberBundleRate();

    await act(async () => {
      rerender(<ContractSimulatorWorkspace initialScenario={structuredClone(draft)} />);
    });
    chooseBasis("bundle");
    expect(rateButton().textContent).toBe("$77.00");
    chooseBasis("unit");

    await act(async () => {
      rerender(
        <ContractSimulatorWorkspace initialScenario={scenario("Replacement")} />,
      );
    });
    expect(screen.getByDisplayValue("Replacement")).toBeTruthy();
    chooseBasis("bundle");
    expect(rateButton().textContent).not.toBe("$77.00");
  });

  it("discards bundle terms when another contract's snapshot is loaded", async () => {
    vi.mocked(getContractScenarioSnapshot).mockImplementation(async (contractId) =>
      scenario(contractId),
    );
    const { rerender } = render(<ContractSimulatorWorkspace contractId="first" />);
    fireEvent.click(await screen.findByText("Edit rules"));
    rememberBundleRate();

    await act(async () => {
      rerender(<ContractSimulatorWorkspace contractId="second" />);
    });
    // The loading state may have remounted the panel with its lines collapsed.
    const collapsed = screen.queryByText("Edit rules");
    if (collapsed) fireEvent.click(collapsed);
    expect(screen.getByDisplayValue("second")).toBeTruthy();
    chooseBasis("bundle");
    expect(rateButton().textContent).not.toBe("$77.00");
  });
});
