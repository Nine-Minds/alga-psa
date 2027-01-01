/**
 * Saved unit-pricing revisions in the simulator: each period bills the latest
 * revision effective at its service-period start, and a what-if edit replaces
 * the edited term.
 *
 * Pure: the scenario is built in memory and the tax ports are fakes.
 */

import { describe, expect, it } from "vitest";
import type {
  ContractScenario,
  ScenarioLine,
  ScenarioLineService,
  ScenarioUnitPricing,
  ScenarioUnitPricingRevision,
  SimulationDiagnostic,
} from "@alga-psa/types";
import type { ChargeComputeTaxContext } from "@alga-psa/billing/lib/billing/compute";
import type { ResolvedBillingTiming } from "@alga-psa/billing/lib/billing/domain";
import { calculateNormalizedContractCharge } from "@alga-psa/billing/lib/billing/domain/calculateContractCharge";
import {
  ScenarioChargeSource,
  createScenarioRunState,
} from "@ee/lib/billing/simulator/scenarioChargeSource";
import { reportMissingRecurringPrices } from "@ee/lib/billing/simulator/loadSimulationCalculationInput";

const NO_TAX: ChargeComputeTaxContext = {
  getTaxInfoFromService: () => ({ taxRegion: null, isTaxable: false }),
  getLocationTaxRegionCode: () => null,
  getClientDefaultTaxRegionCode: () => null,
  isTaxExemptForProfile: () => false,
  calculateTax: () => ({ taxRate: 0, taxAmount: 0 }),
};

const revision = (
  overrides: Partial<ScenarioUnitPricingRevision>,
): ScenarioUnitPricingRevision => ({
  revision_id: "rev-1",
  client_contract_id: null,
  service_id: "svc",
  config_id: "cfg",
  quantity: 1,
  unit_rate_cents: 7_500,
  price_policy: "override",
  version: 1,
  effective_period_start: "2027-01-01",
  created_at: null,
  ...overrides,
});

const pricing = (
  revisions: ScenarioUnitPricingRevision[],
  overrides: Partial<ScenarioUnitPricing> = {},
): ScenarioUnitPricing => ({
  revisions,
  client_contract_id: null,
  catalog_prices: [],
  tenant_default_currency: "USD",
  legacy_catalog_rate_eligible: true,
  display_date: "2027-01-01",
  ...overrides,
});

/** A service whose stored columns still say $1.00. */
function service(
  kind: "service" | "product",
  unitPricing: ScenarioUnitPricing,
  overrides: Partial<ScenarioLineService> = {},
): ScenarioLineService {
  return {
    configuration_id: "cfg",
    service_id: "svc",
    service_name: "Managed seat",
    quantity: 1,
    custom_rate: kind === "product" ? 100 : null,
    default_rate: 100,
    legacy_default_rate: 100,
    configuration_quantity: 1,
    configuration_custom_rate: kind === "product" ? 100 : null,
    tax_rate_id: null,
    item_kind: kind,
    is_license: false,
    configuration: { configuration_type: "Fixed", base_rate: 100, pricing_basis: "unit" },
    unit_pricing: unitPricing,
    ...overrides,
  };
}

interface BillOptions {
  /** Shared across calls, as the run's periods share one array. */
  diagnostics?: SimulationDiagnostic[];
  /** Overrides the default period within `month`. */
  period?: { start: string; endExclusive: string };
  /** Further members of the same line. */
  siblings?: ScenarioLineService[];
}

async function bill(
  member: ScenarioLineService,
  month: string,
  clientContractId = "cc-1",
  options: BillOptions = {},
  linePriceCents: number | null = null,
) {
  const line: ScenarioLine = {
    key: "line",
    origin_contract_line_id: "line",
    contract_line_name: "Seats",
    contract_line_type: "Fixed",
    billing_frequency: "monthly",
    billing_timing: "advance",
    cadence_owner: "client",
    custom_rate: linePriceCents,
    enable_proration: false,
    location_id: null,
    enable_overtime: false,
    overtime_threshold: null,
    overtime_rate: null,
    services: [member, ...(options.siblings ?? [])],
  };
  const { start, endExclusive } = options.period ?? { start: `${month}-01`, endExclusive: `${month}-28` };
  const timing: ResolvedBillingTiming = {
    duePosition: "advance",
    servicePeriodStart: start,
    servicePeriodEnd: `${month}-27`,
    servicePeriodStartExclusive: start,
    servicePeriodEndExclusive: endExclusive,
    coverageRatio: 1,
  };
  const diagnostics = options.diagnostics ?? [];
  const source = new ScenarioChargeSource({
    scenario: { contract_id: clientContractId, pricing_schedules: [], assumptions: {} } as unknown as ContractScenario,
    line,
    lineFacts: {
      tenantId: "tenant",
      clientId: "client",
      clientContractId,
      clientContractLineId: "line",
      contractLineId: "line",
      contractLineName: "Seats",
      contractLineType: "Fixed",
      billingTiming: "advance",
      currencyCode: "USD",
      locationId: null,
      customRate: linePriceCents,
      endDate: null,
      enableProration: false,
      isSystemManagedDefault: false,
    },
    client: { client_id: "client", is_tax_exempt: false },
    billingPeriod: { tenant: "tenant", startDate: timing.servicePeriodStart, endDate: timing.servicePeriodEndExclusive },
    timings: { line: timing },
    periodIndex: 0,
    taxPorts: NO_TAX,
    currencyCode: "USD",
    lineCycle: "monthly",
    diagnostics,
    run: createScenarioRunState(),
  });

  const supplied =
    member.item_kind === "product"
      ? await source.recurringQuantity(member.is_license ? "license" : "product", timing)
      : await source.fixed(timing);
  const charges = supplied
    ? calculateNormalizedContractCharge(supplied.facts, "simulate", supplied.taxContext).charges
    : [];
  return {
    total: charges.reduce((sum, charge) => sum + Number(charge.total), 0),
    diagnostics,
  };
}

const total = async (member: ScenarioLineService, month: string) => (await bill(member, month)).total;

describe.each(["service", "product"] as const)("saved unit pricing on a %s", (kind) => {
  it("bills the $75.00 revision for January 2027 over the stored $1.00", async () => {
    const member = service(kind, pricing([revision({})]));
    expect(await total(member, "2027-01")).toBe(7_500);
    expect(await total(member, "2026-12")).toBe(100);
  });

  it("applies a mid-horizon change of rate and quantity from its boundary only", async () => {
    const member = service(kind, pricing([
      revision({}),
      revision({ revision_id: "rev-2", quantity: 4, unit_rate_cents: 8_000, effective_period_start: "2027-03-01" }),
    ]));
    expect(await total(member, "2027-02")).toBe(7_500);
    expect(await total(member, "2027-03")).toBe(32_000);
    expect(await total(member, "2027-04")).toBe(32_000);
  });

  it("prices a catalog-policy revision from the catalog price effective in the period", async () => {
    const price = (rate: number, effective_date: string) => ({
      price_id: `price-${rate}`, service_id: "svc", currency_code: "USD", rate, effective_date,
      created_at: null, display_order: 0, is_retired: false,
    });
    const member = service(kind, pricing(
      [revision({ quantity: 2, price_policy: "catalog", unit_rate_cents: null })],
      { catalog_prices: [price(5_000, "2026-01-01"), price(6_000, "2027-02-01")] },
    ));
    expect(await total(member, "2027-01")).toBe(10_000);
    expect(await total(member, "2027-02")).toBe(12_000);
  });

  it("omits and reports a period with no price instead of billing zero", async () => {
    const member = service(
      kind,
      pricing([revision({ price_policy: "catalog", unit_rate_cents: null })], { tenant_default_currency: "EUR" }),
    );
    const result = await bill(member, "2027-01");
    expect(result.total).toBe(0);
    expect(result.diagnostics.map((d) => d.severity)).toEqual(["warning"]);
  });

  it("prefers the simulated assignment's revision and ignores a sibling's", async () => {
    const revisions = [
      revision({}),
      revision({ revision_id: "own", client_contract_id: "cc-1", unit_rate_cents: 6_000 }),
      revision({ revision_id: "sibling", client_contract_id: "cc-2", unit_rate_cents: 9_000 }),
    ];
    expect(await total(service(kind, pricing(revisions, { client_contract_id: "cc-1" })), "2027-01")).toBe(6_000);
    expect(await total(service(kind, pricing(revisions)), "2027-01")).toBe(7_500);
  });

  it("lets a what-if rate replace saved rates while saved quantities still apply", async () => {
    const member = service(kind, pricing(
      [revision({ quantity: 2 }), revision({ revision_id: "rev-2", quantity: 3, effective_period_start: "2027-03-01" })],
      { rate_edited: true },
    ), {
      custom_rate: 9_900,
      configuration_custom_rate: 9_900,
      configuration: { configuration_type: "Fixed", base_rate: 9_900, pricing_basis: "unit" },
    });
    expect(await total(member, "2027-01")).toBe(19_800);
    expect(await total(member, "2027-03")).toBe(29_700);
  });

  it("lets a what-if quantity replace saved quantities while saved rates still apply", async () => {
    const member = service(kind, pricing([revision({ quantity: 2 })], { quantity_edited: true }), {
      quantity: 10,
      configuration_quantity: 10,
    });
    expect(await total(member, "2027-01")).toBe(75_000);
  });
});

describe.each([
  ["per-unit service", "service", false],
  ["product", "product", false],
  ["license", "product", true],
] as const)("the missing-price warning for a %s", (_label, kind, isLicense) => {
  // USD is priced only by the February override; the catalog revisions have no
  // USD catalog price, so every other month is unpriced.
  const member = service(
    kind,
    pricing(
      [
        revision({ price_policy: "catalog", unit_rate_cents: null }),
        revision({ revision_id: "rev-2", effective_period_start: "2027-03-01" }),
        revision({
          revision_id: "rev-3", price_policy: "catalog", unit_rate_cents: null,
          effective_period_start: "2027-04-01",
        }),
      ],
      { tenant_default_currency: "EUR" },
    ),
    { is_license: isLicense },
  );

  const billMonths = async (months: number[]) => {
    const diagnostics: SimulationDiagnostic[] = [];
    const totals: number[] = [];
    const iso = (month: number) => `2027-${String(month).padStart(2, "0")}-01`;
    for (const month of months) {
      const result = await bill(member, iso(month).slice(0, 7), "cc-1", {
        diagnostics,
        period: { start: iso(month), endExclusive: iso(month + 1) },
      });
      totals.push(result.total);
    }
    return { totals, diagnostics };
  };

  const warning = (periodStart: string, periodEnd: string, lastDay: string) => ({
    severity: "warning",
    line_key: "line",
    service_id: "svc",
    service_name: "Managed seat",
    message: `Managed seat has no USD price for ${periodStart} – ${lastDay}, so it is omitted there and the total is incomplete. Add a catalog or service rate to include it.`,
    message_key: "contractSimulator.diagnostics.missingPrice",
    message_params: { serviceName: "Managed seat", currencyCode: "USD", periodStart, periodEnd },
  });

  it("is keyed with the item and the exclusive period end", async () => {
    const { totals, diagnostics } = await billMonths([1]);
    expect(totals).toEqual([0]);
    expect(diagnostics).toEqual([warning("2027-01-01", "2027-02-01", "2027-01-31")]);
  });

  it("merges consecutive periods and does not repeat one", async () => {
    const { totals, diagnostics } = await billMonths([1, 2, 2, 1]);
    expect(totals).toEqual([0, 0, 0, 0]);
    expect(diagnostics).toEqual([warning("2027-01-01", "2027-03-01", "2027-02-28")]);
  });

  it("starts a new warning after a priced gap, keeping priced totals", async () => {
    const { totals, diagnostics } = await billMonths([2, 3, 4, 5]);
    expect(totals).toEqual([0, 7_500, 0, 0]);
    expect(diagnostics).toEqual([
      warning("2027-02-01", "2027-03-01", "2027-02-28"),
      warning("2027-04-01", "2027-06-01", "2027-05-31"),
    ]);
  });
});

describe("unit pricing on a line with its own recurring price", () => {
  const seats = (
    overrides: Partial<ScenarioUnitPricing> = {},
    serviceOverrides: Partial<ScenarioLineService> = {},
  ) => service("service", pricing([revision({ quantity: 10 })], overrides), serviceOverrides);
  const totalAt = async (member: ScenarioLineService, linePriceCents: number | null) =>
    (await bill(member, "2027-01", "cc-1", {}, linePriceCents)).total;

  it("bills quantity times the unit rate, ignoring the line price", async () => {
    expect(await totalAt(seats(), null)).toBe(75_000);
    expect(await totalAt(seats(), 50_000)).toBe(75_000);
  });

  it("applies a what-if unit rate", async () => {
    const edited = seats(
      { rate_edited: true },
      { configuration: { configuration_type: "Fixed", base_rate: 8_000, pricing_basis: "unit" } },
    );
    expect(await totalAt(edited, 50_000)).toBe(80_000);
  });
});

describe("a Fixed service with a custom rate and no saved pricing", () => {
  const CATALOG = 15_000;
  const CUSTOM = 9_000;
  const custom = (
    pricingBasis: "unit" | undefined,
    overrides: Partial<ScenarioLineService> = {},
  ) =>
    service("service", pricing([]), {
      unit_pricing: undefined,
      quantity: 3,
      configuration_quantity: 3,
      custom_rate: CUSTOM,
      configuration_custom_rate: CUSTOM,
      default_rate: CATALOG,
      legacy_default_rate: CATALOG,
      configuration: { configuration_type: "Fixed", base_rate: null, pricing_basis: pricingBasis },
      ...overrides,
    });
  const totalOf = async (member: ScenarioLineService, siblings: ScenarioLineService[] = []) =>
    (await bill(member, "2027-01", "cc-1", { siblings })).total;

  it("bills a per-unit member quantity times its configuration custom rate", async () => {
    expect(await totalOf(custom("unit"))).toBe(27_000);
  });

  it("bills the custom rate when there is no catalog price", async () => {
    expect(await totalOf(custom("unit", { default_rate: null, legacy_default_rate: null }))).toBe(27_000);
  });

  it("ignores a rate stored only on the service row", async () => {
    const member = custom("unit", { configuration_custom_rate: null, service_custom_rate: CUSTOM });
    expect(await totalOf(member)).toBe(45_000);
  });

  it("lets the base rate beat the custom rate", async () => {
    const member = custom("unit", {
      configuration: { configuration_type: "Fixed", base_rate: 8_000, pricing_basis: "unit" },
    });
    expect(await totalOf(member)).toBe(24_000);
  });

  it("lets an applicable saved revision beat both", async () => {
    const member = custom("unit", {
      unit_pricing: pricing([revision({ quantity: 2 })]),
      configuration: { configuration_type: "Fixed", base_rate: 8_000, pricing_basis: "unit" },
    });
    expect(await totalOf(member)).toBe(15_000);
  });

  it("prices a catalog-policy revision from the catalog, not the custom rate", async () => {
    // The revision, not the baseline columns, prices the period.
    const member = custom("unit", {
      unit_pricing: pricing(
        [revision({ quantity: 2, price_policy: "catalog", unit_rate_cents: null })],
        {
          catalog_prices: [{
            price_id: "price", service_id: "svc", currency_code: "USD", rate: CATALOG,
            effective_date: "2026-01-01", created_at: null, display_order: 0, is_retired: false,
          }],
        },
      ),
    });
    expect(await totalOf(member)).toBe(30_000);
  });

  it("leaves a bundle member at the catalog price, as real billing does", async () => {
    expect(await totalOf(custom(undefined))).toBe(45_000);
  });

  it("leaves a multi-member bundle at its members' catalog prices", async () => {
    const sibling = custom(undefined, {
      configuration_id: "cfg-b",
      service_id: "svc-b",
      custom_rate: null,
      configuration_custom_rate: null,
      default_rate: 2_000,
    });
    expect(await totalOf(custom(undefined), [sibling])).toBe(51_000);
  });
});

describe("the missing-price warning for a per-unit service without saved revisions", () => {
  const added = (overrides: Partial<ScenarioLineService> = {}) =>
    service("service", pricing([]), {
      unit_pricing: undefined,
      quantity: 3,
      configuration_quantity: 3,
      custom_rate: null,
      configuration_custom_rate: null,
      default_rate: null,
      legacy_default_rate: null,
      configuration: { configuration_type: "Fixed", base_rate: null, pricing_basis: "unit" },
      ...overrides,
    });

  it("warns once, merged across consecutive periods", async () => {
    const diagnostics: SimulationDiagnostic[] = [];
    for (const [month, next] of [["01", "02"], ["02", "03"], ["02", "03"]]) {
      const result = await bill(added(), `2027-${month}`, "cc-1", {
        diagnostics,
        period: { start: `2027-${month}-01`, endExclusive: `2027-${next}-01` },
      });
      expect(result.total).toBe(0);
    }
    expect(diagnostics).toEqual([expect.objectContaining({
      severity: "warning",
      service_id: "svc",
      message_key: "contractSimulator.diagnostics.missingPrice",
      message_params: {
        serviceName: "Managed seat", currencyCode: "USD",
        periodStart: "2027-01-01", periodEnd: "2027-03-01",
      },
    })]);
  });

  it.each([
    ["an entered rate", { configuration: { configuration_type: "Fixed", base_rate: 8_000, pricing_basis: "unit" } }, 24_000],
    ["a rate of 0", { configuration: { configuration_type: "Fixed", base_rate: 0, pricing_basis: "unit" } }, 0],
    ["quantity 0", { quantity: 0, configuration_quantity: 0 }, 0],
  ] as const)("stays quiet for %s", async (_label, overrides, expected) => {
    const result = await bill(added(overrides), "2027-01");
    expect(result.total).toBe(expected);
    expect(result.diagnostics).toEqual([]);
  });

  it("stays quiet for a bundle member", async () => {
    const member = added({ configuration: { configuration_type: "Fixed", base_rate: null } });
    const result = await bill(member, "2027-01", "cc-1", {}, 50_000);
    expect(result.total).toBe(50_000);
    expect(result.diagnostics).toEqual([]);
  });
});

describe.each([
  ["product", false, "contractSimulator.diagnostics.missingProductPrice"],
  ["license", true, "contractSimulator.diagnostics.missingLicensePrice"],
] as const)("the line warning for a %s with no price", (chargeType, isLicense, messageKey) => {
  const unpriced = service("product", pricing([]), {
    is_license: isLicense,
    custom_rate: null,
    default_rate: null,
    unit_pricing: undefined,
  });
  const lineWarnings = (member: ScenarioLineService) => {
    const diagnostics: SimulationDiagnostic[] = [];
    reportMissingRecurringPrices(
      {
        key: "line",
        cadence_owner: "client",
        billing_frequency: "monthly",
        services: [member],
      } as unknown as ScenarioLine,
      diagnostics,
      "USD",
    );
    return diagnostics;
  };

  it("names the item and currency under its own message key", () => {
    expect(lineWarnings(unpriced)).toEqual([{
      severity: "warning",
      line_key: "line",
      service_id: "svc",
      service_name: "Managed seat",
      message: `Managed seat has no USD ${chargeType} price. Add a catalog or service rate to include it.`,
      message_key: messageKey,
      message_params: { serviceName: "Managed seat", currencyCode: "USD" },
    }]);
  });

  it.each([
    ["a price", { default_rate: 100 }],
    ["saved unit pricing", { unit_pricing: pricing([]) }],
  ])("stays quiet for an item with %s", (_label, overrides) => {
    expect(lineWarnings({ ...unpriced, ...overrides })).toEqual([]);
  });
});
