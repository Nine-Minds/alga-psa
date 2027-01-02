import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { v4 as uuidv4 } from "uuid";
import type { Knex } from "knex";
import type {
  ContractScenario,
  ContractSimulationResult,
} from "@alga-psa/types";
import { ensureClientBillingSettingsRow } from "@alga-psa/shared/billingClients/billingSettings";
import { TestContext } from "@main-test-utils/testContext";
import {
  createFixedPlanAssignment,
  createTestService,
  setupClientTaxConfiguration,
} from "@main-test-utils/billingTestHelpers";
import { createClient, createTenant } from "@main-test-utils/testDataFactory";
import {
  assignContractLineToProfile,
  createBillingProfile,
  createTicket as createBillingTestTicket,
} from "@main-test-utils/billingProfileTestHelpers";
import {
  loadRecentAverageAssumptions,
  loadReplayAssumptions,
  simulateContractScenario,
  snapshotContractToScenario,
} from "@ee/lib/billing/simulator";
import { assumptionKey } from "@ee/lib/billing/simulator/syntheticActivity";
import { ContractLineServiceConfigurationService } from "@alga-psa/billing/services/contractLineServiceConfigurationService";
import { generateInvoiceForNormalizedSelectionInputs } from "@alga-psa/billing/actions/invoiceGeneration";
import { buildContractCadenceDueSelectionInput } from "@alga-psa/shared/billingClients/recurringRunExecutionIdentity";
import { fingerprintTenantTables } from "../utils/tableFingerprint";

process.env.DB_PORT =
  process.env.DB_PORT === "6432" ? "5432" : process.env.DB_PORT;

let authenticatedTenant = "";
let authenticatedUser = "";
vi.mock("@alga-psa/auth", async (importOriginal) => {
  const original = (await importOriginal()) as typeof import("@alga-psa/auth");
  return {
    ...original,
    withAuth:
      (handler: (...args: unknown[]) => unknown) =>
      (...args: unknown[]) =>
        handler(
          {
            user_id: authenticatedUser,
            user_type: "internal",
            tenant: authenticatedTenant,
          },
          { tenant: authenticatedTenant },
          ...args,
        ),
  };
});
vi.mock("@alga-psa/auth/rbac", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@alga-psa/auth/rbac")),
  hasPermission: vi.fn().mockResolvedValue(true),
}));

interface SimulatorFixture {
  contractId: string;
  clientContractId: string;
  locationId: string;
  scenario: ContractScenario;
  services: {
    fixed: string;
    hourly: string;
    usage: string;
    product: string;
    license: string;
  };
  lines: {
    fixed: string;
    hourly: string;
    usage: string;
    product: string;
    license: string;
  };
  configs: {
    hourly: string;
    usage: string;
  };
}

function compareSemanticLines(
  left: { serviceId: string | null; description: string },
  right: { serviceId: string | null; description: string },
): number {
  return `${left.serviceId ?? ""}:${left.description}`.localeCompare(
    `${right.serviceId ?? ""}:${right.description}`,
  );
}

/** Mirrors the customer's "Managed Care" template: Fixed (1 service) + Hourly (3 services). */
async function seedCustomerShapedTemplate(
  context: TestContext,
  fixture: SimulatorFixture,
): Promise<{
  templateId: string;
  fixedLineId: string;
  hourlyLineId: string;
  hourlyServices: string[];
}> {
  const templateId = uuidv4();
  const fixedLineId = uuidv4();
  const hourlyLineId = uuidv4();
  const hourlyServices = [fixture.services.hourly];
  for (let index = 0; index < 2; index += 1) {
    hourlyServices.push(
      await createTestService(context, {
        service_name: `Template hourly service ${index + 2} ${templateId}`,
        default_rate: 12_500,
      }),
    );
  }
  const now = new Date().toISOString();
  await context.db("contract_templates").insert({
    tenant: context.tenantId,
    template_id: templateId,
    template_name: `Managed Care ${templateId}`,
    currency_code: 'USD',
    default_billing_frequency: "monthly",
    template_status: "published",
    created_at: now,
    updated_at: now,
  });
  await context.db("contract_template_lines").insert([
    {
      tenant: context.tenantId,
      template_line_id: fixedLineId,
      template_id: templateId,
      template_line_name: "Managed Care - Fixed Fee",
      line_type: "Fixed",
      billing_frequency: "monthly",
      billing_timing: "advance",
      cadence_owner: "client",
      custom_rate: 30_000,
      display_order: 0,
      is_active: true,
      created_at: now,
      updated_at: now,
    },
    {
      tenant: context.tenantId,
      template_line_id: hourlyLineId,
      template_id: templateId,
      template_line_name: "Managed Care - Hourly",
      line_type: "Hourly",
      billing_frequency: "monthly",
      billing_timing: "arrears",
      cadence_owner: "client",
      display_order: 1,
      minimum_billable_time: 15,
      round_up_to_nearest: 15,
      is_active: true,
      created_at: now,
      updated_at: now,
    },
  ]);
  await context.db("contract_template_line_fixed_config").insert({
    tenant: context.tenantId,
    template_line_id: fixedLineId,
    base_rate: 30_000,
    enable_proration: true,
    billing_cycle_alignment: "prorated",
    created_at: now,
    updated_at: now,
  });
  const fixedService = fixture.services.fixed;
  await context.db("contract_template_line_services").insert({
    tenant: context.tenantId,
    template_line_id: fixedLineId,
    service_id: fixedService,
    quantity: 1,
    custom_rate: 30_000,
    created_at: now,
    updated_at: now,
  });
  await context.db("contract_template_line_service_configuration").insert({
    tenant: context.tenantId,
    config_id: uuidv4(),
    template_line_id: fixedLineId,
    service_id: fixedService,
    configuration_type: "Fixed",
    quantity: 1,
    custom_rate: 30_000,
    created_at: now,
    updated_at: now,
  });
  await context.db("contract_template_line_services").insert(
    hourlyServices.map((serviceId, index) => ({
      tenant: context.tenantId,
      template_line_id: hourlyLineId,
      service_id: serviceId,
      quantity: null,
      custom_rate: 12_500,
      display_order: index,
      created_at: now,
      updated_at: now,
    })),
  );
  const hourlyConfigs = hourlyServices.map((serviceId) => ({
    tenant: context.tenantId,
    config_id: uuidv4(),
    template_line_id: hourlyLineId,
    service_id: serviceId,
    configuration_type: "Hourly",
    quantity: null,
    custom_rate: 12_500,
    created_at: now,
    updated_at: now,
  }));
  await context
    .db("contract_template_line_service_configuration")
    .insert(hourlyConfigs);
  await context.db("contract_template_line_service_hourly_config").insert(
    hourlyConfigs.map((config) => ({
      tenant: context.tenantId,
      config_id: config.config_id,
      hourly_rate: 12_500,
      minimum_billable_time: 15,
      round_up_to_nearest: 15,
      enable_overtime: false,
      enable_after_hours_rate: false,
      created_at: now,
      updated_at: now,
    })),
  );
  return { templateId, fixedLineId, hourlyLineId, hourlyServices };
}

/** A refused run is a result with one blocking diagnostic and no totals, never a rejection. */
function expectBlocked(result: ContractSimulationResult, code: string) {
  expect(result.periods).toEqual([]);
  expect(result.diagnostics).toEqual([
    expect.objectContaining({
      severity: "error",
      code,
      message: expect.any(String),
      message_key: expect.stringMatching(/^msp\/contracts:contractSimulator\.errors\./),
    }),
  ]);
}

describe("Contract simulator – migrated-schema integration", () => {
  const helpers = TestContext.createHelpers();
  let context: TestContext;
  let fixture: SimulatorFixture;

  beforeAll(async () => {
    context = await helpers.beforeAll({
      runSeeds: true,
      clientName: "Simulator integration client",
      userType: "internal",
    });
  }, 180_000);

  beforeEach(async () => {
    context = await helpers.beforeEach();
    authenticatedTenant = context.tenantId;
    authenticatedUser = context.userId;
    fixture = await seedSimulatorFixture(context);
  }, 60_000);

  afterAll(async () => {
    await helpers.afterAll();
  }, 60_000);

  it("snapshots tenant-scoped assignment, cadence, catalog, configuration, tier, and schedule context", async () => {
    const scenario = fixture.scenario;

    expect(scenario.contract_id).toBe(fixture.contractId);
    expect(scenario.client_binding).toMatchObject({
      kind: "client",
      client_id: context.clientId,
    });
    expect(scenario.contract_start_date).toBe("2025-01-15T00:00:00Z");
    expect(scenario.contract_end_date).toBe("2026-12-31T00:00:00Z");
    expect(scenario.invoice_schedule).toEqual({
      billing_cycle: "monthly",
      anchor: {
        day_of_month: 15,
        month_of_year: null,
        day_of_week: null,
        reference_date: null,
      },
      // No cycle rows exist for this client: the snapshot carries an empty history.
      history: [],
    });

    const fixed = scenario.lines.find(
      (line) => line.key === fixture.lines.fixed,
    );
    const hourly = scenario.lines.find(
      (line) => line.key === fixture.lines.hourly,
    );
    const usage = scenario.lines.find(
      (line) => line.key === fixture.lines.usage,
    );

    expect(fixed).toMatchObject({
      origin_contract_line_id: fixture.lines.fixed,
      location_id: fixture.locationId,
      billing_frequency: "monthly",
      billing_timing: "arrears",
    });
    expect(
      hourly?.services.map(
        (service) => service.configuration.configuration_type,
      ),
    ).toEqual(expect.arrayContaining(["Hourly", "Bucket"]));
    expect(
      usage?.services.find(
        (service) => service.configuration.configuration_type === "Usage",
      )?.configuration,
    ).toMatchObject({
      configuration_type: "Usage",
      unit_of_measure: "GB",
      enable_tiered_pricing: true,
      minimum_usage: 2,
      tiers: [
        { min_quantity: 0, max_quantity: 10, rate: 200 },
        { min_quantity: 10, max_quantity: null, rate: 150 },
      ],
    });
    expect(scenario.pricing_schedules).toEqual([
      {
        effective_date: "2025-07-01T00:00:00Z",
        end_date: null,
        custom_rate: 12_500,
        // A stored whole-contract schedule keeps that scope in the scenario.
        contract_line_key: null,
      },
    ]);
    expect(scenario.available_services).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          service_id: fixture.services.product,
          service_name: "Managed appliance",
          currency_rate: 2_500,
          item_kind: "product",
          is_license: false,
        }),
        expect.objectContaining({
          service_id: fixture.services.license,
          item_kind: "product",
          is_license: true,
        }),
      ]),
    );
  });

  it("carries the catalog unit of a saved contract through to a unit-priced line", async () => {
    await context.db("service_catalog")
      .where({ tenant: context.tenantId, service_id: fixture.services.fixed })
      .update({ unit_code: "C62", unit_of_measure: "User" });
    const configIds = context.db("contract_line_service_configuration")
      .where({
        tenant: context.tenantId,
        contract_line_id: fixture.lines.fixed,
        service_id: fixture.services.fixed,
      })
      .select("config_id");
    await context.db("contract_line_service_configuration")
      .where({ tenant: context.tenantId })
      .whereIn("config_id", configIds)
      .update({ quantity: 20 });
    const updated = await context.db("contract_line_service_fixed_config")
      .where({ tenant: context.tenantId })
      .whereIn("config_id", configIds)
      .update({ pricing_basis: "unit", base_rate: 500, base_rate_basis: "per_unit" });
    expect(updated).toBe(1);

    const scenario = await snapshotContractToScenario(context.db, context.tenantId, {
      contractId: fixture.contractId,
      clientContractId: fixture.clientContractId,
    });
    expect(
      scenario.lines.find((line) => line.key === fixture.lines.fixed)?.services[0],
    ).toMatchObject({ unit_code: "C62", unit_of_measure: "User" });
    expect(scenario.available_services).toEqual(expect.arrayContaining([
      expect.objectContaining({ service_id: fixture.services.fixed, unit_of_measure: "User" }),
    ]));

    const result = await simulateContractScenario(context.db, context.tenantId, scenario);
    const line = result.periods
      .flatMap((period) => period.lines)
      .find((candidate) => candidate.service_id === fixture.services.fixed);
    expect(line).toMatchObject({ quantity: 20, quantity_label: "20 users" });
    expect(line).not.toHaveProperty("quantity_period");
  });

  it("carries the live billing identity on a live scenario, and still simulates old JSON without it", async () => {
    const scenario = fixture.scenario;

    expect(scenario.billing_identity).toBeTruthy();
    expect(scenario.billing_identity!.profiles).toHaveLength(1);
    expect(scenario.billing_identity!.terms.days).toBeGreaterThan(-1);
    expect(scenario.billing_identity!.fields.find((f) => f.key === "currency")).toBeDefined();

    // Scenarios persisted before the field existed must load and price identically.
    const { billing_identity: _omit, ...legacy } = scenario;
    const legacyScenario = JSON.parse(JSON.stringify(legacy)) as ContractScenario;
    expect("billing_identity" in legacyScenario).toBe(false);
    const withField = await simulateContractScenario(context.db, context.tenantId, scenario);
    const withoutField = await simulateContractScenario(context.db, context.tenantId, legacyScenario);
    expect(withoutField.periods.map((p) => p.total)).toEqual(withField.periods.map((p) => p.total));
  });

  // The client bills monthly; only the billing profile says quarterly.
  it("simulates a client-cadence line on its billing profile's cycle, at one rate per period", async () => {
    const snapshot = () =>
      snapshotContractToScenario(context.db, context.tenantId, {
        contractId: fixture.contractId,
        clientContractId: fixture.clientContractId,
      });
    const fixedCharges = async (scenario: ContractScenario, periodCount: number) => {
      scenario.lines = scenario.lines
        .filter((line) => line.key === fixture.lines.fixed)
        .map((line) => ({ ...line, billing_timing: "advance" }));
      scenario.pricing_schedules = [];
      scenario.horizon = { start_date: "2025-07-15T00:00:00Z", period_count: periodCount };
      const result = await simulateContractScenario(context.db, context.tenantId, scenario);
      return result.periods.map((period) => [period.period_start.slice(0, 10), period.subtotal]);
    };
    const [[, periodRate]] = await fixedCharges(await snapshot(), 1);
    expect(periodRate).toBeGreaterThan(0);

    const quarterlyId = await createBillingProfile(context, context.clientId, "Quarterly");
    await context.db("client_billing_profiles")
      .where({ tenant: context.tenantId, billing_profile_id: quarterlyId })
      .update({ billing_cycle: "quarterly", bills_separately: true });
    await assignContractLineToProfile(context, fixture.lines.fixed, quarterlyId);
    const onLine = await snapshot();
    expect(onLine.invoice_schedule.billing_cycle).toBe("monthly");
    expect(onLine.lines.filter((line) => line.billing_schedule).map((line) => [line.key, line.billing_schedule?.billing_cycle]))
      .toEqual([[fixture.lines.fixed, "quarterly"]]);
    expect(await fixedCharges(onLine, 6)).toEqual([
      ["2025-07-15", periodRate], ["2025-08-15", 0], ["2025-09-15", 0],
      ["2025-10-15", periodRate], ["2025-11-15", 0], ["2025-12-15", 0],
    ]);

    await assignContractLineToProfile(context, fixture.lines.fixed, null);
    await context.db("client_billing_profiles")
      .where({ tenant: context.tenantId, client_id: context.clientId, is_default: true })
      .update({ billing_cycle: "quarterly" });
    const onDefault = await snapshot();
    expect(onDefault.invoice_schedule.billing_cycle).toBe("quarterly");
    expect(onDefault.lines.some((line) => line.billing_schedule)).toBe(false);
    expect(await fixedCharges(onDefault, 2)).toEqual([
      ["2025-07-15", periodRate], ["2025-10-15", periodRate],
    ]);
  });

  it("snapshots and simulates a customer-shaped contract template for profile and client contexts", async () => {
    const { templateId, hourlyLineId, hourlyServices } =
      await seedCustomerShapedTemplate(context, fixture);
    await context.db("service_catalog")
      .where({ tenant: context.tenantId, service_id: fixture.services.fixed })
      .update({ unit_code: "C62", unit_of_measure: "Device" });

    for (const binding of [
      { forceProfile: true },
      { clientId: context.clientId },
    ]) {
      const scenario = await snapshotContractToScenario(
        context.db,
        context.tenantId,
        { contractId: templateId, clientContractId: null, ...binding },
      );
      expect(scenario.contract_id).toBe(templateId);
      expect(scenario.lines).toHaveLength(2);
      expect(
        scenario.lines.flatMap((line) => line.services),
      ).toEqual(expect.arrayContaining([
        expect.objectContaining({
          service_id: fixture.services.fixed,
          unit_code: "C62",
          unit_of_measure: "Device",
        }),
      ]));
      expect(
        scenario.lines.find((line) => line.key === hourlyLineId)?.services,
      ).toHaveLength(3);
      scenario.horizon = {
        start_date: "2025-05-15T00:00:00Z",
        period_count: 1,
      };
      scenario.assumptions[assumptionKey(hourlyLineId, hourlyServices[0])] = {
        flat: 3,
      };
      scenario.assumptions[assumptionKey(hourlyLineId, hourlyServices[1])] = {
        flat: 1,
      };
      const result = await simulateContractScenario(
        context.db,
        context.tenantId,
        scenario,
      );
      expect(result.periods).toHaveLength(1);
      expect(result.periods[0].lines.length).toBeGreaterThan(0);
      expect(result.periods[0].total).toBeGreaterThan(0);
    }
  });

  it.each([
    { source: "stored template rate", storedRate: 900, unitRate: 900 },
    { source: "catalog price when the template stores none", storedRate: null, unitRate: null },
  ])("prices a per-unit template service as quantity × $source", async ({ storedRate, unitRate }) => {
    const { templateId, fixedLineId } = await seedCustomerShapedTemplate(context, fixture);
    await context.db("service_catalog")
      .where({ tenant: context.tenantId, service_id: fixture.services.fixed })
      .update({ unit_code: "C62", unit_of_measure: "Device" });
    const config = await context.db("contract_template_line_service_configuration")
      .where({ tenant: context.tenantId, template_line_id: fixedLineId })
      .first("config_id");
    await context.db("contract_template_line_service_configuration")
      .where({ tenant: context.tenantId, config_id: config.config_id })
      .update({ quantity: 30, custom_rate: null });
    await context.db("contract_template_line_service_fixed_config").insert({
      tenant: context.tenantId,
      config_id: config.config_id,
      pricing_basis: "unit",
      base_rate: storedRate,
    });

    const scenario = await snapshotContractToScenario(context.db, context.tenantId, {
      contractId: templateId,
      clientContractId: null,
      clientId: context.clientId,
    });
    const service = scenario.lines.find((line) => line.key === fixedLineId)!.services[0];
    expect(service.configuration).toMatchObject({
      configuration_type: "Fixed",
      pricing_basis: "unit",
      base_rate: unitRate,
      base_rate_basis: unitRate === null ? null : "per_unit",
    });
    const expectedRate = unitRate ?? service.default_rate!;
    expect(expectedRate).toBeGreaterThan(0);

    scenario.horizon = { start_date: "2025-05-15T00:00:00Z", period_count: 1 };
    const result = await simulateContractScenario(context.db, context.tenantId, scenario);
    const line = result.periods[0].lines.find(
      (candidate) => candidate.service_id === fixture.services.fixed,
    );
    expect(line).toMatchObject({
      quantity: 30,
      quantity_label: "30 devices",
      unit_price: expectedRate,
      net_amount: 30 * expectedRate,
    });
    expect(line).not.toHaveProperty("quantity_period");
  });

  it("simulates per-unit template services as quantity x unit rate beside the bundle price", async () => {
    const { templateId, fixedLineId } = await seedCustomerShapedTemplate(context, fixture);
    const now = new Date().toISOString();
    const addUnitService = async (quantity: number, baseRate: number | null) => {
      const serviceId = await createTestService(context, {
        service_name: `Template seat ${uuidv4()}`,
        billing_method: "fixed",
        default_rate: 20_000,
      });
      const shared = { tenant: context.tenantId, created_at: now, updated_at: now };
      const configId = uuidv4();
      await context.db("contract_template_line_services").insert({
        ...shared,
        template_line_id: fixedLineId,
        service_id: serviceId,
        quantity,
      });
      await context.db("contract_template_line_service_configuration").insert({
        ...shared,
        config_id: configId,
        template_line_id: fixedLineId,
        service_id: serviceId,
        configuration_type: "Fixed",
        quantity,
      });
      await context.db("contract_template_line_service_fixed_config").insert({
        ...shared,
        config_id: configId,
        base_rate: baseRate,
        pricing_basis: "unit",
      });
      return serviceId;
    };
    const rated = await addUnitService(20, 10_000);
    const catalogPriced = await addUnitService(2, null);

    const scenario = await snapshotContractToScenario(context.db, context.tenantId, {
      contractId: templateId,
      clientContractId: null,
      forceProfile: true,
    });
    scenario.horizon = { start_date: "2025-05-15T00:00:00Z", period_count: 1 };
    const result = await simulateContractScenario(context.db, context.tenantId, scenario);

    const amount = (serviceId: string) =>
      result.periods[0].lines
        .filter((line) => line.service_id === serviceId)
        .reduce((sum, line) => sum + line.net_amount, 0);
    expect(amount(rated)).toBe(200_000);
    expect(amount(catalogPriced)).toBe(40_000);
    expect(amount(fixture.services.fixed)).toBe(30_000);
  });

  it("simulates a pool carried only in contract_template_line_buckets (10h pool, 14h assumed => 4 overage hours, no plain hourly)", async () => {
    const { templateId, hourlyLineId, hourlyServices } =
      await seedCustomerShapedTemplate(context, fixture);
    const now = new Date().toISOString();
    const poolId = uuidv4();
    await context.db("contract_template_line_buckets").insert({
      tenant: context.tenantId,
      bucket_id: poolId,
      template_line_id: hourlyLineId,
      bucket_name: "Template pool",
      total_minutes: 600,
      overage_rate: 15_000,
      allow_rollover: false,
      covers_all_services: false,
      created_at: now,
      updated_at: now,
    });
    await context.db("contract_template_line_bucket_services").insert({
      tenant: context.tenantId,
      bucket_id: poolId,
      template_line_id: hourlyLineId,
      service_id: hourlyServices[0],
      burn_multiplier: 1,
      created_at: now,
      updated_at: now,
    });

    const scenario = await snapshotContractToScenario(
      context.db,
      context.tenantId,
      { contractId: templateId, clientContractId: null, forceProfile: true },
    );
    scenario.horizon = { start_date: "2025-05-15T00:00:00Z", period_count: 2 };
    scenario.assumptions[assumptionKey(hourlyLineId, hourlyServices[0])] = {
      flat: 14,
    };
    const result = await simulateContractScenario(
      context.db,
      context.tenantId,
      scenario,
    );
    // Arrears: the first period has nothing to bill yet.
    const lines = result.periods[1].lines;
    const bucket = lines.filter((line) => line.charge_type === "bucket");
    expect(bucket).toHaveLength(1);
    expect(bucket[0].net_amount).toBe(4 * 15_000);
    expect(
      lines.filter(
        (line) =>
          line.service_id === hourlyServices[0] &&
          (line.charge_type === "time" || line.charge_type === "hourly"),
      ),
    ).toHaveLength(0);
  });

  it("rejects unknown contract ids and template line references outside the template", async () => {
    const { templateId } = await seedCustomerShapedTemplate(context, fixture);
    const otherTemplate = await seedCustomerShapedTemplate(context, fixture);
    const scenario = await snapshotContractToScenario(
      context.db,
      context.tenantId,
      { contractId: templateId, clientContractId: null, forceProfile: true },
    );
    scenario.horizon = { start_date: "2025-05-15T00:00:00Z", period_count: 1 };

    const unknownContract = structuredClone(scenario);
    unknownContract.contract_id = uuidv4();
    expectBlocked(
      await simulateContractScenario(
        context.db,
        context.tenantId,
        unknownContract,
      ),
      "CONTRACT_SIMULATION_CONTRACT_NOT_FOUND",
    );

    const bogusLine = structuredClone(scenario);
    bogusLine.lines[0].origin_contract_line_id = uuidv4();
    expectBlocked(
      await simulateContractScenario(context.db, context.tenantId, bogusLine),
      "CONTRACT_SIMULATION_SCENARIO_REFERENCE_INVALID",
    );

    const otherTemplateLine = structuredClone(scenario);
    otherTemplateLine.lines[0].origin_contract_line_id =
      otherTemplate.fixedLineId;
    expectBlocked(
      await simulateContractScenario(
        context.db,
        context.tenantId,
        otherTemplateLine,
      ),
      "CONTRACT_SIMULATION_SCENARIO_REFERENCE_INVALID",
    );
  });

  it("simulates mixed fixed, hourly, usage, bucket, product, and license charges with tax and explanations", async () => {
    const scenario = structuredClone(fixture.scenario);
    scenario.horizon = {
      start_date: "2025-05-15T00:00:00Z",
      period_count: 2,
    };
    scenario.assumptions[
      assumptionKey(fixture.lines.hourly, fixture.services.hourly)
    ] = {
      flat: 3,
    };
    scenario.assumptions[
      assumptionKey(fixture.lines.usage, fixture.services.usage)
    ] = {
      flat: 12,
    };

    const result = await simulateContractScenario(
      context.db,
      context.tenantId,
      scenario,
    );

    expect(result.periods).toHaveLength(2);
    expect(result.periods[0].period_start).toBe("2025-05-15T00:00:00Z");
    expect(result.periods[0].period_end).toBe("2025-06-14T00:00:00Z");
    const chargedPeriod = result.periods.find(
      (period) => period.lines.length > 0,
    );
    expect(chargedPeriod).toBeDefined();
    expect(
      new Set(chargedPeriod?.lines.map((line) => line.charge_type)),
    ).toEqual(
      new Set(["fixed", "usage", "bucket", "product", "license"]),
    );
    const engineeringCharges = chargedPeriod?.lines.filter(
      (line) => line.service_id === fixture.services.hourly,
    );
    expect(engineeringCharges).toHaveLength(1);
    expect(engineeringCharges?.[0]).toMatchObject({ charge_type: "bucket", net_amount: 2_000 });

    // Removing the overlay restores ordinary hourly pricing. The same hours
    // must be priced once in either configuration, never silently omitted.
    const hourlyOnly = structuredClone(scenario);
    for (const line of hourlyOnly.lines) {
      line.services = line.services.filter((service) => service.configuration.configuration_type !== "Bucket");
    }
    const hourlyResult = await simulateContractScenario(context.db, context.tenantId, hourlyOnly);
    const hourlyCharge = hourlyResult.periods.flatMap((period) => period.lines)
      .find((line) => line.service_id === fixture.services.hourly);
    expect(hourlyCharge).toMatchObject({ charge_type: "time", net_amount: 15_000 });
    expect(chargedPeriod?.lines.every((line) => line.explanation)).toBe(true);
    expect(chargedPeriod?.subtotal).toBeGreaterThan(0);
    expect(chargedPeriod?.tax).toBeGreaterThan(0);
    expect(chargedPeriod?.total).toBe(
      (chargedPeriod?.subtotal ?? 0) + (chargedPeriod?.tax ?? 0),
    );
    expect(chargedPeriod?.invoice_view_model.items).toHaveLength(
      chargedPeriod?.lines.length,
    );
    expect(
      chargedPeriod?.invoice_view_model.items.every((item) => item.id),
    ).toBe(true);
    expect(chargedPeriod?.invoice_view_model.customer).toMatchObject({
      name: expect.any(String),
      address: expect.not.stringContaining("N/A"),
    });
    expect(chargedPeriod?.invoice_view_model).toHaveProperty("tenantClient");
    expect(chargedPeriod?.invoice_view_model).toHaveProperty("recurringItems");
  });

  it("reports unsupported cadence, empty lines, and missing product prices instead of silently omitting them", async () => {
    const scenario = structuredClone(fixture.scenario);
    scenario.horizon = {
      start_date: "2025-05-15T00:00:00Z",
      period_count: 1,
    };
    const emptyLine = scenario.lines.find(
      (line) => line.key === fixture.lines.usage,
    );
    const productLine = scenario.lines.find(
      (line) => line.key === fixture.lines.product,
    );
    const clientCadenceLine = scenario.lines.find(
      (line) => line.key === fixture.lines.fixed,
    );
    if (!emptyLine || !productLine || !clientCadenceLine)
      throw new Error("Fixture lines are missing");
    // Only a line on the contract's own schedule is scheduled BY its frequency,
    // so that is where an unschedulable frequency has to be reported instead of
    // being billed monthly behind the user's back.
    emptyLine.cadence_owner = "contract";
    emptyLine.billing_frequency = "fortnightly";
    emptyLine.services = [];
    // A line that invoices on the CLIENT's billing schedule is simulated on the
    // client's cycle, exactly as the engine bills it, so its stored frequency is
    // not a cadence the projection has to model and earns no diagnostic.
    clientCadenceLine.cadence_owner = "client";
    clientCadenceLine.billing_frequency = "quarterly";
    for (const service of productLine.services) {
      service.custom_rate = null;
      await context.db("service_prices")
        .where({ tenant: context.tenantId, service_id: service.service_id, currency_code: "USD" })
        .update({ is_retired: true });
      service.default_rate = null;
      service.service_custom_rate = null;
      service.configuration_custom_rate = null;
    }

    const result = await simulateContractScenario(
      context.db,
      context.tenantId,
      scenario,
    );
    expect(result.diagnostics.map((diagnostic) => diagnostic.message)).toEqual(
      expect.arrayContaining([
        expect.stringContaining("projection cannot model"),
        expect.stringContaining("Has no services"),
        expect.stringContaining("has no USD product price"),
      ]),
    );
    // The quarterly client-cadence line is not among them: it bills once per
    // client billing period, which the projection models exactly.
    expect(
      result.diagnostics.filter((diagnostic) =>
        diagnostic.message.includes("projection cannot model"),
      ),
    ).toEqual([expect.objectContaining({ line_key: emptyLine.key })]);
  });

  it("leaves billing, contract, tax, numbering, and event-related tables byte-for-byte unchanged", async () => {
    const scenario = structuredClone(fixture.scenario);
    scenario.horizon = {
      start_date: "2025-05-15T00:00:00Z",
      period_count: 2,
    };
    scenario.assumptions[
      assumptionKey(fixture.lines.hourly, fixture.services.hourly)
    ] = {
      flat: 2,
    };

    const tables = [
      "contracts",
      "contract_lines",
      "contract_line_services",
      "contract_line_service_configuration",
      "client_contracts",
      "client_contract_lines",
      "invoices",
      "invoice_charges",
      "invoice_charge_details",
      "recurring_service_periods",
      "time_entries",
      "usage_tracking",
      "bucket_usage",
      "tax_rates",
      "tax_regions",
      "client_tax_settings",
      "client_tax_rates",
      "next_number",
      "audit_logs",
      "events",
      "workflow_events",
      "inbound_email_outbox",
    ];
    const before = await fingerprintTenantTables(
      context.db,
      context.tenantId,
      tables,
    );

    await simulateContractScenario(context.db, context.tenantId, scenario);

    const after = await fingerprintTenantTables(
      context.db,
      context.tenantId,
      tables,
    );
    expect(after).toEqual(before);
  });

  it("matches simulator detail to an invoice persisted by production generation", async () => {
    const windowStart = "2025-02-15T00:00:00Z";
    const windowEnd = "2025-03-15T00:00:00Z";
    await seedHistoricalActivity(context, fixture);

    const scenario = structuredClone(fixture.scenario);
    await context
      .db("contract_lines")
      .where({ tenant: context.tenantId, contract_id: fixture.contractId })
      .update({ cadence_owner: "contract" });
    for (const line of scenario.lines) line.cadence_owner = "contract";
    scenario.horizon = { start_date: windowStart, period_count: 2 };
    scenario.assumptions[
      assumptionKey(fixture.lines.hourly, fixture.services.hourly)
    ] = { flat: 1 };
    scenario.assumptions[
      assumptionKey(fixture.lines.usage, fixture.services.usage)
    ] = { flat: 3 };
    await persistScenarioServicePeriods(context, scenario);

    const beforeSimulation = await fingerprintTenantTables(
      context.db,
      context.tenantId,
      [
        "invoices",
        "invoice_charges",
        "invoice_charge_details",
        "next_number",
        "audit_logs",
        "events",
        "workflow_events",
      ],
    );
    const simulated = await simulateContractScenario(
      context.db,
      context.tenantId,
      scenario,
    );
    const afterSimulation = await fingerprintTenantTables(
      context.db,
      context.tenantId,
      [
        "invoices",
        "invoice_charges",
        "invoice_charge_details",
        "next_number",
        "audit_logs",
        "events",
        "workflow_events",
      ],
    );
    expect(afterSimulation).toEqual(beforeSimulation);
    const invoice = await generateInvoiceForNormalizedSelectionInputs({
      user: {
        user_id: context.userId,
        user_type: "internal",
        tenant: context.tenantId,
      } as never,
      tenant: context.tenantId,
      knex: context.db,
      normalizedSelectorInputs: scenario.lines.map((line) =>
        buildContractCadenceDueSelectionInput({
          clientId: context.clientId,
          contractId: fixture.contractId,
          contractLineId: line.origin_contract_line_id ?? line.key,
          windowStart,
          windowEnd,
        }),
      ),
    });
    expect(invoice).not.toBeNull();

    const persisted = await context
      .db("invoice_charges")
      .where({ tenant: context.tenantId, invoice_id: invoice?.invoice_id })
      .whereNot({ is_discount: true })
      .orderBy(["service_id", "description"]);
    const simulatedLines =
      simulated.periods.find((period) => period.lines.length > 0)?.lines ?? [];
    const semanticLine = (line: {
      service_id?: string | null;
      description?: string | null;
      quantity?: number | string | null;
      unit_price?: number | string | null;
      net_amount?: number | string | null;
      tax_amount?: number | string | null;
    }) => ({
      serviceId: line.service_id ?? null,
      description: (line.description ?? "").replace(/^(Product|License): /, ""),
      quantity: Number(line.quantity ?? 0),
      unitRate: Number(line.unit_price ?? 0),
      netAmount: Number(line.net_amount ?? 0),
      taxAmount: Number(line.tax_amount ?? 0),
    });
    const liveDetail = persisted.map(semanticLine).sort(compareSemanticLines);
    const simulationDetail = simulatedLines
      .map((line) => ({
        serviceId:
          line.charge_type === "fixed" ? null : (line.service_id ?? null),
        description: line.service_name.replace(/^(Product|License): /, ""),
        quantity: Number(line.quantity ?? 0),
        unitRate: Number(line.unit_price ?? 0),
        netAmount: line.net_amount,
        taxAmount: line.tax_amount,
      }))
      .sort(compareSemanticLines);
    expect(liveDetail).toEqual(simulationDetail);
  }, 120_000);

  it.each([
    { pricingBasis: "unit", expected: 27_000 },
    // The app now refuses this state, but lines saved before the refusal still
    // hold it, and billing charges the $100.00 catalog price, not the member's
    // $90.00 custom rate.
    { pricingBasis: "bundle", expected: 10_000 },
  ])(
    "matches production for a $pricingBasis Fixed service priced only by its custom rate",
    async ({ pricingBasis, expected }) => {
      const lineId = fixture.lines.fixed;
      const member = { tenant: context.tenantId, contract_line_id: lineId };
      const config = await context
        .db("contract_line_service_configuration")
        .where(member)
        .first("config_id");
      for (const table of [
        "contract_line_service_fixed_config",
        "contract_line_service_configuration",
      ]) {
        await context
          .db(table)
          .where({ tenant: context.tenantId, config_id: config.config_id })
          .delete();
      }
      await context.db("contract_line_services").where(member).delete();
      await context
        .db("contract_lines")
        .where(member)
        .update({ custom_rate: null, cadence_owner: "contract" });
      await context
        .db("contract_pricing_schedules")
        .where({ tenant: context.tenantId, contract_id: fixture.contractId })
        .delete();
      // The writes POST /contract-lines/{id}/services makes for a custom_rate. The
      // bundled rate goes in directly afterwards, as the service refuses it.
      await context
        .db("contract_line_services")
        .insert({ ...member, service_id: fixture.services.fixed });
      const added = await new ContractLineServiceConfigurationService(
        context.db,
        context.tenantId,
      ).createConfiguration(
        {
          ...member,
          service_id: fixture.services.fixed,
          configuration_type: "Fixed",
          custom_rate: pricingBasis === "unit" ? 9_000 : undefined,
          quantity: pricingBasis === "unit" ? 3 : 1,
        },
        { pricing_basis: pricingBasis as "unit" | "bundle" },
      );
      expect(added).toEqual(expect.any(String));
      if (pricingBasis === "bundle") {
        await context
          .db("contract_line_service_configuration")
          .where({ tenant: context.tenantId, config_id: added })
          .update({ custom_rate: 9_000 });
      }
      const stored = await context
        .db("contract_line_service_configuration as c")
        .join("contract_line_service_fixed_config as f", function () {
          this.on("f.tenant", "c.tenant").andOn("f.config_id", "c.config_id");
        })
        .where({ "c.tenant": context.tenantId, "c.config_id": added })
        .first("c.custom_rate", "f.base_rate");
      expect(Number(stored.custom_rate)).toBe(9_000);
      expect(stored.base_rate).toBeNull();

      const scenario = await snapshotContractToScenario(
        context.db,
        context.tenantId,
        {
          contractId: fixture.contractId,
          clientContractId: fixture.clientContractId,
        },
      );
      scenario.lines = scenario.lines.filter((line) => line.key === lineId);
      for (const line of scenario.lines) line.cadence_owner = "contract";
      scenario.horizon = { start_date: "2025-02-15T00:00:00Z", period_count: 2 };
      await persistScenarioServicePeriods(context, scenario);
      const simulated = await simulateContractScenario(
        context.db,
        context.tenantId,
        scenario,
      );
      const invoice = await generateInvoiceForNormalizedSelectionInputs({
        user: {
          user_id: context.userId,
          user_type: "internal",
          tenant: context.tenantId,
        } as never,
        tenant: context.tenantId,
        knex: context.db,
        normalizedSelectorInputs: [
          buildContractCadenceDueSelectionInput({
            clientId: context.clientId,
            contractId: fixture.contractId,
            contractLineId: lineId,
            windowStart: "2025-02-15T00:00:00Z",
            windowEnd: "2025-03-15T00:00:00Z",
          }),
        ],
      });
      const persisted = await context
        .db("invoice_charges")
        .where({ tenant: context.tenantId, invoice_id: invoice?.invoice_id })
        .select("net_amount");
      const net = (charges: Array<{ net_amount?: unknown }>) =>
        charges.reduce((sum, charge) => sum + Number(charge.net_amount), 0);
      expect(net(persisted)).toBe(expected);
      expect(
        net(simulated.periods.find((period) => period.lines.length > 0)?.lines ?? []),
      ).toBe(expected);
    },
    120_000,
  );

  it("rejects cross-tenant contract, client, service, and replay references", async () => {
    const otherTenant = await createTenant(
      context.db,
      "Other simulator tenant",
    );
    const otherClient = await createClient(
      context.db,
      otherTenant,
      "Other tenant client",
    );
    const otherService = await createTestService(
      {
        db: context.db,
        tenantId: otherTenant,
        clientId: otherClient,
      } as TestContext,
      { service_name: "Other tenant service", default_rate: 99_999 },
    );
    const otherContract = uuidv4();
    await context.db("contracts").insert({
      tenant: otherTenant,
      contract_id: otherContract,
      contract_name: "Other tenant contract",
      contract_description: "Must not leak",
      billing_frequency: "monthly",
      is_active: true,
      status: "Active",
      is_template: false,
      currency_code: "USD",
      owner_client_id: otherClient,
    });

    await expect(
      snapshotContractToScenario(context.db, context.tenantId, {
        contractId: otherContract,
        clientContractId: null,
      }),
    ).rejects.toMatchObject({ code: "CONTRACT_SIMULATION_CONTRACT_NOT_FOUND" });

    const foreignClientScenario = structuredClone(fixture.scenario);
    foreignClientScenario.client_binding = {
      kind: "client",
      client_id: otherClient,
      client_name: "Must not leak",
    };
    expectBlocked(
      await simulateContractScenario(
        context.db,
        context.tenantId,
        foreignClientScenario,
      ),
      "CONTRACT_SIMULATION_CLIENT_NOT_AVAILABLE",
    );

    const foreignServiceScenario = structuredClone(fixture.scenario);
    foreignServiceScenario.lines[0].services[0].service_id = otherService;
    expectBlocked(
      await simulateContractScenario(
        context.db,
        context.tenantId,
        foreignServiceScenario,
      ),
      "CONTRACT_SIMULATION_SCENARIO_REFERENCE_INVALID",
    );
    await expect(
      loadReplayAssumptions(
        context.db,
        context.tenantId,
        foreignServiceScenario,
        "2025-01-15T00:00:00Z",
        "2025-02-15T00:00:00Z",
      ),
    ).rejects.toMatchObject({
      code: "CONTRACT_SIMULATION_SCENARIO_REFERENCE_INVALID",
    });
  });

  it("returns a blocking result, not a rejection, for a missing client and a scenario without lines", async () => {
    const missingClient = structuredClone(fixture.scenario);
    missingClient.client_binding = {
      kind: "client",
      client_id: uuidv4(),
      client_name: "Nobody",
    };
    expectBlocked(
      await simulateContractScenario(
        context.db,
        context.tenantId,
        missingClient,
      ),
      "CONTRACT_SIMULATION_CLIENT_NOT_AVAILABLE",
    );

    const noLines = structuredClone(fixture.scenario) as any;
    delete noLines.lines;
    expectBlocked(
      await simulateContractScenario(context.db, context.tenantId, noLines),
      "CONTRACT_SIMULATION_SCENARIO_INVALID",
    );
  });

  it("prefills recent averages and replay overrides (indexed by the invoice that bills the activity) from actual contract activity", async () => {
    await seedHistoricalActivity(context, fixture);

    const recentScenario = structuredClone(fixture.scenario);
    recentScenario.horizon.start_date = "2025-04-15T00:00:00Z";
    const recent = await loadRecentAverageAssumptions(
      context.db,
      context.tenantId,
      recentScenario,
      3,
    );
    expect(
      recent.assumptions[
        assumptionKey(fixture.lines.hourly, fixture.services.hourly)
      ]?.flat,
    ).toBeCloseTo(1);
    expect(
      recent.assumptions[
        assumptionKey(fixture.lines.usage, fixture.services.usage)
      ]?.flat,
    ).toBeCloseTo(4);

    // Replay overrides are indexed by the invoice that BILLS the activity (the
    // billing period index), not by the period the work happened in.
    const replay = await loadReplayAssumptions(
      context.db,
      context.tenantId,
      recentScenario,
      "2025-01-15T00:00:00Z",
      "2025-04-15T00:00:00Z",
    );
    expect(replay.horizon).toEqual({
      start_date: "2025-01-15T00:00:00Z",
      period_count: 3,
    });
    expect(
      replay.assumptions[
        assumptionKey(fixture.lines.hourly, fixture.services.hourly)
      ]?.overrides,
    ).toEqual({ 0: 0, 1: 1, 2: 2 });
    expect(
      replay.assumptions[
        assumptionKey(fixture.lines.usage, fixture.services.usage)
      ]?.overrides,
    ).toEqual({ 0: 0, 1: 3, 2: 0 });
    // (The 9 units used on 21 Mar are billed by the fourth invoice, beyond the
    // three-invoice replay, so they appear in no override.)
  });

  it("returns seeded issued invoices beside replay assumptions with normalized lines", async () => {
    const invoiceId = await seedIssuedInvoice(context, fixture);
    const replay = await loadReplayAssumptions(
      context.db,
      context.tenantId,
      fixture.scenario,
      "2025-01-15T00:00:00Z",
      "2025-02-15T00:00:00Z",
    );

    expect(replay.actual_invoices).toHaveLength(1);
    expect(replay.actual_invoices?.[0]).toMatchObject({
      invoice_id: invoiceId,
      invoice_number: "SIM-ACTUAL-001",
      status: "sent",
      period_start: "2025-01-15T00:00:00Z",
      subtotal: 10_000,
      tax: 1_000,
      total: 11_000,
    });
    expect(replay.actual_invoices?.[0].lines[0]).toMatchObject({
      service_id: fixture.services.hourly,
      net_amount: 10_000,
      tax_amount: 1_000,
      total: 11_000,
    });
    expect(
      replay.actual_invoices?.[0].invoice_view_model.items[0],
    ).toMatchObject({
      quantity: 2,
      unitPrice: 5_000,
      total: 10_000,
    });
    expect(
      replay.actual_invoices?.[0].invoice_view_model.customer.address,
    ).not.toBe("N/A");
    expect(replay.actual_invoices?.[0].invoice_view_model).toHaveProperty(
      "recurringItems",
    );
    expect(replay.actual_invoices?.[0].invoice_view_model).toMatchObject({
      hasMultipleLocations: false,
      groupsByLocation: [
        {
          location_id: fixture.locationId,
          location: { id: fixture.locationId },
          subtotal: 10_000,
          tax: 1_000,
          total: 11_000,
        },
      ],
    });
  });

  it("groups a simulated invoice by the contract lines' stored locations", async () => {
    const result = await simulateContractScenario(
      context.db,
      context.tenantId,
      fixture.scenario,
    );

    const viewModel = result.periods.find(
      (period) => period.lines.length > 1,
    )!.invoice_view_model;
    expect(
      viewModel.groupsByLocation?.map((group) => group.location_id),
    ).toEqual(expect.arrayContaining([fixture.locationId, null]));
    expect(viewModel.groupsByLocation).toHaveLength(2);
    expect(
      viewModel.groupsByLocation?.find((group) => group.location_id)?.location,
    ).toMatchObject({ id: fixture.locationId });
  });
});

async function seedSimulatorFixture(
  context: TestContext,
): Promise<SimulatorFixture> {
  const taxRateId = await setupClientTaxConfiguration(context, {
    regionCode: "US-NY",
    regionName: "New York",
    description: "Simulator integration tax",
    startDate: "2020-01-01T00:00:00.000Z",
    taxPercentage: 10,
  });
  await ensureClientBillingSettingsRow(context.db, {
    tenant: context.tenantId,
    clientId: context.clientId,
  });
  await context
    .db("clients")
    .where({
      tenant: context.tenantId,
      client_id: context.clientId,
    })
    .update({ billing_cycle: "monthly" });
  await context
    .db("client_billing_settings")
    .where({ tenant: context.tenantId, client_id: context.clientId })
    .update({
      billing_cycle_anchor_day_of_month: 15,
      billing_cycle_anchor_month_of_year: null,
      billing_cycle_anchor_day_of_week: null,
      billing_cycle_anchor_reference_date: null,
    });

  const location = await context
    .db("client_locations")
    .where({ tenant: context.tenantId, client_id: context.clientId })
    .first("location_id");
  if (!location?.location_id)
    throw new Error("Fixture client location is missing");

  const services = {
    fixed: await createPricedService(
      context,
      "Managed support",
      "fixed",
      10_000,
      taxRateId,
    ),
    hourly: await createPricedService(
      context,
      "Engineering",
      "hourly",
      5_000,
      taxRateId,
    ),
    usage: await createPricedService(
      context,
      "Cloud backup",
      "usage",
      200,
      taxRateId,
      "GB",
    ),
    product: await createPricedService(
      context,
      "Managed appliance",
      "fixed",
      2_500,
      taxRateId,
    ),
    license: await createPricedService(
      context,
      "Security license",
      "fixed",
      1_000,
      taxRateId,
    ),
  };
  await context
    .db("service_catalog")
    .where({ tenant: context.tenantId, service_id: services.product })
    .update({ item_kind: "product", is_license: false });
  await context
    .db("service_catalog")
    .where({ tenant: context.tenantId, service_id: services.license })
    .update({ item_kind: "product", is_license: true });

  const contractId = uuidv4();
  const clientContractId = uuidv4();
  const common = {
    contractId,
    clientContractId,
    clientId: context.clientId,
    startDate: "2025-01-15",
    endDate: "2026-12-31",
    billingFrequency: "monthly" as const,
    billingTiming: "arrears" as const,
  };
  const fixed = await createFixedPlanAssignment(context, services.fixed, {
    ...common,
    planName: "Managed support",
    baseRateCents: 10_000,
  });
  const hourly = await createFixedPlanAssignment(context, services.hourly, {
    ...common,
    planName: "Engineering",
    baseRateCents: 5_000,
  });
  const usage = await createFixedPlanAssignment(context, services.usage, {
    ...common,
    planName: "Cloud backup",
    baseRateCents: 200,
  });
  const product = await createFixedPlanAssignment(context, services.product, {
    ...common,
    planName: "Managed appliance",
    baseRateCents: 2_500,
    quantity: 2,
  });
  const license = await createFixedPlanAssignment(context, services.license, {
    ...common,
    planName: "Security license",
    baseRateCents: 1_000,
    quantity: 5,
  });

  await context
    .db("contract_lines")
    .where({ tenant: context.tenantId, contract_line_id: fixed.contractLineId })
    .update({ location_id: location.location_id });
  const hourlyConfig = await convertLineConfiguration(
    context,
    hourly.contractLineId,
    services.hourly,
    "Hourly",
  );
  await context.db("contract_line_service_hourly_configs").insert({
    tenant: context.tenantId,
    config_id: hourlyConfig,
    hourly_rate: 5_000,
    minimum_billable_time: 15,
    round_up_to_nearest: 15,
  });
  await context.db("contract_line_service_hourly_config").insert({
    tenant: context.tenantId,
    config_id: hourlyConfig,
    minimum_billable_time: 15,
    round_up_to_nearest: 15,
    enable_overtime: true,
    overtime_rate: 7_500,
    overtime_threshold: 8,
    enable_after_hours_rate: false,
    after_hours_multiplier: null,
  });
  await addBucketOverlay(
    context,
    hourly.contractLineId,
    services.hourly,
    60,
    1_000,
  );

  const usageConfig = await convertLineConfiguration(
    context,
    usage.contractLineId,
    services.usage,
    "Usage",
  );
  await context.db("contract_line_service_usage_config").insert({
    tenant: context.tenantId,
    config_id: usageConfig,
    unit_of_measure: "GB",
    enable_tiered_pricing: true,
    minimum_usage: 2,
    base_rate: 200,
  });
  await context.db("contract_line_service_rate_tiers").insert([
    {
      tenant: context.tenantId,
      tier_id: uuidv4(),
      config_id: usageConfig,
      min_quantity: 0,
      max_quantity: 10,
      rate: 200,
    },
    {
      tenant: context.tenantId,
      tier_id: uuidv4(),
      config_id: usageConfig,
      min_quantity: 10,
      max_quantity: null,
      rate: 150,
    },
  ]);

  await context.db("contract_pricing_schedules").insert({
    tenant: context.tenantId,
    schedule_id: uuidv4(),
    contract_id: contractId,
    effective_date: "2025-07-01",
    end_date: null,
    custom_rate: 12_500,
  });

  const scenario = await snapshotContractToScenario(
    context.db,
    context.tenantId,
    { contractId, clientContractId },
  );
  return {
    contractId,
    clientContractId,
    locationId: location.location_id,
    scenario,
    services,
    lines: {
      fixed: fixed.contractLineId,
      hourly: hourly.contractLineId,
      usage: usage.contractLineId,
      product: product.contractLineId,
      license: license.contractLineId,
    },
    configs: { hourly: hourlyConfig, usage: usageConfig },
  };
}

async function createPricedService(
  context: TestContext,
  name: string,
  billingMethod: "fixed" | "hourly" | "usage",
  rate: number,
  taxRateId: string,
  unitOfMeasure = "each",
): Promise<string> {
  const serviceId = await createTestService(context, {
    service_name: name,
    billing_method: billingMethod,
    default_rate: rate,
    unit_of_measure: unitOfMeasure,
    tax_rate_id: taxRateId,
  });
  await context
    .db("service_prices")
    .insert({
      tenant: context.tenantId,
      service_id: serviceId,
      currency_code: "USD",
      rate,
      effective_date: "1970-01-01",
    })
    .onConflict(["tenant", "service_id", "currency_code", "effective_date"])
    .merge({ rate });
  return serviceId;
}

async function convertLineConfiguration(
  context: TestContext,
  contractLineId: string,
  serviceId: string,
  type: "Hourly" | "Usage",
): Promise<string> {
  const config = await context
    .db("contract_line_service_configuration")
    .where({
      tenant: context.tenantId,
      contract_line_id: contractLineId,
      service_id: serviceId,
      configuration_type: "Fixed",
    })
    .first("config_id");
  if (!config?.config_id)
    throw new Error(`Missing config for ${contractLineId}`);
  await context
    .db("contract_line_service_fixed_config")
    .where({ tenant: context.tenantId, config_id: config.config_id })
    .delete();
  await context
    .db("contract_line_service_configuration")
    .where({ tenant: context.tenantId, config_id: config.config_id })
    .update({ configuration_type: type });
  await context
    .db("contract_lines")
    .where({ tenant: context.tenantId, contract_line_id: contractLineId })
    .update({ contract_line_type: type });
  return config.config_id;
}

async function addBucketOverlay(
  context: TestContext,
  contractLineId: string,
  serviceId: string,
  totalMinutes: number,
  overageRate: number,
): Promise<void> {
  const configId = uuidv4();
  await context.db("contract_line_service_configuration").insert({
    tenant: context.tenantId,
    config_id: configId,
    contract_line_id: contractLineId,
    service_id: serviceId,
    configuration_type: "Bucket",
    custom_rate: null,
    quantity: null,
  });
  await context.db("contract_line_service_bucket_config").insert({
    tenant: context.tenantId,
    config_id: configId,
    total_minutes: totalMinutes,
    billing_period: "monthly",
    overage_rate: overageRate,
    allow_rollover: true,
  });
  await context.db("contract_line_buckets").insert({
    tenant: context.tenantId,
    bucket_id: configId,
    contract_line_id: contractLineId,
    bucket_name: "Included support",
    total_minutes: totalMinutes,
    overage_rate: overageRate,
    allow_rollover: true,
    billing_period: "monthly",
    covers_all_services: false,
  });
  await context.db("contract_line_bucket_services").insert({
    tenant: context.tenantId,
    bucket_id: configId,
    contract_line_id: contractLineId,
    service_id: serviceId,
    burn_multiplier: 1,
  });
}

async function seedHistoricalActivity(
  context: TestContext,
  fixture: SimulatorFixture,
): Promise<void> {
  const ticketId = await createBillingTestTicket(
    {
      db: context.db,
      tenantId: context.tenantId,
    },
    {
      clientId: context.clientId,
      title: "Simulator parity activity",
      ticketNumber: `SIM-${uuidv4().slice(0, 8)}`,
    },
  );
  const timeEntry = (
    date: string,
    minutes: number,
  ): Record<string, unknown> => ({
    tenant: context.tenantId,
    entry_id: uuidv4(),
    client_id: context.clientId,
    contract_line_id: fixture.lines.hourly,
    work_item_id: ticketId,
    work_item_type: "ticket",
    user_id: context.userId,
    service_id: fixture.services.hourly,
    entry_date: date,
    work_date: date,
    start_time: `${date}T09:00:00Z`,
    end_time: new Date(
      new Date(`${date}T09:00:00Z`).getTime() + minutes * 60_000,
    ).toISOString(),
    billable_duration: minutes,
    is_billable: true,
    invoiced: false,
    approval_status: "APPROVED",
    work_timezone: "UTC",
  });
  await insertSupportedRows(context.db, "time_entries", [
    timeEntry("2025-01-20", 60),
    timeEntry("2025-02-20", 120),
  ]);
  await insertSupportedRows(context.db, "usage_tracking", [
    {
      tenant: context.tenantId,
      usage_id: uuidv4(),
      client_id: context.clientId,
      contract_line_id: fixture.lines.usage,
      service_id: fixture.services.usage,
      usage_date: "2025-01-21",
      quantity: 3,
      is_billable: true,
      invoiced: false,
    },
    {
      tenant: context.tenantId,
      usage_id: uuidv4(),
      client_id: context.clientId,
      contract_line_id: fixture.lines.usage,
      service_id: fixture.services.usage,
      usage_date: "2025-03-21",
      quantity: 9,
      is_billable: true,
      invoiced: false,
    },
  ]);
}

async function seedIssuedInvoice(
  context: TestContext,
  fixture: SimulatorFixture,
): Promise<string> {
  const invoiceId = uuidv4();
  await insertSupportedRows(context.db, "invoices", [
    {
      tenant: context.tenantId,
      invoice_id: invoiceId,
      client_id: context.clientId,
      company_id: context.clientId,
      invoice_number: "SIM-ACTUAL-001",
      invoice_date: "2025-02-15T00:00:00Z",
      due_date: "2025-03-15T00:00:00Z",
      billing_period_start: "2025-01-15",
      billing_period_end: "2025-02-15",
      subtotal: 10_000,
      tax: 1_000,
      total_amount: 11_000,
      credit_applied: 0,
      currency_code: "USD",
      status: "sent",
      is_manual: false,
      tax_source: "internal",
    },
  ]);
  await insertSupportedRows(context.db, "invoice_charges", [
    {
      tenant: context.tenantId,
      item_id: uuidv4(),
      invoice_id: invoiceId,
      service_id: fixture.services.hourly,
      // The hourly contract line has no location: replay must take the charge's.
      location_id: fixture.locationId,
      description: "Engineering",
      quantity: 2,
      unit_price: 5_000,
      net_amount: 10_000,
      tax_amount: 1_000,
      tax_rate: 10,
      tax_region: "US-NY",
      is_taxable: true,
      is_discount: false,
      is_manual: false,
      total_price: 11_000,
      created_by: context.userId,
      updated_by: context.userId,
    },
  ]);
  return invoiceId;
}

async function insertSupportedRows(
  db: Knex,
  table: string,
  rows: Array<Record<string, unknown>>,
): Promise<void> {
  const columns = await db(table).columnInfo();
  await db(table).insert(
    rows.map((row) =>
      Object.fromEntries(
        Object.entries(row).filter(([column]) => column in columns),
      ),
    ),
  );
}

async function persistScenarioServicePeriods(
  context: TestContext,
  scenario: ContractScenario,
): Promise<void> {
  for (const line of scenario.lines) {
    const product = line.services.find(
      (service) => service.item_kind === "product",
    );
    const chargeFamily = product
      ? product.is_license
        ? "license"
        : "product"
      : line.contract_line_type.toLowerCase();
    await insertSupportedRows(context.db, "recurring_service_periods", [
      {
        tenant: context.tenantId,
        record_id: uuidv4(),
        schedule_key: `parity:${line.key}`,
        period_key: `2025-01-15:2025-02-15`,
        revision: 1,
        obligation_id: line.origin_contract_line_id ?? line.key,
        charge_family: chargeFamily,
        cadence_owner: "contract",
        due_position: "arrears",
        lifecycle_state: "generated",
        service_period_start: "2025-01-15",
        service_period_end: "2025-02-15",
        invoice_window_start: "2025-02-15",
        invoice_window_end: "2025-03-15",
        provenance_kind: "generated",
        source_rule_version: "parity-v1",
        reason_code: "initial_materialization",
        source_run_key: "contract-simulator-parity",
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
    ]);
  }
}
