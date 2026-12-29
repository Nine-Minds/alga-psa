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

async function bill(
  member: ScenarioLineService,
  month: string,
  clientContractId = "cc-1",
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
    services: [member],
  };
  const timing: ResolvedBillingTiming = {
    duePosition: "advance",
    servicePeriodStart: `${month}-01`,
    servicePeriodEnd: `${month}-27`,
    servicePeriodStartExclusive: `${month}-01`,
    servicePeriodEndExclusive: `${month}-28`,
    coverageRatio: 1,
  };
  const diagnostics: SimulationDiagnostic[] = [];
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
      ? await source.recurringQuantity("product", timing)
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

describe("unit pricing on a line with its own recurring price", () => {
  const seats = (
    overrides: Partial<ScenarioUnitPricing> = {},
    serviceOverrides: Partial<ScenarioLineService> = {},
  ) => service("service", pricing([revision({ quantity: 10 })], overrides), serviceOverrides);
  const totalAt = async (member: ScenarioLineService, linePriceCents: number | null) =>
    (await bill(member, "2027-01", "cc-1", linePriceCents)).total;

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
