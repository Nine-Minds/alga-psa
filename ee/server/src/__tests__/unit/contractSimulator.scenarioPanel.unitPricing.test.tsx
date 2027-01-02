// @vitest-environment jsdom
// The editor shows saved unit pricing (not the stale stored $1.00) and marks a
// what-if edit only when the user really changes a value. A usage rate shows the
// rate the simulation calculates with.
import React from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { ScenarioLine, ScenarioLineService } from "@alga-psa/types";
import ScenarioPanel from "@ee/components/billing/simulator/ScenarioPanel";
import { draftContractToScenario } from "@ee/lib/billing/simulator/draftContractToScenario";
import { buildUsageServiceConfigMap } from "@ee/lib/billing/simulator/syntheticActivity";

// Draft scenarios are built without a database: one $2.00 catalog service.
vi.mock("@alga-psa/db", () => {
  const catalog = [
    { service_id: "backup", service_name: "backup", default_rate: 200, currency_rate: 200, tax_rate_id: null, item_kind: "service", is_license: false },
  ];
  const query: any = {
    where: () => query,
    first: async () => ({ client_id: "client-1", client_name: "Client" }),
    select: async () => catalog,
  };
  return { tenantDb: () => ({ table: () => query, tenantJoin: () => undefined, tenantJoinFirstMatching: (builder: unknown) => builder }) };
});

vi.mock("@alga-psa/shared/billingClients/billingSchedule", () => ({
  getClientBillingCycleAnchor: async () => ({
    billingCycle: "monthly",
    anchor: { dayOfMonth: 1, monthOfYear: null, dayOfWeek: null, referenceDate: null },
  }),
  loadClientBillingCycleHistory: async () => [],
}));

vi.mock("@alga-psa/ui/lib", () => ({
  useCurrencyFormat: () => ({ symbol: () => "$" }),
}));

vi.mock("@alga-psa/ui/lib/i18n/client", () => ({
  useOptionalI18n: () => ({ locale: "en" }),
  useTranslation: () => ({
    t: (_key: string, options?: { defaultValue?: string }) =>
      options?.defaultValue ?? _key,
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

const member = (serviceId: string, kind: "service" | "product"): ScenarioLineService => ({
  configuration_id: `cfg-${serviceId}`,
  service_id: serviceId,
  service_name: serviceId,
  quantity: 1,
  custom_rate: kind === "product" ? 100 : null,
  default_rate: 100,
  configuration_quantity: 1,
  configuration_custom_rate: kind === "product" ? 100 : null,
  tax_rate_id: null,
  item_kind: kind,
  is_license: false,
  configuration: { configuration_type: "Fixed", base_rate: 100, pricing_basis: "unit" },
  unit_pricing: {
    client_contract_id: null,
    catalog_prices: [],
    tenant_default_currency: "USD",
    legacy_catalog_rate_eligible: true,
    display_date: "2027-01-01",
    revisions: [
      {
        revision_id: `rev-${serviceId}`,
        client_contract_id: null,
        service_id: serviceId,
        config_id: `cfg-${serviceId}`,
        quantity: 4,
        unit_rate_cents: 7500,
        price_policy: "override",
        version: 1,
        effective_period_start: "2027-01-01",
        created_at: null,
      },
    ],
  },
});

const line: ScenarioLine = {
  key: "line-1",
  origin_contract_line_id: "line-1",
  contract_line_name: "Seats",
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
  services: [member("seat", "service"), member("laptop", "product")],
};

function renderPanel(rendered: ScenarioLine = line) {
  const onRateChange = vi.fn();
  const onLinesChange = vi.fn();
  render(
    <ScenarioPanel
      lines={[rendered]}
      pristineLines={[rendered]}
      availableServices={[]}
      pricingSchedules={[]}
      discounts={[]}
      adjustments={[]}
      currencyCode="USD"
      modifiedLineKeys={new Set()}
      hasModifications={false}
      focusedLineKey={null}
      onRateChange={onRateChange}
      onResetAll={vi.fn()}
      onLinesChange={onLinesChange}
      onPricingSchedulesChange={vi.fn()}
      onDiscountsChange={vi.fn()}
      onAdjustmentsChange={vi.fn()}
    />,
  );
  fireEvent.click(screen.getByText("Edit rules"));
  return { onRateChange, onLinesChange };
}

const rateButton = (serviceId: string) =>
  document.getElementById(`edit-rate-line-1-${serviceId}`) as HTMLButtonElement;

const editRate = (serviceId: string, value?: string) => {
  fireEvent.click(rateButton(serviceId));
  const input = document.getElementById(`edit-rate-line-1-${serviceId}-input`) as HTMLInputElement;
  if (value !== undefined) fireEvent.change(input, { target: { value } });
  fireEvent.blur(input);
};

describe("ScenarioPanel saved unit pricing", () => {
  it("shows the saved rate and quantity", () => {
    renderPanel();
    expect(rateButton("seat").textContent).toBe("$75.00");
    expect(rateButton("laptop").textContent).toBe("$75.00");
    const quantity = screen.getByLabelText("License or product quantity") as HTMLInputElement;
    expect(quantity.value).toBe("4");
  });

  it("does not record an edit when a rate is opened and left unchanged", () => {
    const { onRateChange, onLinesChange } = renderPanel();
    editRate("seat");
    editRate("laptop");
    expect(onRateChange).not.toHaveBeenCalled();
    expect(onLinesChange).not.toHaveBeenCalled();
  });

  it("marks a changed product rate or quantity as a what-if edit", () => {
    const { onRateChange, onLinesChange } = renderPanel();
    editRate("seat", "80");
    expect(onRateChange).toHaveBeenCalledWith("line-1", "seat", "Fixed", 8000);

    editRate("laptop", "80");
    expect(onLinesChange.mock.calls[0][0][0].services[1]).toMatchObject({
      custom_rate: 8000,
      unit_pricing: { rate_edited: true },
    });

    fireEvent.change(screen.getByLabelText("License or product quantity"), {
      target: { value: "9" },
    });
    expect(onLinesChange.mock.calls[1][0][0].services[1]).toMatchObject({
      quantity: 9,
      unit_pricing: { quantity_edited: true },
    });
  });
});

describe("ScenarioPanel on a line with its own recurring price", () => {
  const replaced = "Rate replaced by recurring line price";
  const pricedLine = (...services: ScenarioLineService[]): ScenarioLine => ({
    ...line,
    custom_rate: 50_000,
    services,
  });
  const flatMember = (serviceId: string, pricingBasis?: "bundle"): ScenarioLineService => ({
    ...member(serviceId, "service"),
    configuration: { configuration_type: "Fixed", base_rate: 100, pricing_basis: pricingBasis },
    unit_pricing: undefined,
  });

  it("keeps a unit service's saved rate editable", () => {
    const { onRateChange } = renderPanel(pricedLine(member("seat", "service")));
    expect(screen.queryByText(replaced)).toBeNull();
    expect(rateButton("seat").textContent).toBe("$75.00");

    editRate("seat", "80");
    expect(onRateChange).toHaveBeenCalledWith("line-1", "seat", "Fixed", 8000);
  });

  it("replaces only the bundle service's rate on a mixed line", () => {
    renderPanel(pricedLine(member("seat", "service"), flatMember("support", "bundle")));
    expect(rateButton("seat").textContent).toBe("$75.00");
    expect(rateButton("support")).toBeNull();
    const messages = screen.getAllByText(replaced);
    expect(messages).toHaveLength(1);
    expect(messages[0].parentElement).toBe(screen.getByText("support").parentElement);
  });

  it("replaces the rate of a Fixed service with no pricing basis", () => {
    renderPanel(pricedLine(flatMember("support")));
    expect(screen.getByText(replaced)).toBeTruthy();
    expect(rateButton("support")).toBeNull();
  });
});

describe("ScenarioPanel Fixed rate without saved pricing", () => {
  const fixed = (
    serviceId: string,
    pricingBasis: "unit" | undefined,
    overrides: Partial<ScenarioLineService> = {},
  ): ScenarioLineService => ({
    ...member(serviceId, "service"),
    unit_pricing: undefined,
    default_rate: 15_000,
    custom_rate: 9_000,
    configuration_custom_rate: 9_000,
    configuration: { configuration_type: "Fixed", base_rate: null, pricing_basis: pricingBasis },
    ...overrides,
  });
  const lineOf = (...services: ScenarioLineService[]): ScenarioLine => ({ ...line, services });

  it.each([
    ["a per-unit service's configuration custom rate", "unit", {}, "$90.00"],
    ["a per-unit service's base rate over its custom rate", "unit", {
      configuration: { configuration_type: "Fixed", base_rate: 8_000, pricing_basis: "unit" },
    }, "$80.00"],
    ["the catalog price for a service-row rate", "unit", {
      configuration_custom_rate: null, service_custom_rate: 9_000,
    }, "$150.00"],
    ["the catalog price for a bundle member's custom rate", undefined, {}, "$150.00"],
  ] as const)("shows %s", (_label, basis, overrides, shown) => {
    renderPanel(lineOf(fixed("seat", basis, overrides)));
    expect(rateButton("seat").textContent).toBe(shown);
  });

  it.each([
    ["a per-unit service", [fixed("seat", "unit")]],
    ["a bundle with several members", [fixed("seat", undefined), fixed("support", undefined)]],
    ["a service with no rate", [fixed("seat", undefined, { default_rate: null })]],
  ] as const)("records no edit when %s is opened and left unchanged", (_label, services) => {
    const { onRateChange } = renderPanel(lineOf(...services));
    for (const service of services) editRate(service.service_id);
    expect(onRateChange).not.toHaveBeenCalled();
  });

  it.each([
    ["changed", "80", 8_000],
    ["cleared", "", null],
  ] as const)("records a %s rate", (_label, value, cents) => {
    const { onRateChange } = renderPanel(lineOf(fixed("seat", "unit", {
      configuration: { configuration_type: "Fixed", base_rate: 7_000, pricing_basis: "unit" },
    })));
    editRate("seat", value);
    expect(onRateChange).toHaveBeenCalledWith("line-1", "seat", "Fixed", cents);
  });
});

describe("ScenarioPanel usage rate", () => {
  const usage = (configurationRate: number | null, baseRate: number | null, rowRate: number | null): ScenarioLineService => ({
    configuration_id: "cfg-backup",
    service_id: "backup",
    service_name: "backup",
    quantity: 1,
    custom_rate: configurationRate ?? rowRate,
    default_rate: 200,
    configuration_custom_rate: configurationRate,
    service_custom_rate: rowRate,
    tax_rate_id: null,
    item_kind: "service",
    is_license: false,
    configuration: {
      configuration_type: "Usage",
      unit_of_measure: "GB",
      enable_tiered_pricing: false,
      minimum_usage: null,
      base_rate: baseRate,
      tiers: [],
    },
  });
  const usageLine = (service: ScenarioLineService): ScenarioLine => ({
    ...line,
    contract_line_type: "Usage",
    services: [service],
  });
  const calculated = (rendered: ScenarioLine) =>
    buildUsageServiceConfigMap(rendered).get("backup")!.config.custom_rate ??
    rendered.services[0].default_rate;
  const draftLine = async (unitRate: number | null) => {
    const scenario = await draftContractToScenario({} as any, "tenant-1", {
      client_id: "client-1",
      contract_name: "Draft",
      start_date: "2027-01-01T00:00:00Z",
      billing_frequency: "monthly",
      currency_code: "USD",
      fixed_lines: [],
      product_services: [],
      hourly_services: [],
      usage_services: [{ service_id: "backup", unit_rate: unitRate ?? undefined }],
    } as any);
    return { ...scenario.lines[0], key: "line-1" };
  };
  const expectShown = (rendered: ScenarioLine, cents: number) => {
    const { onRateChange } = renderPanel(rendered);
    expect(calculated(rendered)).toBe(cents);
    // The amount only: the unit label differs between saved and draft lines.
    expect(rateButton("backup").textContent?.split("/")[0]).toBe(`$${(cents / 100).toFixed(2)}`);
    editRate("backup");
    expect(onRateChange).not.toHaveBeenCalled();
  };

  it.each([
    ["stored in both fields", 500, 500, null, 500],
    ["stored only in base_rate", null, 500, null, 200],
    ["stored only on the service row", null, null, 500, 200],
    ["stored as 0", 0, 500, null, 200],
  ] as const)("shows the calculated rate for a saved rate %s", (_label, custom, base, row, shown) => {
    expectShown(usageLine(usage(custom, base, row)), shown);
  });

  it.each([
    ["a rate", 700, 700],
    ["a $0 rate", 0, 200],
    ["no rate", null, 200],
  ] as const)("shows the calculated rate for a draft with %s", async (_label, unitRate, shown) => {
    expectShown(await draftLine(unitRate), shown);
  });

  it.each([
    ["changed", "9", 900],
    ["cleared", "", null],
    ["zeroed", "0", 0],
  ] as const)("records a %s rate", (_label, value, cents) => {
    const { onRateChange } = renderPanel(usageLine(usage(500, 500, null)));
    editRate("backup", value);
    expect(onRateChange).toHaveBeenCalledWith("line-1", "backup", "Usage", cents);
  });
});
