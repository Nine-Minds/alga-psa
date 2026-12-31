// @vitest-environment jsdom
// Choosing bundle or per-unit pricing for a fixed-fee service in the Contract
// changes panel, and switching back without leaving per-unit values behind.
import React, { useState } from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type {
  ScenarioCatalogService,
  ScenarioLine,
  ScenarioLineService,
} from "@alga-psa/types";
import ScenarioPanel from "@ee/components/billing/simulator/ScenarioPanel";

vi.mock("@alga-psa/ui/lib", () => ({
  useCurrencyFormat: () => ({ symbol: () => "$" }),
}));

vi.mock("@alga-psa/ui/lib/i18n/client", () => ({
  useOptionalI18n: () => ({ locale: "en" }),
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      String(options?.defaultValue ?? key).replace(
        /\{\{(\w+)\}\}/g,
        (_match, name: string) => String(options?.[name]),
      ),
  }),
  useFormatters: () => ({ formatCurrency: (v: number) => `$${v.toFixed(2)}` }),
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

const catalog = (currencyRate: number | null): ScenarioCatalogService => ({
  service_id: "device",
  service_name: "Managed device",
  currency_rate: currencyRate,
  legacy_default_rate: 999,
  tax_rate_id: null,
  item_kind: "service",
  is_license: false,
  unit_code: "C62",
  unit_of_measure: "Device",
});

const member = (overrides: Partial<ScenarioLineService> = {}): ScenarioLineService => ({
  configuration_id: "cfg-support",
  service_id: "support",
  service_name: "Support",
  quantity: 3,
  custom_rate: null,
  default_rate: 4_000,
  configuration_quantity: 3,
  configuration_custom_rate: null,
  tax_rate_id: null,
  item_kind: "service",
  is_license: false,
  configuration: {
    configuration_type: "Fixed",
    base_rate: 12_345,
    base_rate_basis: "share",
    pricing_basis: null,
  },
  ...overrides,
});

const fixedLine = (
  services: ScenarioLineService[] = [],
  overrides: Partial<ScenarioLine> = {},
): ScenarioLine => ({
  key: "line-1",
  origin_contract_line_id: "line-1",
  contract_line_name: "Managed services",
  contract_line_type: "Fixed",
  billing_frequency: "monthly",
  billing_timing: "advance",
  cadence_owner: "client",
  custom_rate: null,
  enable_proration: false,
  location_id: null,
  enable_overtime: false,
  overtime_threshold: null,
  overtime_rate: null,
  services,
  ...overrides,
});

/** The panel wired to state, with the workspace's rate handling for Fixed services. */
function renderPanel(initial: ScenarioLine, currencyRate: number | null = 5_000) {
  const state = {
    line: initial,
    replaceScenario: (_pristine: ScenarioLine, _working: ScenarioLine) => {},
  };
  // Stable until a replacement, like the workspace's pristine scenario.
  const initialLines = [initial];
  const Harness = () => {
    const [pristineLines, setPristineLines] = useState(initialLines);
    const [lines, setLines] = useState(initialLines);
    state.line = lines[0];
    state.replaceScenario = (pristine, working) => {
      act(() => {
        setPristineLines([pristine]);
        setLines([working]);
      });
    };
    return (
      <ScenarioPanel
        lines={lines}
        pristineLines={pristineLines}
        availableServices={[catalog(currencyRate)]}
        pricingSchedules={[]}
        discounts={[]}
        adjustments={[]}
        currencyCode="USD"
        modifiedLineKeys={new Set()}
        hasModifications
        focusedLineKey={null}
        onRateChange={(_lineKey, serviceId, _type, cents) => {
          const next = structuredClone(lines);
          const service = next[0].services.find((s) => s.service_id === serviceId)!;
          if (service.configuration.configuration_type === "Fixed") {
            service.configuration.base_rate = cents;
          }
          setLines(next);
        }}
        onResetAll={() => setLines(pristineLines)}
        onLinesChange={setLines}
        onPricingSchedulesChange={vi.fn()}
        onDiscountsChange={vi.fn()}
        onAdjustmentsChange={vi.fn()}
      />
    );
  };
  render(<Harness />);
  fireEvent.click(screen.getByText("Edit rules"));
  return state;
}

const addDevice = () =>
  fireEvent.change(screen.getByLabelText("Add catalog service"), {
    target: { value: "device" },
  });
const basisSelects = () =>
  screen.queryAllByRole("combobox", { name: "How does this service price?" }) as HTMLSelectElement[];
const chooseBasis = (value: "bundle" | "unit", index = 0) =>
  fireEvent.change(basisSelects()[index], { target: { value } });
const quantityInput = () => screen.getByLabelText("Recurring quantity") as HTMLInputElement;
const typeQuantity = (value: string) => {
  fireEvent.change(quantityInput(), { target: { value } });
  fireEvent.blur(quantityInput());
};
const rateButton = (serviceId: string) =>
  document.getElementById(`edit-rate-line-1-${serviceId}`) as HTMLButtonElement;
const editRate = (serviceId: string, value: string) => {
  fireEvent.click(rateButton(serviceId));
  const input = document.getElementById(`edit-rate-line-1-${serviceId}-input`)!;
  fireEvent.change(input, { target: { value } });
  fireEvent.blur(input);
};
const noPrice = "No USD price in the catalog. Enter a unit rate.";

describe("ScenarioPanel per-unit pricing", () => {
  it("adds a fixed-fee service to the bundle by default", () => {
    const state = renderPanel(fixedLine());
    addDevice();

    expect(basisSelects()[0].value).toBe("bundle");
    expect(screen.queryByLabelText("Recurring quantity")).toBeNull();
    expect(screen.getByText("Service base rate")).toBeTruthy();
    expect(state.line.services[0]).toMatchObject({ quantity: 1, configuration_quantity: 1 });
    expect(state.line.services[0].configuration).toEqual({
      configuration_type: "Fixed",
      base_rate: null,
    });
  });

  it("switches to per unit, prefilling the unit rate from the catalog price", () => {
    const state = renderPanel(fixedLine());
    addDevice();
    chooseBasis("unit");

    expect(state.line.services[0].configuration).toEqual({
      configuration_type: "Fixed",
      base_rate: 5_000,
      base_rate_basis: "per_unit",
      pricing_basis: "unit",
    });
    expect(screen.getByText("Unit rate")).toBeTruthy();
    expect(screen.queryByText("Service base rate")).toBeNull();
    expect(rateButton("device").textContent).toBe("$50.00");
    expect(quantityInput().value).toBe("1");
    expect(screen.queryByText(noPrice)).toBeNull();
  });

  it("writes quantity edits to both fields, keeps zero, and ignores a cleared field", () => {
    const state = renderPanel(fixedLine());
    addDevice();
    chooseBasis("unit");

    typeQuantity("12");
    expect(state.line.services[0]).toMatchObject({ quantity: 12, configuration_quantity: 12 });

    typeQuantity("");
    expect(state.line.services[0]).toMatchObject({ quantity: 12, configuration_quantity: 12 });
    expect(quantityInput().value).toBe("12");

    typeQuantity("2.9");
    expect(state.line.services[0].quantity).toBe(2);

    typeQuantity("0");
    expect(state.line.services[0]).toMatchObject({ quantity: 0, configuration_quantity: 0 });
    expect(quantityInput().value).toBe("0");
  });

  it("edits the unit rate", () => {
    const state = renderPanel(fixedLine());
    addDevice();
    chooseBasis("unit");
    editRate("device", "62.5");

    expect(state.line.services[0].configuration).toMatchObject({
      base_rate: 6_250,
      pricing_basis: "unit",
    });
  });

  it("asks for a unit rate when the catalog has no price in the currency", () => {
    renderPanel(fixedLine(), null);
    addDevice();
    expect(screen.queryByText(noPrice)).toBeNull();

    chooseBasis("unit");
    expect(screen.getByText(noPrice)).toBeTruthy();

    editRate("device", "10");
    expect(screen.queryByText(noPrice)).toBeNull();
  });

  it("does not ask for a unit rate when a configuration custom rate prices the service", () => {
    renderPanel(
      fixedLine([
        member({
          default_rate: null,
          configuration_custom_rate: 6_600,
          configuration: {
            configuration_type: "Fixed",
            base_rate: null,
            base_rate_basis: "per_unit",
            pricing_basis: "unit",
          },
        }),
      ]),
    );
    expect(rateButton("support").textContent).toContain("66");
    expect(screen.queryByText(noPrice)).toBeNull();
  });

  it("leaves a new service as never switched after returning to the bundle", () => {
    const state = renderPanel(fixedLine());
    addDevice();
    const added = structuredClone(state.line.services[0]);

    chooseBasis("unit");
    typeQuantity("12");
    editRate("device", "70");
    chooseBasis("bundle");

    expect(state.line.services[0]).toStrictEqual(added);
  });

  it("never reuses a saved share as a unit rate, and restores the saved terms", () => {
    const saved = fixedLine([member()]);
    const state = renderPanel(saved);

    chooseBasis("unit");
    expect(state.line.services[0].configuration).toMatchObject({
      base_rate: 4_000,
      base_rate_basis: "per_unit",
    });
    typeQuantity("12");
    chooseBasis("bundle");

    expect(JSON.stringify(state.line)).toBe(JSON.stringify(saved));
  });

  it("restores a saved per-unit service and keeps no unit values in the bundle", () => {
    const saved = fixedLine([
      member({
        quantity: 10,
        configuration_quantity: 10,
        configuration: {
          configuration_type: "Fixed",
          base_rate: 7_500,
          base_rate_basis: "per_unit",
          pricing_basis: "unit",
        },
        unit_pricing: {
          client_contract_id: null,
          catalog_prices: [],
          tenant_default_currency: "USD",
          legacy_catalog_rate_eligible: true,
          display_date: "2027-01-01",
          revisions: [
            {
              revision_id: "rev-1",
              client_contract_id: null,
              service_id: "support",
              config_id: "cfg-support",
              quantity: 4,
              unit_rate_cents: 8_000,
              price_policy: "override",
              version: 1,
              effective_period_start: "2027-01-01",
              created_at: null,
            },
          ],
        },
      }),
    ]);
    const state = renderPanel(saved);
    expect(quantityInput().value).toBe("4");

    typeQuantity("4");
    expect(state.line.services[0].unit_pricing?.quantity_edited).toBeUndefined();
    typeQuantity("20");
    expect(state.line.services[0].unit_pricing?.quantity_edited).toBe(true);
    expect(quantityInput().value).toBe("20");

    chooseBasis("bundle");
    expect(state.line.services[0].configuration).toEqual({
      configuration_type: "Fixed",
      base_rate: null,
    });
    expect(state.line.services[0]).toMatchObject({ quantity: 10, configuration_quantity: 10 });
    expect(state.line.services[0].unit_pricing).toBeUndefined();

    chooseBasis("unit");
    expect(state.line).toStrictEqual(saved);
  });

  it("forgets bundle edits made before Reset all", () => {
    const state = renderPanel(
      fixedLine([
        member({
          configuration: {
            configuration_type: "Fixed",
            base_rate: 7_500,
            base_rate_basis: "per_unit",
            pricing_basis: "unit",
          },
        }),
      ]),
    );
    chooseBasis("bundle");
    editRate("support", "77");
    expect(state.line.services[0].configuration).toMatchObject({ base_rate: 7_700 });
    chooseBasis("unit");

    fireEvent.click(screen.getByText("Reset all"));
    chooseBasis("bundle");

    expect(state.line.services[0].configuration).toEqual({
      configuration_type: "Fixed",
      base_rate: null,
    });
  });

  const perUnit = (): ScenarioLineService =>
    member({
      configuration: {
        configuration_type: "Fixed",
        base_rate: 7_500,
        base_rate_basis: "per_unit",
        pricing_basis: "unit",
      },
    });

  it("takes bundle terms from a replacement scenario, not the replaced one", () => {
    const state = renderPanel(fixedLine([member()]));
    chooseBasis("unit");

    const replacement = member({
      quantity: 8,
      configuration_quantity: 8,
      configuration: {
        configuration_type: "Fixed",
        base_rate: 22_000,
        base_rate_basis: "share",
        pricing_basis: null,
      },
    });
    state.replaceScenario(fixedLine([replacement]), fixedLine([perUnit()]));
    chooseBasis("bundle");

    expect(state.line.services[0]).toStrictEqual(replacement);
  });

  it("forgets the old draft's bundle terms when the replacement is per unit throughout", () => {
    const state = renderPanel(fixedLine([member()]));
    chooseBasis("unit");

    state.replaceScenario(fixedLine([perUnit()]), fixedLine([perUnit()]));
    chooseBasis("bundle");

    expect(state.line.services[0].configuration).toEqual({
      configuration_type: "Fixed",
      base_rate: null,
    });
  });

  it("keeps remembered bundle terms through ordinary edits", () => {
    const state = renderPanel(fixedLine([perUnit()]));
    chooseBasis("bundle");
    editRate("support", "77");
    chooseBasis("unit");

    typeQuantity("12");
    fireEvent.change(screen.getByLabelText("Contract line name"), {
      target: { value: "Renamed" },
    });
    chooseBasis("bundle");

    expect(state.line.services[0].configuration).toMatchObject({ base_rate: 7_700 });
  });

  it.each([
    ["Service billing method", "Hourly"],
    ["Line type", "Hourly"],
  ])("drops the unit quantity when the %s changes", (label, value) => {
    const state = renderPanel(fixedLine());
    addDevice();
    chooseBasis("unit");
    typeQuantity("12");

    fireEvent.change(screen.getByLabelText(label), { target: { value } });

    expect(state.line.services[0]).toMatchObject({ quantity: 1, configuration_quantity: 1 });
    expect(basisSelects()).toHaveLength(0);
  });

  it("offers no choice for products", () => {
    renderPanel(fixedLine([member({ item_kind: "product" })]));
    expect(basisSelects()).toHaveLength(0);
  });

  it.each(["Hourly", "Usage"] as const)("offers no choice on a %s line", (type) => {
    renderPanel(fixedLine([member()], { contract_line_type: type }));
    expect(basisSelects()).toHaveLength(0);
  });
});
