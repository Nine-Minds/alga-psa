// @vitest-environment jsdom
/**
 * A recurring charge's quantity IS its billed period. It travels to the screen as
 * structure, and the screen names it in the user's language.
 *
 * Before: the simulator assembled English prose server-side ("3 months", "1 week")
 * and presentation recognised a complete period label by looking for "month" in it.
 * A weekly client therefore read "1 1 week" (the quantity prefixed to a label that
 * was already complete), and every cadence read English inside a translated screen.
 */
import React from "react";
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { SimulatedInvoiceLine, SimulatedPeriod } from "@alga-psa/types";
import de from "../../../../../server/public/locales/de/msp/contracts.json";
import en from "../../../../../server/public/locales/en/msp/contracts.json";
import { buildSimulatedPeriod } from "@ee/lib/billing/simulator/loadSimulationCalculationInput";

type Resource = Record<string, unknown>;
let resource: Resource = en as Resource;

const lookup = (key: string): string | undefined => {
  let node: unknown = resource;
  for (const segment of key.split(".")) {
    node = node && typeof node === "object" ? (node as Resource)[segment] : undefined;
  }
  return typeof node === "string" ? node : undefined;
};

vi.mock("@alga-psa/ui/lib/i18n/client", () => ({
  useOptionalI18n: () => ({ locale: "en" }),
  useTranslation: () => ({
    // Plural-aware on purpose: a count-bearing key must resolve through its own
    // CLDR form, which is the whole reason the period is passed as a number.
    t: (key: string, options?: Record<string, unknown>) => {
      const count = options?.count as number | undefined;
      const plural =
        count === undefined ? undefined : lookup(`${key}_${count === 1 ? "one" : "other"}`);
      let value = String(plural ?? lookup(key) ?? options?.defaultValue ?? `MISSING:${key}`);
      for (const [name, replacement] of Object.entries(options ?? {})) {
        value = value.replaceAll(`{{${name}}}`, String(replacement));
      }
      return value;
    },
  }),
  useFormatters: () => ({
    formatCurrency: (value: number, currency: string) =>
      new Intl.NumberFormat("en-US", { style: "currency", currency }).format(value),
    formatDate: (value: string) => value.slice(0, 10),
  }),
}));

vi.mock("@alga-psa/ui/components/Button", () => ({
  Button: ({ children, ...props }: any) => <button {...props}>{children}</button>,
}));
vi.mock("@alga-psa/ui/components/Badge", () => ({
  Badge: ({ children }: { children: React.ReactNode }) => <span>{children}</span>,
}));
vi.mock("@alga-psa/billing/components/billing-dashboard/TemplateRenderer", () => ({
  TemplateRenderer: () => <div />,
}));

const { default: SimulatedInvoiceDetail } = await import(
  "@ee/components/billing/simulator/SimulatedInvoiceDetail"
);

/* --------------------- the label the engine-facing layer builds -------------- */

const window = { index: 0, startDate: "2026-11-02", endDateExclusive: "2026-11-09" };

const fixedObligation = (lineCycle: string, periodQuantity: { unit: string; count: number }) => ({
  obligationId: "fixed:L",
  tenantId: "t",
  contractLineId: "line-1",
  chargeFamily: "fixed",
  taxContextKey: "tax",
  facts: {},
  metadata: {
    lineCycle,
    quantityLabel: `${periodQuantity.count} ${periodQuantity.unit}${periodQuantity.count === 1 ? "" : "s"}`,
    periodQuantity,
  },
});

const calculation = {
  lines: [
    {
      lineKey: "fixed:L:svc",
      obligationId: "fixed:L",
      contractLineId: "draft-fixed",
      chargeFamily: "fixed",
      serviceId: "svc",
      description: "Managed services",
      quantity: 1,
      unitRate: 90000,
      netAmount: 90000,
      taxAmount: 0,
      grossAmount: 90000,
      servicePeriodStart: "2026-11-02",
      servicePeriodEnd: "2026-11-09",
      billingTiming: "advance",
      explanation: null,
    },
  ],
  sourceCharges: [undefined],
  subtotal: 90000,
  taxTotal: 0,
  total: 90000,
};

const periodFor = (lineCycle: string, periodQuantity: { unit: string; count: number }) =>
  buildSimulatedPeriod(
    { window, obligations: [fixedObligation(lineCycle, periodQuantity)] } as any,
    {
      scenario_id: "s",
      currency_code: "USD",
      adjustments: [],
      lines: [{ key: "draft-fixed", origin_contract_line_id: null }],
      invoice_schedule: { billing_cycle: lineCycle },
    } as any,
    null,
    { customer: {}, tenantClient: {} } as any,
    calculation as any,
  );

describe("simulated recurring quantity", () => {
  it("states a weekly period once, as structure plus a locale-less label", () => {
    const [line] = periodFor("weekly", { unit: "week", count: 1 }).lines;
    expect(line.quantity_label).toBe("1 week");
    expect(line.quantity_period).toEqual({ unit: "week", count: 1 });
  });

  it("states a bi-weekly and a quarterly period the same way", () => {
    expect(periodFor("bi-weekly", { unit: "week", count: 2 }).lines[0]).toMatchObject({
      quantity_label: "2 weeks",
      quantity_period: { unit: "week", count: 2 },
    });
    expect(periodFor("quarterly", { unit: "month", count: 3 }).lines[0]).toMatchObject({
      quantity_label: "3 months",
      quantity_period: { unit: "month", count: 3 },
    });
  });
});

/* --------------------- unit-priced fixed charges ------------------------------ */

type CatalogUnit = { unit_code?: string | null; unit_of_measure?: string | null };

/** One fixed obligation (one contract line) with a charge per member. */
const mixedLinePeriod = (
  members: Array<
    { serviceId: string; basis: "unit" | "bundle" | null | undefined; quantity: number } & CatalogUnit
  >,
) =>
  buildSimulatedPeriod(
    { window, obligations: [fixedObligation("monthly", { unit: "month", count: 1 })] } as any,
    {
      scenario_id: "s",
      currency_code: "USD",
      adjustments: [],
      lines: [
        {
          key: "draft-fixed",
          origin_contract_line_id: null,
          services: members.map(({ serviceId, unit_code, unit_of_measure }) => ({
            service_id: serviceId,
            unit_code,
            unit_of_measure,
          })),
        },
      ],
      invoice_schedule: { billing_cycle: "monthly" },
    } as any,
    null,
    { customer: {}, tenantClient: {} } as any,
    {
      ...calculation,
      lines: members.map(({ serviceId, quantity }) => ({
        ...calculation.lines[0],
        lineKey: `fixed:L:${serviceId}`,
        serviceId,
        quantity,
      })),
      sourceCharges: members.map(({ basis, quantity }) => ({
        type: "fixed",
        pricing_basis: basis,
        quantity,
      })),
    } as any,
  );

describe("simulated unit-priced quantity", () => {
  it.each([
    ["a known unit", 20, { unit_code: "C62", unit_of_measure: "User" }, "20 users", "C62", "User"],
    ["a known unit of one", 1, { unit_code: "C62", unit_of_measure: "users" }, "1 user", "C62", "User"],
    ["a custom unit, as entered", 30, { unit_code: "C62", unit_of_measure: "Endpoint" }, "30 Endpoint", "C62", "Endpoint"],
    ["a custom unit of one", 1, { unit_code: "C62", unit_of_measure: "Endpoint" }, "1 Endpoint", "C62", "Endpoint"],
    ["no unit", 20, {}, "20 units", "C62", "Each"],
    ["no unit, one", 1, { unit_code: null, unit_of_measure: null }, "1 unit", "C62", "Each"],
  ])("states the count for %s", (_name, quantity, unit, label, code, unitLabel) => {
    const period = mixedLinePeriod([{ serviceId: "svc", basis: "unit", quantity, ...unit }]);
    expect(period.lines[0].quantity_label).toBe(label);
    expect(period.lines[0]).not.toHaveProperty("quantity_period");
    expect(period.invoice_view_model.items[0]).toMatchObject({
      quantity,
      unit_code: code,
      unit_label: unitLabel,
    });
  });

  it("keeps the billed period for bundle and legacy members of a mixed line", () => {
    const period = mixedLinePeriod([
      { serviceId: "seats", basis: "unit", quantity: 20, unit_of_measure: "User" },
      { serviceId: "flat", basis: "bundle", quantity: 1, unit_of_measure: "User" },
      { serviceId: "legacy", basis: null, quantity: 4 },
      { serviceId: "fallback", basis: undefined, quantity: 1 },
    ]);
    expect(period.lines[0].quantity_label).toBe("20 users");
    for (const [index, line] of period.lines.entries()) {
      if (index === 0) continue;
      expect(line).toMatchObject({
        quantity_label: "1 month",
        quantity_period: { unit: "month", count: 1 },
      });
      expect(period.invoice_view_model.items[index]).not.toHaveProperty("unit_code");
      expect(period.invoice_view_model.items[index]).not.toHaveProperty("unit_label");
    }
  });
});

/* ------------------------------ the screen ---------------------------------- */

const invoiceLine = (overrides: Partial<SimulatedInvoiceLine>): SimulatedInvoiceLine => ({
  line_key: "line-1",
  service_id: "svc",
  service_name: "Managed services",
  charge_type: "fixed",
  quantity_label: "1 week",
  rate_label: "$900.00",
  quantity: 1,
  unit_price: 90000,
  net_amount: 90000,
  tax_amount: 0,
  total: 90000,
  explanation: null,
  billing_timing: "advance",
  ...overrides,
});

const screenPeriod = (lines: SimulatedInvoiceLine[]): SimulatedPeriod => ({
  index: 0,
  period_start: "2026-11-02T00:00:00Z",
  period_end: "2026-11-08T00:00:00Z",
  label: "Nov 2026",
  lines,
  subtotal: 90000,
  tax: 0,
  total: 90000,
  markers: [],
  invoice_view_model: {
    invoiceNumber: "SIM-1",
    issueDate: "2026-11-02",
    dueDate: "2026-11-08",
    currencyCode: "USD",
    customer: { name: "Client", address: "N/A" },
    tenantClient: null,
    items: [],
    subtotal: 90000,
    tax: 0,
    total: 90000,
  } as any,
});

const renderDetail = (lines: SimulatedInvoiceLine[]) =>
  render(
    <SimulatedInvoiceDetail
      period={screenPeriod(lines)}
      currencyCode="USD"
      selectedChargeKey={null}
      lineDeltas={[]}
      template={null}
      actualInvoice={null}
      onExplainLine={() => undefined}
    />,
  );

describe("SimulatedInvoiceDetail quantity column", () => {
  it("names the billed period in the active language", () => {
    resource = en as Resource;
    const { unmount } = renderDetail([
      invoiceLine({ quantity_period: { unit: "week", count: 1 } }),
      invoiceLine({
        line_key: "line-2",
        quantity_label: "3 months",
        quantity_period: { unit: "month", count: 3 },
      }),
    ]);
    expect(screen.getByText("1 week")).toBeTruthy();
    expect(screen.getByText("3 months")).toBeTruthy();
    unmount();

    resource = de as Resource;
    renderDetail([
      invoiceLine({ quantity_period: { unit: "week", count: 1 } }),
      invoiceLine({
        line_key: "line-2",
        quantity_label: "3 months",
        quantity_period: { unit: "month", count: 3 },
      }),
    ]);
    expect(screen.getByText("1 Woche")).toBeTruthy();
    expect(screen.getByText("3 Monate")).toBeTruthy();
    expect(screen.queryByText("1 week")).toBeNull();
  });

  it("leaves a non-period quantity (hours, units) as the label it arrives with", () => {
    resource = en as Resource;
    renderDetail([invoiceLine({ charge_type: "time", quantity_label: "2 hrs" })]);
    expect(screen.getByText("2 hrs")).toBeTruthy();
  });
});
