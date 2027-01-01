// @vitest-environment jsdom
import React, { useMemo, useState } from "react";
import { fireEvent, render, screen, within } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { describe, expect, it, vi } from "vitest";
import type {
  ScenarioLine,
  ScenarioLineService,
  ScenarioPricingSchedule,
  ScenarioDiscount,
  IBillingCharge,
  ContractScenario,
  SimulationDiagnostic,
} from "@alga-psa/types";
import ScenarioPanel from "@ee/components/billing/simulator/ScenarioPanel";
import { calculateContractBilling } from '@alga-psa/billing/lib/billing/domain';
import type { ResolvedBillingTiming } from "@alga-psa/billing/lib/billing/domain";
import { calculateNormalizedContractCharge } from "@alga-psa/billing/lib/billing/domain/calculateContractCharge";
import { ScenarioChargeSource, createScenarioRunState } from "@ee/lib/billing/simulator/scenarioChargeSource";
import { assumptionKey, setHourlyCustomRate, setUsageCustomRate } from "@ee/lib/billing/simulator/syntheticActivity";
import { applyScenarioDiscounts } from '../../lib/billing/simulator/applyScenarioDiscounts';

vi.mock("@alga-psa/ui/lib/i18n/client", () => ({
  useOptionalI18n: () => ({ locale: "en" }),
  useTranslation: () => ({
    t: (_key: string, options?: { defaultValue?: string; [key: string]: unknown }) =>
      (options?.defaultValue ?? _key).replace(
        /\{\{(\w+)\}\}/g,
        (match, key: string) => String(options?.[key] ?? match),
      ),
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
  clientBillingCycle = null,
  onLines,
  initialSchedules = [],
  onSchedules,
  initialLines = [initialLine],
  initialDiscounts = [],
  onDiscounts,
  currencyCode = 'USD',
  catalogUnit = {},
}: {
  clientBillingCycle?: string | null;
  onLines?: (lines: ScenarioLine[]) => void;
  initialSchedules?: ScenarioPricingSchedule[];
  onSchedules?: (schedules: ScenarioPricingSchedule[]) => void;
  initialLines?: ScenarioLine[];
  initialDiscounts?: ScenarioDiscount[];
  onDiscounts?: (discounts: ScenarioDiscount[]) => void;
  currencyCode?: string;
  catalogUnit?: { unit_code?: string; unit_of_measure?: string };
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
      setUsageCustomRate(service, cents);
    } else if (service?.configuration.configuration_type === "Hourly") {
      setHourlyCustomRate(service, cents);
    }
    onLines?.(next);
    setLines(next);
  };
  return (
    <>
    <div data-testid="schedule-state">{JSON.stringify(schedules)}</div>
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
          ...catalogUnit,
        },
      ]}
      pricingSchedules={schedules}
      discounts={discounts}
      adjustments={[]}
      currencyCode={currencyCode}
      clientBillingCycle={clientBillingCycle}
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
      onLinesChange={(next) => {
        onLines?.(next);
        setLines(next);
      }}
      onPricingSchedulesChange={setSchedules}
      onDiscountsChange={(next) => { setDiscounts(next); onDiscounts?.(next); }}
      onAdjustmentsChange={vi.fn()}
    />
    </>
  );
}

async function priceEditedLine(line: ScenarioLine, currencyCode: string, start = "2026-08-01") {
  const diagnostics: SimulationDiagnostic[] = [];
  const end = start === "2026-08-01" ? "2026-09-01" : "2026-10-01";
  const timing: ResolvedBillingTiming = {
    duePosition: "arrears", servicePeriodStart: start, servicePeriodEnd: end,
    servicePeriodStartExclusive: start, servicePeriodEndExclusive: end, coverageRatio: 1,
  };
  const scenario: ContractScenario = {
    scenario_id: "rate-editor", name: "Rate editor", contract_id: "contract",
    is_system_managed_default: false,
    invoice_schedule: { billing_cycle: "monthly", anchor: { day_of_month: 1, month_of_year: null, day_of_week: null, reference_date: null } },
    client_binding: { kind: "client", client_id: "client", client_name: "Client" },
    billing_frequency: "monthly", currency_code: currencyCode,
    contract_start_date: start, contract_end_date: null, lines: [line], pricing_schedules: [],
    assumptions: { [assumptionKey(line.key, line.services[0].service_id)]: { flat: 3 } },
    horizon: { start_date: start, period_count: 1 },
  };
  const source = new ScenarioChargeSource({
    scenario, line, diagnostics, currencyCode, periodIndex: 0,
    lineCycle: "monthly", run: createScenarioRunState(), timings: { line: timing },
    lineFacts: {
      tenantId: "tenant", clientId: "client", clientContractLineId: line.key,
      contractLineId: line.key, contractLineType: line.contract_line_type, currencyCode,
    },
    client: { client_id: "client" },
    billingPeriod: { tenant: "tenant", startDate: start, endDate: end },
    taxPorts: {
      getTaxInfoFromService: () => ({ taxRegion: null, isTaxable: false }),
      getLocationTaxRegionCode: () => null,
      getClientDefaultTaxRegionCode: () => null,
      isTaxExemptForProfile: () => true,
      calculateTax: () => ({ taxRate: 0, taxAmount: 0 }),
    },
  });
  const supplied = line.contract_line_type === "Hourly"
    ? await source.hourly(timing, null)
    : await source.usage(timing, []);
  const charges = supplied
    ? calculateNormalizedContractCharge(supplied.facts, "simulate", supplied.taxContext).charges
    : [];
  return { charges, diagnostics };
}

function editServiceRate(label: string, value: string, initialValue?: string) {
  fireEvent.click(screen.getByRole("button", { name: label }));
  const input = screen.getByRole<HTMLInputElement>("textbox", { name: label });
  if (initialValue !== undefined) expect(input.value).toBe(initialValue);
  fireEvent.change(input, { target: { value } });
  fireEvent.blur(input);
}

describe("contract simulator ScenarioPanel", () => {
  it.each([200, null])("inherits a dated Usage catalog rate of %s after entering zero", async (rate) => {
    let line: ScenarioLine = {
      ...initialLine,
      services: [{
        ...usageService,
        default_rate: rate,
        usage_catalog_prices: [
          { effective_date: "2026-09-01", rate },
          { effective_date: "2026-08-01", rate: 200 },
        ],
      }],
    };
    render(<Harness initialLines={[line]} onLines={([edited]) => { line = edited; }} />);
    fireEvent.click(screen.getByRole("button", { name: /Usage plan/ }));
    editServiceRate("Usage rate", "0", "2.50");
    expect(line.services[0].custom_rate).toBeNull();
    expect(screen.getByRole("button", { name: "Usage rate" }))
      .toHaveTextContent(rate === null ? "N/A" : "$2.00");
    expect((await priceEditedLine(line, "USD")).charges).toEqual([
      expect.objectContaining({ rate: 200, total: 600 }),
    ]);
    const september = await priceEditedLine(line, "USD", "2026-09-01");
    if (rate === null) {
      expect(september.charges).toEqual([]);
      expect(september.diagnostics).toEqual([
        expect.objectContaining({ message: expect.stringContaining("has no USD usage rate") }),
      ]);
    } else {
      expect(september.charges).toEqual([expect.objectContaining({ rate: 200, total: 600 })]);
    }
  });

  it("clears a saved hourly override and its base override, while preserving explicit zero", async () => {
    const savedLine: ScenarioLine = {
      ...initialLine,
      contract_line_name: "Hourly plan",
      contract_line_type: "Hourly",
      services: [{
        ...usageService,
        custom_rate: 7500,
        configuration_custom_rate: 7500,
        default_rate: 15000,
        hourly_catalog_prices: [
          { effective_date: "2026-09-01", rate: 15000 },
          { effective_date: "2026-08-01", rate: 12500 },
        ],
        configuration: {
          configuration_type: "Hourly",
          hourly_rate: 10000,
          minimum_billable_time: 0,
          round_up_to_nearest: 0,
          user_type_rates: [],
        },
      }],
    };
    let line = savedLine;
    const ratesAndTotals = async () => {
      const results = await Promise.all(
        ["2026-08-01", "2026-09-01"].map((start) => priceEditedLine(line, "USD", start)),
      );
      return results.map(({ charges }) => charges.map(({ rate, total }) => [rate, total]));
    };
    render(<Harness initialLines={[savedLine]} onLines={([edited]) => { line = edited; }} />);
    fireEvent.click(screen.getByRole("button", { name: /Hourly plan/ }));
    expect(await ratesAndTotals()).toEqual([[[10000, 30000]], [[10000, 30000]]]);

    editServiceRate("Hourly rate", "", "100.00");
    expect(await ratesAndTotals()).toEqual([[[12500, 37500]], [[15000, 45000]]]);
    expect(line.services[0]).toMatchObject({
      custom_rate: null,
      configuration_custom_rate: null,
      configuration: { hourly_rate: null },
    });
    expect(screen.getByRole("button", { name: "Hourly rate" })).toHaveTextContent("$150.00");

    editServiceRate("Hourly rate", "0", "150.00");
    expect(screen.getByRole("button", { name: "Hourly rate" })).toHaveTextContent("$0.00");
    expect(await ratesAndTotals()).toEqual([[[0, 0]], [[0, 0]]]);
    expect(savedLine.services[0]).toMatchObject({
      custom_rate: 7500,
      configuration_custom_rate: 7500,
      configuration: { hourly_rate: 10000 },
    });
  });

  it.each(["Hourly", "Usage"] as const)("prices and clears a JPY %s edit in whole yen", async (type) => {
    let line: ScenarioLine = {
      ...initialLine, contract_line_type: type,
      services: [{
        ...usageService, custom_rate: null, configuration_custom_rate: null, default_rate: 200,
        ...(type === "Hourly"
          ? {
              hourly_catalog_prices: [
                { effective_date: "2026-09-01", rate: 300 },
                { effective_date: "2026-08-01", rate: 200 },
              ],
              configuration: {
                configuration_type: "Hourly", hourly_rate: null,
                minimum_billable_time: 0, round_up_to_nearest: 0, user_type_rates: [],
              },
            }
          : {
              usage_catalog_prices: [
                { effective_date: "2026-09-01", rate: 300 },
                { effective_date: "2026-08-01", rate: 200 },
              ],
            }),
      }],
    };
    render(<Harness currencyCode="JPY" initialLines={[line]} onLines={([edited]) => { line = edited; }} />);
    fireEvent.click(screen.getByRole("button", { name: /Usage plan/ }));
    const label = `${type} rate`;
    editServiceRate(label, "125", "200");
    expect(screen.getByRole("button", { name: label })).toHaveTextContent("¥125");
    expect((await priceEditedLine(line, "JPY")).charges).toEqual([
      expect.objectContaining({ rate: 125, total: 375 }),
    ]);

    editServiceRate(label, "", "125");
    expect(screen.getByRole("button", { name: label })).toHaveTextContent("¥200");
    const rates = await Promise.all(["2026-08-01", "2026-09-01"].map((start) => priceEditedLine(line, "JPY", start)));
    expect(rates.map(({ charges }) => charges.map(({ rate, total }) => [rate, total])))
      .toEqual([[[200, 600]], [[300, 900]]]);
  });

  it("carries the catalog unit onto a service added in the simulator", () => {
    let lines: ScenarioLine[] = [];
    render(
      <Harness
        catalogUnit={{ unit_code: "C62", unit_of_measure: "Endpoint" }}
        onLines={(next) => { lines = next; }}
      />,
    );
    fireEvent.click(screen.getByText("Edit rules"));
    fireEvent.change(screen.getByLabelText("Add catalog service"), {
      target: { value: "product-1" },
    });
    expect(lines[0].services.find((service) => service.service_id === "product-1")).toMatchObject({
      unit_code: "C62",
      unit_of_measure: "Endpoint",
    });
  });

  it.each([
    { minimum: null, rounding: null },
    { minimum: 0, rounding: null },
    { minimum: null, rounding: 0 },
    { minimum: 0, rounding: 0 },
    { minimum: 30, rounding: 10 },
  ])("identifies only overridden hourly terms ($minimum/$rounding)", ({ minimum, rounding }) => {
    render(<Harness initialLines={[{
      ...initialLine,
      contract_line_type: "Hourly",
      minimum_billable_time: minimum,
      round_up_to_nearest: rounding,
      services: [{
        ...usageService,
        configuration: {
          configuration_type: "Hourly",
          hourly_rate: 12000,
          minimum_billable_time: 15,
          round_up_to_nearest: 10,
          user_type_rates: [],
        },
      }],
    }]} />);
    fireEvent.click(screen.getByText("Edit rules"));

    const minimumHint = screen.queryByText("The line's minimum replaces this service's minimum.");
    const roundingHint = screen.queryByText("The line's rounding replaces this service's rounding.");
    if (minimum !== null) expect(minimumHint).toBeVisible();
    else expect(minimumHint).not.toBeInTheDocument();
    if (rounding !== null) expect(roundingHint).toBeVisible();
    else expect(roundingHint).not.toBeInTheDocument();
  });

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

  it("heads every column of the discount table, scope included", () => {
    // The scope picker is the 4th of five grid columns: drop its label and the
    // trailing spacer slides under it, leaving the remove button unheaded.
    render(<Harness initialDiscounts={[{
      discount_id: 'd1', discount_name: 'Scenario discount', discount_type: 'percentage',
      value: 0.1, scope: 'contract', contract_line_keys: ['line-1'],
      start_date: '2026-01-01T00:00:00Z', end_date: null,
    }]} />);
    fireEvent.click(screen.getByText('Advanced contract changes'));
    const header = screen.getByText('Name').parentElement!;
    const row = header.nextElementSibling!;
    expect(header.children).toHaveLength(row.children.length);
    expect(header.children[3]).toHaveTextContent('Applies to');
  });

  it("T016 edits and resets the complete in-memory scenario surface", () => {
    render(<Harness />);

    expect(screen.getByText("Pricing schedules")).not.toBeVisible();
    fireEvent.click(screen.getByText("Edit rules"));
    fireEvent.change(screen.getByLabelText("Contract line name"), {
      target: { value: "Edited usage plan" },
    });
    // Usage lines always bill in arrears: no timing select, read-only value.
    expect(screen.queryByLabelText("Billing timing")).not.toBeInTheDocument();
    expect(screen.getByText("Bill in arrears")).toBeInTheDocument();
    // The frequency is editable only once the line bills on the contract's own
    // schedule: on the client's schedule the simulation uses the client cycle.
    fireEvent.change(screen.getByLabelText("Billing schedule"), {
      target: { value: "contract" },
    });
    fireEvent.change(screen.getByLabelText("Billing frequency"), {
      target: { value: "quarterly" },
    });
    fireEvent.click(
      screen
        .getByLabelText("Contract line name")
        .closest("div")!
        .parentElement!.querySelector('input[type="checkbox"]')!,
    );

    fireEvent.click(screen.getByText("tiered pricing"));
    fireEvent.click(screen.getByRole("button", { name: "Add tier" }));
    expect(screen.getByLabelText("Tier minimum")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Tier rate"), {
      target: { value: "4.25" },
    });

    fireEvent.change(screen.getByLabelText("Add catalog service"), {
      target: { value: "product-1" },
    });
    expect(screen.getByText("Security license")).toBeInTheDocument();
    expect(screen.getAllByLabelText("Service billing method")[1]).toBeDisabled();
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
    expect(screen.getByRole("button", { name: "Add schedule" })).toBeDisabled();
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

  it.each(["weekly", "bi-weekly"])("resets %s when switching to contract cadence", (cycle) => {
    const seen: ScenarioLine[][] = [];
    render(<Harness clientBillingCycle={cycle} initialLines={[{ ...initialLine, billing_frequency: cycle }]}
      onLines={lines => seen.push(structuredClone(lines))} />);
    fireEvent.click(screen.getByText("Edit rules"));
    fireEvent.change(screen.getByLabelText("Billing schedule"), { target: { value: "contract" } });
    expect(seen.at(-1)![0]).toMatchObject({ cadence_owner: "contract", billing_frequency: "monthly" });
    const select = screen.getByLabelText("Billing frequency") as HTMLSelectElement;
    expect(Array.from(select.options).map(option => option.value)).toEqual(["monthly", "quarterly", "semi-annually", "annually"]);
  });

  it("states the client cycle instead of offering a frequency the simulation ignores", () => {
    const seen: ScenarioLine[][] = [];
    render(
      <Harness
        clientBillingCycle="quarterly"
        onLines={(lines) => seen.push(structuredClone(lines))}
      />,
    );
    expect(screen.getByText(/Usage · Quarterly ·/)).toBeInTheDocument();
    fireEvent.click(screen.getByText("Edit rules"));

    // The line invoices on the client's schedule, which the simulation bills on
    // the client cycle (prepaidBlockLedger reads invoice_schedule.billing_cycle),
    // so no frequency is offered and the cycle is named.
    expect(screen.queryByLabelText("Billing frequency")).not.toBeInTheDocument();
    expect(screen.getByTestId("scenario-line-client-cycle-line-1")).toHaveTextContent(
      "Quarterly",
    );
    expect(
      screen.getByText(
        'To bill on a different frequency, set "Billing schedule" to "Use contract line schedule".',
      ),
    ).toBeInTheDocument();

    // Moving the line onto the contract's own schedule hands the frequency back.
    fireEvent.change(screen.getByLabelText("Billing schedule"), {
      target: { value: "contract" },
    });
    expect(screen.getByLabelText("Billing frequency")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Billing frequency"), {
      target: { value: "annually" },
    });
    expect(seen.at(-1)![0].billing_frequency).toBe("annually");

    // Moving it back stores the client's cycle, like the contract line editor.
    fireEvent.change(screen.getByLabelText("Billing schedule"), {
      target: { value: "client" },
    });
    expect(seen.at(-1)![0]).toMatchObject({
      cadence_owner: "client",
      billing_frequency: "quarterly",
    });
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

function fixedLine(key: string, itemKind = 'service', basis: 'unit' | 'bundle' = 'bundle'): ScenarioLine {
  return {
    ...initialLine, key, contract_line_name: key, contract_line_type: 'Fixed',
    services: [{ ...usageService, item_kind: itemKind, configuration: {
      configuration_type: 'Fixed', pricing_basis: basis, base_rate: 50000,
    } as any }],
  };
}

function scheduleState() {
  return JSON.parse(screen.getByTestId('schedule-state').textContent!);
}

describe('simulator schedule line selection', () => {
  // The first “Applies to” picker adds a schedule. The remaining pickers edit the rows in order.
  it.each([
    ['JPY', '900', '950', 950],
    ['KWD', '0.900', '0.951', 951],
    ['USD', '9.00', '9.51', 951],
  ])('round-trips schedule edits in %s minor units', (currencyCode, displayed, edited, stored) => {
    render(<Harness currencyCode={currencyCode} initialLines={[fixedLine('line-a'), fixedLine('line-b')]} initialSchedules={[
      { effective_date: '2026-06-01', end_date: null, custom_rate: 900 },
    ]} />);
    const input = screen.getByLabelText('Schedule rate');
    expect(input).toHaveValue(displayed);
    fireEvent.change(input, { target: { value: edited } });
    expect(scheduleState()[0]).toEqual({ effective_date: '2026-06-01', end_date: null, custom_rate: stored });
    expect(input).toHaveValue(edited);
    fireEvent.change(input, { target: { value: '' } });
    expect(scheduleState()[0].custom_rate).toBeNull();
    expect(input).toHaveValue('');
    fireEvent.change(input, { target: { value: '0' } });
    expect(scheduleState()[0].custom_rate).toBe(0);
    expect(input).toHaveValue('0');
    fireEvent.change(screen.getAllByLabelText('Applies to')[1], { target: { value: 'line-a' } });
    fireEvent.change(input, { target: { value: edited } });
    expect(scheduleState()[0]).toEqual({ effective_date: '2026-06-01', end_date: null, custom_rate: stored, contract_line_key: 'line-a' });
    expect(input).toHaveValue(edited);
  });

  it('preselects a non-product fallback service and excludes ineligible lines', () => {
    const fallback: ScenarioLine = {
      ...fixedLine('fallback'), custom_rate: 50000,
      services: [{ ...usageService, item_kind: 'service' }],
    };
    const unitOnly = fixedLine('units', 'service', 'unit');
    unitOnly.services.push({ ...usageService, item_kind: 'service' });
    render(<Harness initialLines={[
      fallback, unitOnly, initialLine,
      { ...fallback, key: 'product', contract_line_name: 'product', services: [{ ...usageService, item_kind: 'product' }] },
      { ...fallback, key: 'unknown', contract_line_name: 'unknown', services: [{ ...usageService, item_kind: null }] },
      { ...fixedLine('empty'), services: [] },
    ]} />);
    const picker = screen.getByLabelText('Applies to');
    expect(within(picker).getAllByRole('option').map((option) => option.textContent)).toEqual(['Select a fixed-fee line', 'fallback']);
    expect(picker).toHaveValue('fallback');
    fireEvent.click(screen.getByRole('button', { name: 'Add schedule' }));
    expect(scheduleState()[0].contract_line_key).toBe('fallback');
  });

  it('counts fallback lines in legacy warnings and offers them for explicit re-scoping', () => {
    const fallback: ScenarioLine = {
      ...fixedLine('fallback'), custom_rate: 50000,
      services: [{ ...usageService, item_kind: 'service' }],
    };
    render(<Harness initialLines={[fixedLine('line-a'), fixedLine('line-b'), fallback]} initialSchedules={[
      { effective_date: '2026-06-01', end_date: null, custom_rate: 90000 },
    ]} />);
    expect(screen.getByRole('status')).toHaveTextContent('fallback fee of $900.00 per active fixed-fee line per billing period (3 lines)');
    expect(screen.getByRole('button', { name: 'Add schedule' })).toBeDisabled();
    fireEvent.change(screen.getAllByLabelText('Applies to')[0], { target: { value: 'fallback' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add schedule' }));
    expect(scheduleState()[1].contract_line_key).toBe('fallback');
    expect(scheduleState()[0].contract_line_key).toBeUndefined();
    fireEvent.change(screen.getAllByLabelText('Applies to')[1], { target: { value: 'fallback' } });
    expect(scheduleState()[0].contract_line_key).toBe('fallback');
    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.queryByRole('option', { name: 'Whole contract' })).toBeNull();
  });

  it.each([
    ['JPY', '¥900'], ['KWD', 'KWD\u00a00.900'],
  ])('formats legacy schedule minor units in %s', (currencyCode, amount) => {
    render(<Harness currencyCode={currencyCode} initialLines={[fixedLine('line-a'), fixedLine('line-b')]} initialSchedules={[
      { effective_date: '2026-06-01', end_date: null, custom_rate: 900 },
    ]} />);
    expect(screen.getByRole('status').textContent).toContain(`fallback fee of ${amount} per active fixed-fee line per billing period (2 lines)`);
  });

  it('counts only active fixed-fee lines while retaining inactive schedule bindings', () => {
    render(<Harness initialLines={[
      { ...fixedLine('line-a'), is_active: true },
      { ...fixedLine('line-b'), is_active: true },
      { ...fixedLine('inactive'), is_active: false },
    ]} initialSchedules={[
      { effective_date: '2026-06-01', end_date: null, custom_rate: 90000 },
      { effective_date: '2026-06-01', end_date: null, custom_rate: 70000, contract_line_key: 'inactive' },
    ]} />);
    expect(screen.getByRole('status')).toHaveTextContent('fallback fee of $900.00 per active fixed-fee line per billing period (2 lines)');
    expect(screen.getAllByLabelText('Applies to')[2]).toHaveValue('inactive');
    fireEvent.change(screen.getAllByLabelText('Schedule rate')[1], { target: { value: '750' } });
    expect(scheduleState()[1]).toMatchObject({ contract_line_key: 'inactive', custom_rate: 75000 });
    expect(scheduleState()[0].contract_line_key).toBeUndefined();
  });

  it('marks only inactive lines, collapsed and expanded', () => {
    render(<Harness initialLines={[
      fixedLine('added'),
      { ...fixedLine('active'), is_active: true },
      { ...fixedLine('removed'), is_active: false },
    ]} />);
    const badges = () => screen.getAllByTestId(/^scenario-line-inactive-/).map((badge) => badge.dataset.testid);
    expect(badges()).toEqual(['scenario-line-inactive-removed']);
    expect(screen.getByTestId('scenario-line-inactive-removed')).toHaveTextContent('Inactive');
    fireEvent.click(screen.getByTestId('scenario-line-inactive-removed').closest('button')!);
    expect(badges()).toEqual(['scenario-line-inactive-removed']);
  });

  it('omits the multi-line effect when only one eligible line is active', () => {
    render(<Harness initialLines={[
      { ...fixedLine('active'), is_active: true },
      { ...fixedLine('inactive-fallback'), is_active: false, services: [{ ...usageService, item_kind: 'service' }] },
    ]} initialSchedules={[
      { effective_date: '2026-06-01', end_date: null, custom_rate: 90000 },
    ]} />);
    expect(screen.getByRole('status')).toHaveTextContent('Whole contract: fallback schedule for active fixed-fee lines.');
    expect(screen.getByRole('status')).not.toHaveTextContent('(2 lines)');
  });

  it('preselects the only eligible line and never authors whole-contract scope', () => {
    render(<Harness initialLines={[fixedLine('bundle'), fixedLine('product', 'product'), fixedLine('units', 'service', 'unit')]} />);
    const picker = screen.getByLabelText('Applies to');
    expect(picker).toHaveValue('bundle');
    expect(within(picker).queryByRole('option', { name: 'product' })).toBeNull();
    expect(within(picker).queryByRole('option', { name: 'units' })).toBeNull();
    expect(within(picker).queryByRole('option', { name: 'Whole contract' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Add schedule' }));
    expect(scheduleState()[0].contract_line_key).toBe('bundle');
  });

  it('requires a choice for multiple lines and identifies imported scope', () => {
    render(<Harness initialLines={[fixedLine('line-a'), fixedLine('line-b')]} initialSchedules={[
      { effective_date: '2026-06-01', end_date: null, custom_rate: 90000, contract_line_key: 'line-a' },
    ]} />);
    expect(screen.getAllByLabelText('Applies to')[1]).toHaveValue('line-a');
    expect(screen.getByRole('button', { name: 'Add schedule' })).toBeDisabled();
    fireEvent.change(screen.getAllByLabelText('Applies to')[0], { target: { value: 'line-b' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add schedule' }));
    expect(scheduleState().map((row: ScenarioPricingSchedule) => row.contract_line_key)).toEqual(['line-a', 'line-b']);
    fireEvent.change(screen.getAllByLabelText('Applies to')[1], { target: { value: 'line-b' } });
    expect(scheduleState()[0].contract_line_key).toBe('line-b');
  });

  it('qualifies the legacy fee when an overlapping line-specific schedule wins', () => {
    render(<Harness initialLines={[fixedLine('line-a'), fixedLine('line-b')]} initialSchedules={[
      { effective_date: '2026-06-01', end_date: null, custom_rate: 90000 },
      { effective_date: '2026-06-01', end_date: null, custom_rate: 70000, contract_line_key: 'line-a' },
    ]} />);
    expect(screen.getByRole('status')).toHaveTextContent('fallback fee of $900.00');
    expect(screen.getByRole('status')).toHaveTextContent('Line-specific schedules take precedence.');
    expect(screen.getByRole('status')).not.toHaveTextContent('each of the 2 fixed-fee lines bills');
    expect(screen.getAllByLabelText('Schedule rate')[1]).toHaveValue('700.00');
    expect(scheduleState()[0].contract_line_key).toBeUndefined();
  });

  it('flags legacy scope with eligible counts and preserves it until explicitly re-scoped', () => {
    render(<Harness initialLines={[fixedLine('line-a'), fixedLine('line-b'), fixedLine('product', 'product')]} initialSchedules={[
      { effective_date: '2026-06-01', end_date: null, custom_rate: 90000 },
    ]} />);
    expect(screen.getByRole('status')).toHaveTextContent('fallback fee of $900.00 per active fixed-fee line per billing period (2 lines)');
    fireEvent.change(screen.getByLabelText('Schedule rate'), { target: { value: '950' } });
    expect(scheduleState()[0].contract_line_key).toBeUndefined();
    fireEvent.change(screen.getAllByLabelText('Applies to')[1], { target: { value: 'line-a' } });
    expect(scheduleState()[0].contract_line_key).toBe('line-a');
    expect(screen.queryByRole('option', { name: 'Whole contract' })).toBeNull();
  });

  it('disables authoring when no bundle fee exists', () => {
    render(<Harness initialLines={[fixedLine('product', 'product'), { ...fixedLine('empty'), services: [] }]} />);
    expect(screen.getByRole('button', { name: 'Add schedule' })).toBeDisabled();
    expect(screen.getByText('This contract has no fixed-fee line, so a pricing schedule has nothing to reprice.')).toBeInTheDocument();
  });
});

it("edits one line-owned pool for all its members and can still add an unpooled overlay", () => {
  const other = { ...usageService, service_id: "usage-2", service_name: "Other endpoints" };
  const unpooled = { ...usageService, service_id: "usage-3", service_name: "Extra endpoints" };
  const pool = {
    pool_id: "shared", pool_name: "Shared allowance", covers_all_services: false,
    total_minutes: 10, billing_period: "monthly", overage_rate: 1500,
    allow_rollover: true, after_hours_multiplier: 2, business_hours_schedule_id: "schedule",
    members: [
      { service_id: usageService.service_id, burn_multiplier: 1 },
      { service_id: other.service_id, burn_multiplier: 2 },
    ],
  };
  const line = { ...initialLine, services: [usageService, other, unpooled], pools: [pool] };
  const onLines = vi.fn();
  render(<Harness initialLines={[line]} onLines={onLines} />);
  fireEvent.click(screen.getByText("Usage plan"));
  const edit = screen.getAllByRole("button", { name: "Edit included pool" });
  expect(edit).toHaveLength(2);
  fireEvent.click(edit[0]);
  expect(screen.getByRole("textbox", { name: "Included units" })).toHaveValue("10");
  expect(screen.getByRole("textbox", { name: "Overage per unit (USD)" })).toHaveValue("15.00");
  expect(screen.getByLabelText("Roll over unused allowance")).toBeChecked();
  fireEvent.change(screen.getByRole("textbox", { name: "Included units" }), { target: { value: "20" } });
  fireEvent.click(screen.getByRole("button", { name: "Apply to simulation" }));
  expect(onLines).toHaveBeenLastCalledWith([{ ...line, pools: [{ ...pool, total_minutes: 20 }] }]);
  fireEvent.click(screen.getAllByRole("button", { name: "Edit included pool" })[1]);
  expect(screen.getByRole("textbox", { name: "Included units" })).toHaveValue("20");
  fireEvent.click(document.getElementById("cancel-scenario-pool-edit")!);
  fireEvent.click(screen.getByRole("button", { name: "Add included units" }));
  const [updated] = onLines.mock.lastCall![0];
  expect(updated.pools).toEqual([{ ...pool, total_minutes: 20 }]);
  expect(updated.services.filter((service: ScenarioLineService) =>
    service.configuration.configuration_type === "Bucket"
  )).toEqual([expect.objectContaining({ service_id: unpooled.service_id })]);
});
