import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { ContractDraftSimulationInput, ContractWizardFixedService } from "@alga-psa/types";
import { TestContext } from "@main-test-utils/testContext";
import { createTestService } from "@main-test-utils/billingTestHelpers";
import {
  draftContractToScenario,
  simulateContractScenario,
} from "@ee/lib/billing/simulator";
import { fixedServicesRecurringTotalCents } from "@alga-psa/billing/lib/fixedServiceBasis";

process.env.DB_PORT =
  process.env.DB_PORT === "6432" ? "5432" : process.env.DB_PORT;

type FixedItem = ContractWizardFixedService;

describe("Draft contract simulation – per-seat fixed services", () => {
  const helpers = TestContext.createHelpers();
  let context: TestContext;
  let user: string;
  let endpoint: string;
  let location: string;
  let flat: string;

  beforeAll(async () => {
    context = await helpers.beforeAll({
      runSeeds: true,
      clientName: "Draft per-seat client",
      userType: "internal",
    });
  }, 180_000);

  beforeEach(async () => {
    context = await helpers.beforeEach();
    user = await createTestService(context, { service_name: "Managed User", default_rate: 10_000 });
    endpoint = await createTestService(context, { service_name: "Managed Endpoint", default_rate: 5_000 });
    location = await createTestService(context, { service_name: "Managed Location", default_rate: 20_000 });
    flat = await createTestService(context, { service_name: "Flat bundle", default_rate: 1_000 });
  }, 60_000);

  afterAll(async () => {
    await helpers.afterAll();
  }, 60_000);

  const draft = (
    fixed_services: FixedItem[],
    { fixed_base_rate, ...overrides }: Partial<ContractDraftSimulationInput> & {
      fixed_base_rate?: number;
    } = {},
  ): ContractDraftSimulationInput => ({
    client_id: context.clientId,
    contract_name: "Per-seat draft",
    start_date: "2025-05-01T00:00:00Z",
    billing_frequency: "monthly",
    currency_code: "USD",
    enable_proration: false,
    fixed_lines: [
      {
        line_key: "draft-line-1",
        enable_proration: false,
        base_rate: fixed_base_rate ?? null,
        services: fixed_services,
      },
    ],
    product_services: [],
    hourly_services: [],
    usage_services: [],
    ...overrides,
  });

  async function simulatedFixedTotal(input: ContractDraftSimulationInput) {
    const scenario = await draftContractToScenario(context.db, context.tenantId, input);
    const result = await simulateContractScenario(context.db, context.tenantId, scenario);
    const period = result.periods.find((p) => p.lines.some((l) => l.charge_type === "fixed"));
    expect(period).toBeDefined();
    const lines = period!.lines.filter((l) => l.charge_type === "fixed");
    return {
      total: lines.reduce((sum, l) => sum + l.net_amount, 0),
      byService: new Map(lines.map((l) => [l.service_id, l.net_amount])),
    };
  }

  const unit = (service_id: string, quantity: number, unit_rate: number | null): FixedItem => ({
    service_id,
    quantity,
    pricing_basis: "unit",
    unit_rate,
  });

  it("a draft scenario carries no billing identity (nothing is assigned yet)", async () => {
    const scenario = await draftContractToScenario(
      context.db,
      context.tenantId,
      draft([unit(user, 1, 1_000)]),
    );
    expect(scenario.billing_identity).toBeNull();
  });

  it("charges the overridden unit rate and an explicit zero, matching the wizard review ($3,300)", async () => {
    const items = [unit(user, 20, 9_000), unit(endpoint, 30, 5_000), unit(location, 0, 20_000)];
    const { total, byService } = await simulatedFixedTotal(draft(items));
    expect(total).toBe(330_000);
    expect(total).toBe(fixedServicesRecurringTotalCents(items, null));
    expect(byService.get(user)).toBe(180_000);
    expect(byService.get(endpoint)).toBe(150_000);
    expect(byService.has(location)).toBe(false);
  });

  it("prices a default package from the catalog when no override is set ($3,900)", async () => {
    const items = [unit(user, 20, null), unit(endpoint, 30, null), unit(location, 2, null)];
    const { total } = await simulatedFixedTotal(draft(items));
    expect(total).toBe(390_000);
  });

  it("labels unit members with their count and unit, and bundle members with the period", async () => {
    for (const [serviceId, unitOfMeasure] of [[user, "User"], [endpoint, "Endpoint"]] as const) {
      await context.db("service_catalog")
        .where({ tenant: context.tenantId, service_id: serviceId })
        .update({ unit_code: "C62", unit_of_measure: unitOfMeasure });
    }
    const scenario = await draftContractToScenario(
      context.db,
      context.tenantId,
      draft(
        [
          { service_id: flat, quantity: 1, pricing_basis: "bundle" },
          unit(user, 20, 9_000),
          unit(endpoint, 30, null),
        ],
        { fixed_base_rate: 25_000 },
      ),
    );
    expect(scenario.lines[0].services).toEqual(expect.arrayContaining([
      expect.objectContaining({ service_id: endpoint, unit_code: "C62", unit_of_measure: "Endpoint" }),
    ]));
    expect(scenario.available_services).toEqual(expect.arrayContaining([
      expect.objectContaining({ service_id: user, unit_code: "C62", unit_of_measure: "User" }),
    ]));

    const result = await simulateContractScenario(context.db, context.tenantId, scenario);
    const period = result.periods.find((p) => p.lines.some((l) => l.charge_type === "fixed"))!;
    const byService = new Map(period.lines.map((line) => [line.service_id, line]));
    expect(byService.get(user)?.quantity_label).toBe("20 users");
    expect(byService.get(user)).not.toHaveProperty("quantity_period");
    expect(byService.get(endpoint)?.quantity_label).toBe("30 Endpoint");
    expect(byService.get(flat)).toMatchObject({
      quantity_label: "1 month",
      quantity_period: { unit: "month", count: 1 },
    });
    expect(period.invoice_view_model.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ description: "Managed Endpoint", quantity: 30, unit_code: "C62", unit_label: "Endpoint" }),
    ]));
  });

  it("bills a service added per unit in the Contract changes panel beside a bundle member", async () => {
    await context.db("service_catalog")
      .where({ tenant: context.tenantId, service_id: endpoint })
      .update({ unit_code: "C62", unit_of_measure: "Device" });
    const scenario = await draftContractToScenario(
      context.db,
      context.tenantId,
      draft([{ service_id: flat, quantity: 1, pricing_basis: "bundle" }], { fixed_base_rate: 25_000 }),
    );
    const catalog = scenario.available_services!.find((s) => s.service_id === endpoint)!;
    expect(catalog.currency_rate).toBe(5_000);
    // The shape ScenarioPanel leaves after add, "per unit", quantity 12 and a rate edit.
    scenario.lines[0].services.push({
      configuration_id: "scenario-config-1",
      service_id: catalog.service_id,
      service_name: catalog.service_name,
      quantity: 12,
      custom_rate: null,
      default_rate: catalog.currency_rate,
      legacy_default_rate: catalog.legacy_default_rate,
      service_quantity: 1,
      service_custom_rate: null,
      configuration_quantity: 12,
      configuration_custom_rate: null,
      tax_rate_id: catalog.tax_rate_id,
      item_kind: catalog.item_kind,
      is_license: catalog.is_license,
      unit_code: catalog.unit_code,
      unit_of_measure: catalog.unit_of_measure,
      configuration: {
        configuration_type: "Fixed",
        base_rate: 6_000,
        base_rate_basis: "per_unit",
        pricing_basis: "unit",
      },
    });

    const result = await simulateContractScenario(context.db, context.tenantId, scenario);
    const period = result.periods.find((p) => p.lines.some((l) => l.charge_type === "fixed"))!;
    const byService = new Map(period.lines.map((line) => [line.service_id, line]));
    expect(byService.get(endpoint)).toMatchObject({ quantity_label: "12 devices", net_amount: 72_000 });
    expect(byService.get(flat)).toMatchObject({ quantity_label: "1 month", net_amount: 25_000 });
    expect(period.lines.reduce((sum, line) => sum + line.net_amount, 0)).toBe(97_000);
  });

  it("reports a service with no price in the contract currency and totals the priced one", async () => {
    await context.db("service_prices").insert({
      tenant: context.tenantId,
      service_id: user,
      currency_code: "EUR",
      rate: 8_000,
      effective_date: "1970-01-01",
    });
    const scenario = await draftContractToScenario(
      context.db,
      context.tenantId,
      draft([unit(user, 10, null), unit(endpoint, 10, null)], { currency_code: "EUR" }),
    );
    const result = await simulateContractScenario(context.db, context.tenantId, scenario);

    expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    const period = result.periods.find((p) => p.lines.some((l) => l.charge_type === "fixed"))!;
    expect(period.lines.map((line) => line.service_id)).toEqual([user]);
    expect(period.lines.reduce((sum, line) => sum + line.net_amount, 0)).toBe(80_000);
    expect(result.diagnostics).toContainEqual(expect.objectContaining({
      severity: "warning",
      service_id: endpoint,
      message_key: "contractSimulator.diagnostics.missingPrice",
      message_params: expect.objectContaining({
        serviceName: "Managed Endpoint",
        currencyCode: "EUR",
      }),
    }));
  });

  it("splits the line base rate across allocation members only on a mixed line", async () => {
    const items: FixedItem[] = [
      { service_id: flat, quantity: 1, pricing_basis: "bundle" },
      unit(user, 5, 9_000),
      unit(endpoint, 0, null),
    ];
    const input = draft(items, { fixed_base_rate: 25_000 });
    const { total, byService } = await simulatedFixedTotal(input);
    expect(total).toBe(25_000 + 5 * 9_000);
    expect(total).toBe(fixedServicesRecurringTotalCents(items, 25_000));
    expect(byService.get(flat)).toBe(25_000);
    expect(byService.get(user)).toBe(45_000);
  });

  it.each([false, true])(
    "gives every simulated row of a mixed line its own breakdown (proration %s)",
    async (proration) => {
      const scenario = await draftContractToScenario(
        context.db,
        context.tenantId,
        draft(
          [
            { service_id: flat, quantity: 1, pricing_basis: "bundle" },
            unit(user, 10, 18_000),
            unit(endpoint, 3, 2_500),
          ],
          {
            fixed_base_rate: 36_000,
            // A mid-month start leaves the first period partially covered.
            start_date: proration ? "2025-05-16T00:00:00Z" : "2025-05-01T00:00:00Z",
          },
        ),
      );
      scenario.lines[0].enable_proration = proration;
      const result = await simulateContractScenario(context.db, context.tenantId, scenario);
      const period = result.periods.find((p) => p.lines.some((l) => l.charge_type === "fixed"))!;
      const byService = new Map(period.lines.map((line) => [line.service_id, line]));

      for (const [serviceId, name, quantity, rate, unitRate] of [
        [user, "Managed User", 10, 18_000, "$180.00"],
        [endpoint, "Managed Endpoint", 3, 2_500, "$25.00"],
      ] as const) {
        const line = byService.get(serviceId)!;
        const coverage = line.net_amount / (quantity * rate);
        expect(line).toMatchObject({ service_name: name, quantity });
        expect(line.explanation?.serviceName).toBe(name);
        expect(line.line_key).toBe(line.explanation?.chargeKey);
        expect(line.line_key.endsWith(`:${serviceId}`)).toBe(true);
        expect(line.explanation?.inputs).toEqual([
          { label: "Unit rate", value: unitRate },
          { label: "Quantity", value: String(quantity) },
        ]);
        const settled = line.explanation!.steps.filter((step) =>
          step.startsWith("Coverage settlement applied"),
        );
        expect(settled).toHaveLength(proration ? 1 : 0);
        if (proration) {
          expect(coverage).toBeLessThan(1);
          expect(line.explanation?.markers).toEqual(["cadence_settlement"]);
        } else {
          expect(coverage).toBe(1);
          expect(line.explanation?.markers).toEqual([]);
        }
      }

      const bundle = byService.get(flat)!;
      expect(bundle.explanation?.serviceName).toBe("Flat bundle");
      expect(bundle.line_key).toBe(bundle.explanation?.chargeKey);
      expect(bundle.line_key.endsWith(`:${flat}`)).toBe(true);
      expect(bundle.explanation?.inputs).toContainEqual({ label: "Service FMV", value: "$10.00" });
      expect(bundle.explanation?.markers).not.toContain("cadence_settlement");
      if (!proration) expect(bundle.net_amount).toBe(36_000);
      else expect(bundle.net_amount).toBeLessThan(36_000);
    },
  );

  it("keeps bundle-only drafts unchanged, including the allocation minimum of 1", async () => {
    const items: FixedItem[] = [
      { service_id: flat, quantity: 0, pricing_basis: "bundle" },
      { service_id: endpoint, quantity: 3, pricing_basis: "bundle" },
    ];
    const withBasis = await simulatedFixedTotal(draft(items, { fixed_base_rate: 40_000 }));
    expect(withBasis.total).toBe(40_000);
    // Drafts that predate pricing_basis (field absent) simulate identically.
    const legacy = await simulatedFixedTotal(
      draft(
        items.map(({ service_id, quantity }) => ({ service_id, quantity }) as FixedItem),
        { fixed_base_rate: 40_000 },
      ),
    );
    expect(legacy.total).toBe(40_000);
    expect(legacy.byService).toEqual(withBasis.byService);
    // Quantity 0 allocates as 1 (not an explicit zero). Shares are weighted by
    // quantity × catalog rate: 1×$10 : 3×$50 of the $400 base rate. These are
    // the values produced before pricing_basis was threaded through.
    expect(withBasis.byService.get(flat)).toBe(2_500);
    expect(withBasis.byService.get(endpoint)).toBe(37_500);
  });

  it("prices catalog-following units from the contract currency, not USD", async () => {
    for (const [serviceId, rate] of [[user, 8_000], [endpoint, 4_000]] as const) {
      await context.db("service_prices").insert({
        tenant: context.tenantId,
        service_id: serviceId,
        currency_code: "EUR",
        rate,
        effective_date: "1970-01-01",
      });
    }
    const { total } = await simulatedFixedTotal(
      draft([unit(user, 10, null), unit(endpoint, 10, null)], { currency_code: "EUR" }),
    );
    expect(total).toBe(10 * 8_000 + 10 * 4_000);
  });

  it("simulates two fixed lines as two lines, each with its own bundle rate", async () => {
    const input: ContractDraftSimulationInput = {
      ...draft([]),
      fixed_lines: [
        {
          line_key: "a",
          enable_proration: false,
          base_rate: 300_000,
          services: [{ service_id: flat, quantity: 1, pricing_basis: "bundle" }],
        },
        {
          line_key: "b",
          enable_proration: false,
          base_rate: 105_000,
          services: [{ service_id: endpoint, quantity: 1, pricing_basis: "bundle" }],
        },
      ],
    };
    const scenario = await draftContractToScenario(context.db, context.tenantId, input);
    expect(scenario.lines.filter((l) => l.contract_line_type === "Fixed")).toHaveLength(2);
    const { total, byService } = await simulatedFixedTotal(input);
    expect(total).toBe(405_000);
    expect(byService.get(flat)).toBe(300_000);
    expect(byService.get(endpoint)).toBe(105_000);
  });

  it("simulates a Prepaid Block draft line: a 40 h / $4,400 block is issued in the start period (alga-2026-0002695)", async () => {
    const remote = await createTestService(context, { service_name: "Remote Support", default_rate: 11_000 });
    const input = draft([], {
      start_date: "2026-10-01T00:00:00Z",
      fixed_lines: [],
      prepaid_block_lines: [
        {
          name: "Remote Support block",
          services: [{ service_id: remote, hourly_rate: 11_000 }],
          block: {
            block_minutes: 2_400,
            block_price: 440_000,
            sold_as_service_id: remote,
            expiry_months: 12,
            trigger_on_exhaustion: true,
            trigger_on_expiry: true,
          },
        },
      ],
    });
    const scenario = await draftContractToScenario(context.db, context.tenantId, input);
    const blockLine = scenario.lines.find((l) => l.prepaid_block);
    expect(blockLine).toMatchObject({
      contract_line_type: "Hourly",
      prepaid_block: { block_minutes: 2_400, block_price: 440_000, expiry_months: 12, trigger_on_expiry: true },
    });

    const result = await simulateContractScenario(context.db, context.tenantId, scenario);
    const issues = result.periods.flatMap((p) => p.lines.filter((l) => l.charge_type === "prepaid_block"));
    expect(issues.length).toBeGreaterThan(0);
    expect(issues[0].net_amount).toBe(440_000);
    const october = result.periods.find((p) => p.lines.some((l) => l.charge_type === "prepaid_block"));
    expect(JSON.stringify(october)).toContain("2026-10");
  });
});
