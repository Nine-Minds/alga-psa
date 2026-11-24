// @vitest-environment jsdom
import React, { useMemo, useState } from "react";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type {
  ScenarioLine,
  ScenarioLineService,
  ScenarioPricingSchedule,
  ScenarioDiscount,
  IBillingCharge,
} from "@alga-psa/types";
import ScenarioPanel from "@ee/components/billing/simulator/ScenarioPanel";
import { calculateContractBilling } from '@alga-psa/billing/lib/billing/domain';
import { applyScenarioDiscounts } from '../../lib/billing/simulator/applyScenarioDiscounts';

vi.mock("@alga-psa/ui/lib/i18n/client", () => ({
  useOptionalI18n: () => ({ locale: "en" }),
  useTranslation: () => ({
    t: (_key: string, options?: { defaultValue?: string }) =>
      options?.defaultValue ?? _key,
  }),
  useFormatters: () => ({
    formatCurrency: (value: number, currency: string) =>
      new Intl.NumberFormat("en-US", { style: "currency", currency }).format(
        value,
      ),
  }),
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

const usageService: ScenarioLineService = {
  configuration_id: "cfg-usage",
  service_id: "usage-1",
  service_name: "Managed endpoints",
  quantity: 1,
  custom_rate: 250,
  default_rate: 300,
  legacy_default_rate: 300,
  service_quantity: 1,
  service_custom_rate: null,
  configuration_quantity: 1,
  configuration_custom_rate: 250,
  tax_rate_id: null,
  item_kind: null,
  is_license: false,
  configuration: {
    configuration_type: "Usage",
    unit_of_measure: "endpoint",
    enable_tiered_pricing: false,
    minimum_usage: null,
    base_rate: 250,
    tiers: [],
  },
};

const initialLine: ScenarioLine = {
  key: "line-1",
  origin_contract_line_id: "line-1",
  contract_line_name: "Usage plan",
  contract_line_type: "Usage",
  billing_frequency: "monthly",
  billing_timing: "arrears",
  cadence_owner: "client",
  custom_rate: null,
  enable_proration: false,
  location_id: null,
  enable_overtime: false,
  overtime_threshold: null,
  overtime_rate: null,
  services: [usageService],
};

function Harness({
  initialSchedules = [],
  onSchedules,
  initialLines = [initialLine],
  initialDiscounts = [],
  onDiscounts,
}: {
  initialSchedules?: ScenarioPricingSchedule[];
  onSchedules?: (schedules: ScenarioPricingSchedule[]) => void;
  initialLines?: ScenarioLine[];
  initialDiscounts?: ScenarioDiscount[];
  onDiscounts?: (discounts: ScenarioDiscount[]) => void;
} = {}) {
  const pristine = useMemo(() => structuredClone(initialLines), []);
  const [lines, setLines] = useState(() => structuredClone(pristine));
  const [discounts, setDiscounts] = useState(initialDiscounts);
  const [schedules, setSchedulesState] =
    useState<ScenarioPricingSchedule[]>(initialSchedules);
  const setSchedules = (next: ScenarioPricingSchedule[]) => {
    setSchedulesState(next);
    onSchedules?.(next);
  };
  const modified = new Set(
    lines
      .filter(
        (line) =>
          JSON.stringify(line) !==
          JSON.stringify(
            pristine.find((candidate) => candidate.key === line.key),
          ),
      )
      .map((line) => line.key),
  );
  const onRateChange = (
    lineKey: string,
    serviceId: string | null,
    configurationType:
      | ScenarioLineService["configuration"]["configuration_type"]
      | null,
    cents: number | null,
  ) => {
    const next = structuredClone(lines);
    const line = next.find((candidate) => candidate.key === lineKey);
    if (!line) return;
    if (serviceId === null) line.custom_rate = cents;
    const service = line.services.find(
      (candidate) =>
        candidate.service_id === serviceId &&
        candidate.configuration.configuration_type === configurationType,
    );
    if (service?.configuration.configuration_type === "Usage") {
      service.configuration.base_rate = cents;
    }
    setLines(next);
  };
  return (
    <ScenarioPanel
      lines={lines}
      pristineLines={pristine}
      availableServices={[
        {
          service_id: "product-1",
          service_name: "Security license",
          currency_rate: 900,
          legacy_default_rate: 900,
          tax_rate_id: null,
          item_kind: "product",
          is_license: true,
        },
      ]}
      pricingSchedules={schedules}
      discounts={discounts}
      adjustments={[]}
      currencyCode="USD"
      modifiedLineKeys={modified}
      hasModifications={
        JSON.stringify(lines) !== JSON.stringify(pristine) ||
        schedules.length > 0
      }
      focusedLineKey={null}
      onRateChange={onRateChange}
      onResetAll={() => {
        setLines(structuredClone(pristine));
        setSchedules([]);
      }}
      onLinesChange={setLines}
      onPricingSchedulesChange={setSchedules}
      onDiscountsChange={(next) => { setDiscounts(next); onDiscounts?.(next); }}
      onAdjustmentsChange={vi.fn()}
    />
  );
}

describe("contract simulator ScenarioPanel", () => {
  it.each([
    ['percentage', 0.1, 90000, 95000],
    ['fixed', 10000, 90000, 90000],
  ] as const)("settles a saved %s line discount after selecting all lines and back", (discountType, value, allLinesNet, oneLineNet) => {
    const lines = ['a', 'b'].map((key) => ({ ...initialLine, key, contract_line_type: 'Fixed' as const,
      contract_line_name: key, custom_rate: 50000, services: [] }));
    let discounts: ScenarioDiscount[] = [{ discount_id: 'saved', source_identity: 'quote-converted',
      discount_name: 'Converted discount', discount_type: discountType, value, scope: 'line',
      contract_line_keys: ['a'], start_date: '2026-01-01T00:00:00Z', end_date: null }];
    const gross = calculateContractBilling({
      schemaVersion: 1, execution: { mode: 'simulate', tenantId: 'tenant', calculationId: 'test', asOf: '2026-01-15' },
      document: { clientId: 'client', currencyCode: 'USD', invoiceWindow: { start: '2026-01-01', endExclusive: '2026-02-01' } },
      obligations: [], taxContexts: {}, supplementalCharges: lines.map((line) => ({
        type: 'fixed', serviceId: 'service', serviceName: 'Fee', client_contract_line_id: line.key,
        client_contract_id: 'cc', quantity: 1, rate: 50000, total: 50000, tax_amount: 0, is_taxable: false,
        servicePeriodStart: '2026-01-01', servicePeriodEnd: '2026-01-31',
      } as IBillingCharge)),
    });
    render(<Harness initialLines={lines} initialDiscounts={discounts} onDiscounts={(next) => { discounts = next; }} />);
    fireEvent.click(screen.getByText('Advanced contract changes'));
    fireEvent.change(screen.getByLabelText('Discount line'), { target: { value: '' } });
    expect(discounts[0]).toMatchObject({ scope: 'contract', contract_line_keys: ['a', 'b'], source_identity: 'quote-converted' });
    expect(applyScenarioDiscounts(gross, discounts, 'tenant').subtotal).toBe(allLinesNet);
    fireEvent.change(screen.getByLabelText('Discount line'), { target: { value: 'b' } });
    expect(discounts[0]).toMatchObject({ scope: 'line', contract_line_keys: ['b'] });
    expect(applyScenarioDiscounts(gross, discounts, 'tenant').subtotal).toBe(oneLineNet);
  });

  it("T016 edits and resets the complete in-memory scenario surface", () => {
    render(<Harness />);

    expect(screen.getByText("Pricing schedules")).not.toBeVisible();
    fireEvent.click(screen.getByText("Edit rules"));
    fireEvent.change(screen.getByLabelText("Contract line name"), {
      target: { value: "Edited usage plan" },
    });
    fireEvent.change(screen.getByLabelText("Billing frequency"), {
      target: { value: "quarterly" },
    });
    // Usage lines always bill in arrears: no timing select, read-only value.
    expect(screen.queryByLabelText("Billing timing")).not.toBeInTheDocument();
    expect(screen.getByText("Bill in arrears")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Cadence owner"), {
      target: { value: "contract" },
    });
    fireEvent.click(
      screen
        .getByLabelText("Contract line name")
        .closest("div")!
        .parentElement!.querySelector('input[type="checkbox"]')!,
    );

    fireEvent.click(screen.getByText("tiered pricing"));
    fireEvent.click(screen.getByText("+ add tier"));
    expect(screen.getByLabelText("Tier minimum")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Tier rate"), {
      target: { value: "4.25" },
    });

    fireEvent.change(screen.getByLabelText("Add catalog service"), {
      target: { value: "product-1" },
    });
    expect(screen.getByText("Security license")).toBeInTheDocument();
    expect(screen.getAllByLabelText("Configuration type")[1]).toBeDisabled();
    expect(screen.queryByLabelText("Service quantity")).not.toBeInTheDocument();
    expect(
      screen.getByLabelText("License or product quantity"),
    ).toBeInTheDocument();
    const productRate = document.getElementById("edit-rate-line-1-product-1")!;
    fireEvent.click(productRate);
    const productRateInput = document.getElementById(
      "edit-rate-line-1-product-1-input",
    ) as HTMLInputElement;
    fireEvent.change(productRateInput, { target: { value: "12.34" } });
    fireEvent.blur(productRateInput);
    expect(
      document.getElementById("edit-rate-line-1-product-1"),
    ).toHaveTextContent("$12.34");

    fireEvent.click(screen.getByText("Advanced contract changes"));
    fireEvent.click(screen.getByText("+ add schedule"));
    expect(
      screen.getByLabelText("Schedule effective date"),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Reset" })).toBeEnabled();

    fireEvent.click(screen.getByRole("button", { name: "Reset" }));
    expect(screen.getByDisplayValue("Usage plan")).toBeInTheDocument();
    expect(screen.queryByText("Security license")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Reset all" }));
    expect(
      screen.queryByLabelText("Schedule effective date"),
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    expect(screen.queryByDisplayValue("Usage plan")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Add line" }));
    fireEvent.click(screen.getByText("Scenario line 1"));
    expect(screen.getByDisplayValue("Scenario line 1")).toBeInTheDocument();
    const addedLine = screen
      .getByDisplayValue("Scenario line 1")
      .closest("div")!;
    const resetAdded = within(addedLine).getByRole("button", { name: "Reset" });
    expect(resetAdded).toBeEnabled();
    fireEvent.click(resetAdded);
    expect(
      screen.queryByDisplayValue("Scenario line 1"),
    ).not.toBeInTheDocument();
  });

  it("preserves a pricing schedule's line scope through a rate edit", () => {
    // A scoped schedule prices its own line and outranks contract-wide rows, so
    // the scenario must never quietly widen one to the whole contract.
    const saved: ScenarioPricingSchedule[][] = [];
    render(
      <Harness
        initialSchedules={[
          {
            effective_date: "2026-11-01T00:00:00Z",
            end_date: null,
            custom_rate: 90000,
            contract_line_key: "line-1",
          },
        ]}
        onSchedules={(next) => saved.push(next)}
      />,
    );

    fireEvent.click(screen.getByText("Advanced contract changes"));
    expect(screen.queryByLabelText("Schedule line")).not.toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("Schedule rate"), {
      target: { value: "950" },
    });
    expect(saved.at(-1)).toEqual([
      expect.objectContaining({
        custom_rate: 95000,
        contract_line_key: "line-1",
      }),
    ]);


  });
});
