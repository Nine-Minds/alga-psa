// @vitest-environment jsdom
// The editor shows saved unit pricing (not the stale stored $1.00) and marks a
// what-if edit only when the user really changes a value.
import React from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { ScenarioLine, ScenarioLineService } from "@alga-psa/types";
import ScenarioPanel from "@ee/components/billing/simulator/ScenarioPanel";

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
