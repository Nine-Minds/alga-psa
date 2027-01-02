import { reconcileRepairedPoolDraws } from "@alga-psa/shared/billingClients/bucketUsageService";
import { appendFileSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { translateManualInvoiceFailure } from "@alga-psa/billing/components/billing-dashboard/manualInvoiceErrorTranslation";
import { createRequire } from "node:module";
import { runWithTenant } from "@alga-psa/db";
import { ContractLineServiceConfigurationService } from "@alga-psa/billing/services/contractLineServiceConfigurationService";
import { getContractLineEditVersion, saveContractLineEdit } from "@alga-psa/billing/actions/contractLineSaveAction";
import { getContractLineServicesWithConfigurations } from "@alga-psa/billing/actions/contractLineServiceActions";
import { getContractOverview } from "@alga-psa/billing/actions/contractActions";
import { deleteConfiguration } from "@alga-psa/billing/actions/contractLineServiceConfigurationActions";
import { ensureTemplateLineSnapshot } from "@alga-psa/billing/actions/contractLineMappingActions";
import { cloneContractLineToContract, cloneTemplateLineToContract } from "@alga-psa/billing/repositories/contractLineRepository";
import { BillingEngine } from "@alga-psa/billing/lib/billing/billingEngine";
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
  IUsageBasedCharge,
  IBucketCharge,
} from "@alga-psa/types";
import { adjustQuantityDraw, adjustTimeSpanDraw } from "@alga-psa/shared/billingClients/drawAdjustments";
import { resolveBucketForLine } from "@alga-psa/shared/billingClients/bucketUsageService";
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
import { resolveScenarioServiceRateDisplay } from "@ee/lib/billing/simulator/scenarioServicePricing";
import { assumptionKey, setHourlyCustomRate, setUsageCustomRate, usageCustomRate } from "@ee/lib/billing/simulator/syntheticActivity";
import { generateInvoiceForNormalizedSelectionInputs, previewGroupedInvoicesForSelectionInputs, previewInvoiceForSelectionInput } from "@alga-psa/billing/actions/invoiceGeneration";
import { buildContractCadenceDueSelectionInput } from "@alga-psa/shared/billingClients/recurringRunExecutionIdentity";
import { loadContractLineServiceRoster } from "@alga-psa/billing/lib/billing/contractLineServiceRoster";
import { isRepairInEffect } from "@alga-psa/shared/billingClients/repairCutover";
import { fingerprintTenantTables } from "../utils/tableFingerprint";

process.env.DB_PORT =
  process.env.DB_PORT === "6432" ? "5432" : process.env.DB_PORT;

type RepairOptions = { today?: string };
const repairMigrations = {
  forward: createRequire(import.meta.url)(
    "../../../../../server/migrations/20270101110000_persist_usage_pool_only_configurations.cjs",
  ) as { repairTenant(db: Knex, tenant: string, options?: RepairOptions): Promise<{ repaired: number; repairedPoolUsage: number; existingUsageWithPool: number; hourlyWithoutCurrentPrice: number }> },
  bucket: createRequire(import.meta.url)(
    "../../../../../server/migrations/20270101120000_repair_legacy_bucket_memberships.cjs",
  ) as { repairLiveTenant(db: Knex, tenant: string, options?: RepairOptions): Promise<{ repaired: number; skipped: number; unresolved: number }> },
};

/**
 * The fixtures bill January to April 2025. The repair takes effect from the
 * first period that starts on or after the day it runs, so unless a test says
 * otherwise the repair ran before those periods and applies to all of them.
 */
const REPAIR_BEFORE_HISTORY = "2025-01-01";
const repairMemberships = (db: Knex, tenant: string, options: RepairOptions = {}) =>
  repairMigrations.forward.repairTenant(db, tenant, { today: REPAIR_BEFORE_HISTORY, ...options });
const repairLegacyBucket = (db: Knex, tenant: string, options: RepairOptions = {}) =>
  repairMigrations.bucket.repairLiveTenant(db, tenant, { today: REPAIR_BEFORE_HISTORY, ...options });

const resolveCatalogRateToday = (rows: Array<{ effective_date: string | Date; rate: number }>) => {
  const today = new Date().toISOString().slice(0, 10);
  const effective = rows
    .map((row) => ({ day: new Date(row.effective_date).toISOString().slice(0, 10), rate: Number(row.rate) }))
    .filter((row) => row.day <= today)
    .sort((a, b) => a.day.localeCompare(b.day));
  return effective.at(-1)?.rate ?? null;
};

let authenticatedTenant = "";
let authenticatedUser = "";
let actionDatabase: Knex | undefined;
vi.mock("@alga-psa/db", async (importOriginal) => {
  const original = (await importOriginal()) as typeof import("@alga-psa/db");
  return {
    ...original,
    createTenantKnex: (tenant?: string | null) => actionDatabase
      ? Promise.resolve({ knex: actionDatabase, tenant: authenticatedTenant })
      : original.createTenantKnex(tenant),
  };
});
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
vi.mock("@alga-psa/auth/withAuth", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@alga-psa/auth/withAuth")),
  withAuth:
    (handler: (...args: unknown[]) => unknown) =>
    (...args: unknown[]) =>
      handler(
        { user_id: authenticatedUser, user_type: "internal", tenant: authenticatedTenant },
        { tenant: authenticatedTenant },
        ...args,
      ),
}));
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
  }, 600_000);

  beforeEach(async () => {
    context = await helpers.beforeEach();
    authenticatedTenant = context.tenantId;
    authenticatedUser = context.userId;
  }, 60_000);

  afterAll(async () => {
    await helpers.afterAll();
  }, 60_000);

  it.each(["all missing", "mixed", "bucket only", "explicit zero"] as const)(
    "matches production hourly loading before and after repair (%s)",
    async (kind) => {
      const mixed = kind === "mixed";
      const bucket = kind === "bucket only";
      const explicitZero = kind === "explicit zero";
      const configured = mixed || explicitZero;
      const fixture = await seedSimulatorFixture(context, bucket);
      const db = context.db;
      const tenant = context.tenantId;
      // Remove unrelated seed drift before inserting the case under test.
      await repairMemberships(db, tenant);
      const line = fixture.lines.hourly;
      const historical = fixture.services.hourly;
      const available = await createPricedService(context, "Current hourly service", "hourly", 8000, undefined);
      await db("contract_line_services").insert({ tenant, contract_line_id: line, service_id: available });
      await db("service_prices").insert({
        tenant, service_id: historical, currency_code: "USD",
        effective_date: "2026-01-01", rate: 0, is_retired: true,
      });

      await db("contract_lines").where({ tenant, contract_line_id: line }).update({ cadence_owner: "contract" });
      const buckets = () => db("contract_line_buckets").where({ tenant, contract_line_id: line });
      const originalBuckets = await buckets();
      if (!configured) {
        for (const table of ["contract_line_service_hourly_configs", "contract_line_service_hourly_config"]) {
          await db(table).where({ tenant, config_id: fixture.configs.hourly }).delete();
        }
        await db("contract_line_service_configuration").where({ tenant, config_id: fixture.configs.hourly }).delete();
      } else {
        await db("contract_line_service_configuration").where({ tenant, config_id: fixture.configs.hourly })
          .update({ custom_rate: 0 });
        await db("contract_line_service_hourly_configs").where({ tenant, config_id: fixture.configs.hourly })
          .update({ hourly_rate: 0, hourly_rate_explicit_zero: explicitZero });
      }
      await seedHistoricalActivity(context, fixture);
      const january = db("time_entries").where({ tenant, contract_line_id: line, work_date: "2025-01-20" });
      const activity = await january.clone().first();
      if (kind === "bucket only") {
        await january.update({ billable_duration: 120, end_time: "2025-01-20T11:00:00Z" });
        await insertSupportedRows(db, "bucket_usage", [{
          tenant, usage_id: uuidv4(), bucket_id: originalBuckets[0].bucket_id, client_id: context.clientId,
          contract_line_id: line,
          period_start: "2025-01-15", period_end: "2025-02-14",
          minutes_used: 120, overage_minutes: 60, rolled_over_minutes: 0, hours_used: 2, overage_hours: 1,
        }]);
      }
      await insertSupportedRows(db, "time_entries", [{
        tenant, entry_id: uuidv4(), user_id: context.userId, contract_line_id: line,
        service_id: available, work_item_id: activity.work_item_id, work_item_type: "ticket",
        start_time: activity.start_time, end_time: activity.end_time, work_date: "2025-01-20",
        work_timezone: "UTC", billable_duration: 60, approval_status: "APPROVED", invoiced: false,
      }]);

      const assertHistoricalCharges = async (expected: Record<string, number>) => {
        const scenario = await snapshotContractToScenario(db, tenant, {
          contractId: fixture.contractId, clientContractId: fixture.clientContractId,
        });
        const hourly = scenario.lines.find((entry) => entry.key === line)!;
        expect(hourly.services.filter((service) => service.configuration.configuration_type === "Hourly")
          .map((service) => service.service_id).sort()).toEqual(Object.keys(expected).sort());
        expect(hourly.services.find((service) => service.service_id === historical &&
          service.configuration.configuration_type === "Hourly")?.default_rate).toBeNull();

        scenario.lines = [hourly];
        scenario.horizon = { start_date: "2025-01-15T00:00:00Z", period_count: 2 };
        for (const id of [historical, available]) {
          scenario.assumptions[assumptionKey(line, id)] = { flat: id === historical && kind === "bucket only" ? 2 : 1 };
        }
        const simulated = await simulateContractScenario(db, tenant, scenario);
        const simulatedCharges = simulated.periods.flatMap((period) => period.lines);

        const engine = BillingEngine.forTransaction(db as Knex.Transaction, tenant);
        const billingPeriod = { tenant, startDate: "2025-01-15", endDate: "2025-02-15" };
        const clientLine = {
          client_contract_line_id: line, contract_line_id: line, client_contract_id: fixture.clientContractId,
          client_id: context.clientId, contract_line_name: hourly.contract_line_name, contract_line_type: "Hourly",
          currency_code: "USD", billing_timing: "arrears" as const, is_active: true, start_date: "2025-01-15", end_date: null,
        };
        const timing = {
          duePosition: "arrears" as const, servicePeriodStart: "2025-01-15", servicePeriodEnd: "2025-02-15",
          servicePeriodStartExclusive: "2025-01-15", servicePeriodEndExclusive: "2025-02-15", coverageRatio: 1,
          servicePeriodRecordId: null,
        };
        const live = await engine["calculateTimeBasedCharges"](context.clientId, billingPeriod, clientLine, "monthly", timing);
        const expectedHourly = Object.entries(expected).filter(([id]) => !bucket || id !== historical).sort();
        expect(live.map((charge) => [charge.serviceId, charge.duration, charge.rate, charge.total]).sort()).toEqual(
          expectedHourly.map(([id, total]) => [id, 1, total, total]),
        );
        expect(simulatedCharges.filter((charge) => charge.charge_type === "time")
          .map((charge) => [charge.service_id, charge.quantity, charge.unit_price, charge.net_amount]).sort()).toEqual(
          expectedHourly.map(([id, total]) => [id, 1, total, total]),
        );
        expect(simulatedCharges.map((charge) => [charge.service_id, charge.net_amount]).sort(),
          JSON.stringify(simulated.diagnostics)).toEqual(Object.entries(expected).sort());
        if (bucket) {
          // The ordinary loader must still see both hours when pools are ignored.
          const unpooled = await engine["calculateFamilyCharges"]("hourly", {
            clientId: context.clientId, billingPeriod, line: clientLine, cycle: "monthly", timing, pools: "ignore",
          });
          expect(unpooled).toContainEqual(expect.objectContaining({ serviceId: historical, duration: 2, total: 10000 }));
          const poolCharges = await engine["calculateFamilyCharges"]("bucket", {
            clientId: context.clientId, billingPeriod, line: clientLine, cycle: "monthly", timing,
          });
          expect(poolCharges).toEqual([expect.objectContaining({
            type: "bucket", hoursUsed: 2, overageHours: 1, overageRate: 1000, total: 1000,
          })]);
          expect(simulatedCharges.find((charge) => charge.service_id === historical)).toMatchObject({
            charge_type: "bucket", quantity: 1, unit_price: 1000,
          });
        }
      };

      const historicalCharge = kind === "bucket only" ? 1000 : explicitZero ? 0 : 5000;
      await assertHistoricalCharges(configured
        ? { [historical]: historicalCharge }
        : { [historical]: historicalCharge, [available]: 8000 });
      const metrics = await repairMemberships(db, tenant);
      expect(metrics).toMatchObject({
        repaired: kind === "all missing" ? 2 : 1,
        hourlyWithoutCurrentPrice: kind === "all missing" ? 1 : 0,
      });
      await assertHistoricalCharges({ [historical]: historicalCharge, [available]: 8000 });
      expect(await repairMemberships(db, tenant)).toMatchObject({ repaired: 0, hourlyWithoutCurrentPrice: 0 });
      expect(await buckets()).toEqual(originalBuckets);
    },
  );

  it("matches production billing after clearing saved base and hourly overrides", async () => {
    const fixture = await seedSimulatorFixture(context, false);
    const { db, tenantId: tenant } = context;
    const lineId = fixture.lines.hourly;
    const serviceId = fixture.services.hourly;
    const config = { tenant, config_id: fixture.configs.hourly };
    const baseConfig = () => db("contract_line_service_configuration").where(config);
    const hourlyConfig = () => db("contract_line_service_hourly_configs").where(config);
    await baseConfig().update({ custom_rate: 7500 });
    await hourlyConfig().update({ hourly_rate: 10000 });
    await db("contract_lines").where({ tenant, contract_line_id: lineId }).update({ cadence_owner: "contract" });
    await db("service_prices").insert([
      { tenant, service_id: serviceId, currency_code: "USD", effective_date: "2025-01-15", rate: 12500 },
      { tenant, service_id: serviceId, currency_code: "USD", effective_date: "2025-02-15", rate: 15000 },
    ]);
    await seedHistoricalActivity(context, fixture);
    for (const workDate of ["2025-01-20", "2025-02-20"]) {
      await db("time_entries").where({ tenant, contract_line_id: lineId, work_date: workDate })
        .update({ billable_duration: 180, end_time: `${workDate}T12:00:00Z` });
    }

    const snapshot = await snapshotContractToScenario(db, tenant, {
      contractId: fixture.contractId, clientContractId: fixture.clientContractId,
    });
    const original = structuredClone(snapshot);
    const scenario = structuredClone(snapshot);
    const line = scenario.lines.find((entry) => entry.key === lineId)!;
    const service = line.services.find((entry) => entry.service_id === serviceId)!;
    expect(service).toMatchObject({ custom_rate: 7500, configuration: { hourly_rate: 10000 } });
    scenario.lines = [line];
    // The first invoice closes before eligible activity begins. The next two bill in arrears.
    scenario.horizon = { start_date: "2025-01-15", period_count: 3 };
    scenario.assumptions[assumptionKey(lineId, serviceId)] = { flat: 3 };
    const dates = ["2025-01-15", "2025-02-15", "2025-03-15"];

    const assertSimulation = async (rates: number[]) => {
      const result = await simulateContractScenario(db, tenant, scenario);
      expect(result.periods.map((period) => period.subtotal)).toEqual([0, ...rates.map((rate) => rate * 3)]);
      expect(result.periods[0].lines).toEqual([]);
      for (const [index, period] of result.periods.slice(1).entries()) {
        expect(resolveScenarioServiceRateDisplay(service, "USD", [dates[index]]))
          .toEqual({ rate: rates[index], varies: false });
        expect(period.lines).toEqual([expect.objectContaining({
          service_id: serviceId, charge_type: "time", quantity: 3,
          unit_price: rates[index], net_amount: rates[index] * 3,
        })]);
        expect(period.total).toBe(rates[index] * 3 + period.tax);
      }
    };
    await assertSimulation([10000, 10000]);
    setHourlyCustomRate(service, null);
    expect(service).toMatchObject({ custom_rate: null, configuration: { hourly_rate: null } });
    const inheritedRates = [12500, 15000];
    await assertSimulation(inheritedRates);
    setHourlyCustomRate(service, 0);
    await assertSimulation([0, 0]);
    expect(snapshot).toEqual(original);
    expect(Number((await baseConfig().first()).custom_rate)).toBe(7500);
    expect(Number((await hourlyConfig().first()).hourly_rate)).toBe(10000);

    // Match the persisted state asserted by contractLineSave.db.test.ts after a Lines clear.
    await baseConfig().update({ custom_rate: null });
    await hourlyConfig().update({ hourly_rate: null, hourly_rate_explicit_zero: false });
    const engine = BillingEngine.forTransaction(db as Knex.Transaction, tenant);
    const clientLine = {
      client_contract_line_id: lineId, contract_line_id: lineId, client_contract_id: fixture.clientContractId,
      client_id: context.clientId, contract_line_name: line.contract_line_name, contract_line_type: "Hourly",
      currency_code: "USD", billing_timing: "arrears" as const, is_active: true, start_date: "2025-01-15", end_date: null,
    };
    for (const [index, rate] of inheritedRates.entries()) {
      const [startDate, endDate] = dates.slice(index, index + 2);
      const timing = {
        duePosition: "arrears" as const, servicePeriodStart: startDate, servicePeriodEnd: endDate,
        servicePeriodStartExclusive: startDate, servicePeriodEndExclusive: endDate, coverageRatio: 1,
        servicePeriodRecordId: null,
      };
      const charges = await engine["calculateTimeBasedCharges"](
        context.clientId, { tenant, startDate, endDate }, clientLine, "monthly", timing,
      );
      expect(charges).toEqual([expect.objectContaining({ serviceId, duration: 3, rate, total: rate * 3 })]);
    }
  });

  it("inherits dated hourly prices on a legacy Fixed line before and after membership repair", async () => {
    const { db, tenantId: tenant, clientId } = context;
    const fixture = await seedSimulatorFixture(context, false);
    await repairMemberships(db, tenant);

    const lineId = fixture.lines.fixed;
    const serviceId = fixture.services.hourly;
    const config = { tenant, config_id: fixture.configs.hourly };
    await db("contract_line_services")
      .where({ tenant, contract_line_id: fixture.lines.hourly, service_id: serviceId })
      .update({ contract_line_id: lineId });
    await db("contract_line_service_configuration").where(config)
      .update({ contract_line_id: lineId, custom_rate: 7500 });
    await db("contract_line_service_hourly_configs").where(config).update({ hourly_rate: 10000 });
    await db("contract_lines").where({ tenant, contract_line_id: lineId }).update({ cadence_owner: "contract" });
    await db("service_prices").insert([
      { tenant, service_id: serviceId, currency_code: "USD", effective_date: "2025-01-15", rate: 12500 },
      { tenant, service_id: serviceId, currency_code: "USD", effective_date: "2025-02-15", rate: 15000 },
    ]);
    await seedHistoricalActivity(context, fixture);
    for (const workDate of ["2025-01-20", "2025-02-20"]) {
      await db("time_entries").where({ tenant, contract_line_id: fixture.lines.hourly, work_date: workDate })
        .update({ contract_line_id: lineId, billable_duration: 180, end_time: `${workDate}T12:00:00Z` });
    }

    // Make the membership repair do real work outside the line being priced.
    await db("contract_line_services").insert({
      tenant, contract_line_id: fixture.lines.usage, service_id: fixture.services.fixed,
    });

    const loadSnapshot = () => snapshotContractToScenario(db, tenant, {
      contractId: fixture.contractId, clientContractId: fixture.clientContractId,
    });
    const assertParity = async () => {
      const original = await loadSnapshot();
      const scenario = structuredClone(original);
      const line = scenario.lines.find((entry) => entry.key === lineId)!;
      const service = line.services.find((entry) => entry.service_id === serviceId)!;
      expect(line.contract_line_type).toBe("Fixed");
      expect(service).toMatchObject({ custom_rate: 7500, configuration: { hourly_rate: 10000 } });
      scenario.lines = [line];
      // The January 15 invoice has no eligible service period yet. The next two are in arrears.
      scenario.horizon = { start_date: "2025-01-15", period_count: 3 };
      scenario.assumptions[assumptionKey(lineId, serviceId)] = { flat: 3 };

      const dates = ["2025-01-15", "2025-02-15", "2025-03-15"];
      const clientLine = {
        client_contract_line_id: lineId, contract_line_id: lineId, client_contract_id: fixture.clientContractId,
        client_id: clientId, contract_line_name: line.contract_line_name, contract_line_type: "Fixed",
        currency_code: "USD", billing_timing: "arrears" as const, is_active: true, start_date: dates[0], end_date: null,
      };

      for (const [edit, rates] of [
        ["saved", [10000, 10000]],
        ["clear", [12500, 15000]],
        ["zero", [0, 0]],
      ] as const) {
        if (edit !== "saved") setHourlyCustomRate(service, edit === "clear" ? null : 0);
        if (edit === "clear") {
          expect(service).toMatchObject({
            custom_rate: null, configuration_custom_rate: null, configuration: { hourly_rate: null },
          });
        }

        const simulated = await simulateContractScenario(db, tenant, scenario);
        expect(simulated.periods).toHaveLength(3);
        expect(simulated.periods[0].lines).toEqual([]);
        for (const [index, rate] of rates.entries()) {
          const period = simulated.periods[index + 1];
          expect(resolveScenarioServiceRateDisplay(service, "USD", [dates[index]]))
            .toEqual({ rate, varies: false });
          expect(period.lines.filter((charge) => charge.charge_type === "time"), edit).toEqual([
            expect.objectContaining({ service_id: serviceId, quantity: 3, unit_price: rate, net_amount: rate * 3 }),
          ]);
          expect(period.lines.filter((charge) => charge.charge_type === "fixed")).toEqual([
            expect.objectContaining({ service_id: fixture.services.fixed, net_amount: 10000 }),
          ]);
          expect(period.subtotal).toBe(10000 + rate * 3);
          expect(period.total).toBe(period.subtotal + period.tax);
        }

        // Use a savepoint for the equivalent persisted input and roll it back after pricing.
        const trx = await (db as Knex.Transaction).transaction();
        try {
          if (edit !== "saved") {
            await trx("contract_line_service_configuration").where(config).update({ custom_rate: null });
            await trx("contract_line_service_hourly_configs").where(config).update({
              hourly_rate: edit === "zero" ? 0 : null, hourly_rate_explicit_zero: edit === "zero",
            });
          }
          // Overview and Lines read the same persisted input through the real actions. The
          // rate they show must be the one billing and the simulator use, not the $75 base.
          // Display reads at today's date, so the inherited case is checked against the
          // catalog price in force today rather than a dated period.
          actionDatabase = trx;
          try {
            const displayed = await runWithTenant(tenant, async () => ({
              lines: await getContractLineServicesWithConfigurations(lineId, "live"),
              overview: await getContractOverview(fixture.contractId),
            }));
            if (!Array.isArray(displayed.lines) || !("contractLines" in displayed.overview)) throw new Error("display read failed");
            const lineRate = displayed.lines.find(({ service: member }) => member.service_id === serviceId)!.effective_hourly_rate;
            const overviewRate = displayed.overview.contractLines.find((entry) => entry.contract_line_id === lineId)!
              .services.find((entry) => entry.service_id === serviceId)!.custom_rate;
            expect(overviewRate, edit).toBe(lineRate);
            if (edit === "saved") expect(lineRate).toBe(10000);
            if (edit === "zero") expect(lineRate).toBe(0);
            if (edit === "clear") expect(lineRate).toBe(resolveCatalogRateToday(await trx("service_prices")
              .where({ tenant, service_id: serviceId, currency_code: "USD" }).select("effective_date", "rate")));
          } finally {
            actionDatabase = undefined;
          }
          const engine = BillingEngine.forTransaction(trx, tenant);
          for (const [index, rate] of rates.entries()) {
            const [startDate, endDate] = dates.slice(index, index + 2);
            const timing = {
              duePosition: "arrears" as const, servicePeriodStart: startDate, servicePeriodEnd: endDate,
              servicePeriodStartExclusive: startDate, servicePeriodEndExclusive: endDate, coverageRatio: 1,
              servicePeriodRecordId: null,
            };
            const billingPeriod = { tenant, startDate, endDate };
            const hourly = await engine["calculateTimeBasedCharges"](clientId, billingPeriod, clientLine, "monthly", timing);
            const fixed = await engine["calculateFixedPriceCharges"](clientId, billingPeriod, clientLine, "monthly", timing);
            expect(hourly).toEqual([expect.objectContaining({ serviceId, duration: 3, rate, total: rate * 3 })]);
            expect(fixed).toEqual([expect.objectContaining({ serviceId: fixture.services.fixed, total: 10000 })]);
            const period = simulated.periods[index + 1];
          expect(resolveScenarioServiceRateDisplay(service, "USD", [dates[index]]))
            .toEqual({ rate, varies: false });
            const subtotal = hourly[0].total + fixed[0].total;
            expect(subtotal).toBe(period.subtotal);
            expect(subtotal + hourly[0].tax_amount + fixed[0].tax_amount).toBe(period.total);
          }
        } finally {
          await trx.rollback();
        }
      }

      expect(Number((await db("contract_line_service_configuration").where(config).first()).custom_rate)).toBe(7500);
      const savedHourly = await db("contract_line_service_hourly_configs").where(config).first();
      expect(Number(savedHourly.hourly_rate)).toBe(10000);
      expect(savedHourly.hourly_rate_explicit_zero).toBe(false);
      expect(await loadSnapshot()).toEqual({ ...original, scenario_id: expect.any(String) });
    };

    await assertParity();
    expect(await repairMemberships(db, tenant)).toMatchObject({ repaired: 1, hourlyWithoutCurrentPrice: 0 });
    await assertParity();
    expect(await repairMemberships(db, tenant)).toMatchObject({ repaired: 0 });
    await assertParity();
  });

  it("compares production and simulation for Fixed and Usage repair", async () => {
    const db = context.db;
    const tenant = context.tenantId;
    const fixture = await seedSimulatorFixture(context, false);
    const fixedLine = fixture.lines.fixed;
    const usageLine = fixture.lines.usage;
    const lineIds = [fixedLine, usageLine];
    await repairMemberships(db, tenant);
    await db("contract_lines").where({ tenant }).whereIn("contract_line_id", lineIds).update({ cadence_owner: "contract" });
    const configIds = await db("contract_line_service_configuration").where({ tenant })
      .whereIn("contract_line_id", lineIds).pluck<string[]>("config_id");
    await db("contract_line_service_rate_tiers").where({ tenant }).whereIn("config_id", configIds).delete();
    await db("contract_line_service_fixed_config").where({ tenant }).whereIn("config_id", configIds).delete();
    await db("contract_line_service_usage_config").where({ tenant }).whereIn("config_id", configIds).delete();
    await db("contract_line_service_configuration").where({ tenant }).whereIn("config_id", configIds).delete();
    await seedHistoricalActivity(context, fixture);

    const compare = async () => {
      const scenario = await snapshotContractToScenario(db, tenant, {
        contractId: fixture.contractId, clientContractId: fixture.clientContractId,
      });
      const start = "2025-01-15";
      const end = "2025-02-15";
      scenario.horizon = { start_date: `${start}T00:00:00Z`, period_count: 2 };
      scenario.assumptions[assumptionKey(usageLine, fixture.services.usage)] = { flat: 3 };
      const engine = BillingEngine.forTransaction(db as Knex.Transaction, tenant);
      return Promise.all(scenario.lines.filter((line) => lineIds.includes(line.key)).map(async (line) => {
        const timing = {
          duePosition: "arrears" as const, servicePeriodStart: start, servicePeriodEnd: end,
          servicePeriodStartExclusive: start, servicePeriodEndExclusive: end, coverageRatio: 1,
          servicePeriodRecordId: null,
        };
        const live = await engine["calculateFamilyCharges"](line.key === fixedLine ? "fixed" : "usage", {
          clientId: context.clientId, billingPeriod: { tenant, startDate: start, endDate: end },
          line: {
            client_contract_line_id: line.key, contract_line_id: line.key, client_contract_id: fixture.clientContractId,
            client_id: context.clientId, contract_line_name: line.contract_line_name,
            contract_line_type: line.contract_line_type, currency_code: "USD", billing_timing: "arrears",
            is_active: true, start_date: start, end_date: null,
          },
          cycle: "monthly", timing,
        });
        const simulated = await simulateContractScenario(db, tenant, { ...scenario, lines: [line] });
        return {
          type: line.contract_line_type,
          live: live.map((charge) => charge.total),
          simulated: simulated.periods.flatMap((period) => period.lines.map((charge) => charge.net_amount)),
          diagnostics: simulated.diagnostics.map((diagnostic) => diagnostic.message),
        };
      }));
    };

    const before = await compare();
    expect(await repairMemberships(db, tenant)).toMatchObject({ repaired: 2, hourlyWithoutCurrentPrice: 0 });
    const after = await compare();
    expect(after).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "Fixed", simulated: [10000], live: [10000] }),
      expect.objectContaining({ type: "Usage", simulated: [600], live: [600] }),
    ]));
    expect(before).toEqual(expect.arrayContaining([
      { type: "Fixed", live: [], simulated: [], diagnostics: ["Has no services, so it adds no charges."] },
      { type: "Usage", live: [600], simulated: [600], diagnostics: [] },
    ]));
    expect(await repairMemberships(db, tenant)).toMatchObject({ repaired: 0 });
  });

  describe("repair start date", () => {
    /**
     * The repair takes effect from each contract's first billing period that
     * starts on or after the day it ran. Service periods here run on the 15th
     * and are invoiced one period later.
     */
    const periods = [
      { start: "2025-01-15", end: "2025-02-15", windowStart: "2025-02-15T00:00:00Z", windowEnd: "2025-03-15T00:00:00Z" },
      { start: "2025-02-15", end: "2025-03-15", windowStart: "2025-03-15T00:00:00Z", windowEnd: "2025-04-15T00:00:00Z" },
    ] as const;
    /** The repair ran between the two periods: the first is earlier, the second is not. */
    const REPAIRED_ON = "2025-02-01";

    const timingFor = (period: (typeof periods)[number]) => ({
      duePosition: "arrears" as const, servicePeriodStart: period.start, servicePeriodEnd: period.end,
      servicePeriodStartExclusive: period.start, servicePeriodEndExclusive: period.end, coverageRatio: 1,
      servicePeriodRecordId: null,
    });
    const clientLineFor = (fixture: SimulatorFixture, lineKey: string, type: string, period: (typeof periods)[number]) => ({
      client_contract_line_id: lineKey, contract_line_id: lineKey, client_contract_id: fixture.clientContractId,
      client_id: context.clientId, contract_line_name: lineKey, contract_line_type: type,
      currency_code: "USD", billing_timing: "arrears" as const, is_active: true, start_date: period.start, end_date: null,
    });
    const sum = (amounts: number[]) => amounts.reduce((total, amount) => total + amount, 0);

    /** What billing, the preview and the screens say about one period of one line. */
    const measure = async (
      fixture: SimulatorFixture,
      lineKey: string,
      type: "Fixed" | "Hourly",
      assumptions: (periodIndex: number) => Record<string, { flat: number }>,
    ) => {
      const { db, tenantId: tenant, clientId } = context;
      const engine = BillingEngine.forTransaction(db as Knex.Transaction, tenant);
      const snapshot = await snapshotContractToScenario(db, tenant, {
        contractId: fixture.contractId, clientContractId: fixture.clientContractId,
      });
      const line = snapshot.lines.find((entry) => entry.key === lineKey)!;
      const roster = await loadContractLineServiceRoster(db, tenant, lineKey, type, "USD", periods[0].start);
      return Promise.all(periods.map(async (period, index) => {
        const billingPeriod = { tenant, startDate: period.start, endDate: period.end };
        const live = await engine["calculateFamilyCharges"](type === "Fixed" ? "fixed" : "hourly", {
          clientId, billingPeriod, line: clientLineFor(fixture, lineKey, type, period),
          cycle: "monthly", timing: timingFor(period),
        });
        // Pool charges are part of the live bill of a line that carries a pool.
        const pool = type === "Hourly"
          ? await engine["calculateFamilyCharges"]("bucket", {
            clientId, billingPeriod, line: clientLineFor(fixture, lineKey, type, period),
            cycle: "monthly", timing: timingFor(period),
          })
          : [];
        const scenario = { ...snapshot, lines: [line], assumptions: { ...snapshot.assumptions, ...assumptions(index) } };
        scenario.horizon = { start_date: `${period.start}T00:00:00Z`, period_count: 2 };
        // Arrears bill a service period on the next invoice, the second of two.
        const simulated = await simulateContractScenario(db, tenant, scenario);
        // The screens: what the roster says is charged for this period.
        const display = roster.flatMap((member) => member.configuration ? [{
          serviceId: member.service.service_id,
          charged: isRepairInEffect(member.configuration.repair_effective_from, period.start),
          rate: member.effectiveHourlyRate,
        }] : []);
        return {
          index,
          live: sum([...live, ...pool].map((charge) => charge.total)),
          liveHourlyHours: sum(live.map((charge) => ("duration" in charge ? Number(charge.duration) : 0))),
          simulated: sum((simulated.periods[1]?.lines ?? []).map((charge) => charge.net_amount)),
          skipNotices: simulated.diagnostics.filter((entry) => entry.message_key === "contractSimulator.diagnostics.repairNotInEffect"),
          display,
        };
      }));
    };

    const selectionFor = (fixture: SimulatorFixture, lineKey: string, period: (typeof periods)[number]) =>
      buildContractCadenceDueSelectionInput({
        clientId: context.clientId, contractId: fixture.contractId, contractLineId: lineKey,
        windowStart: period.windowStart, windowEnd: period.windowEnd,
      });
    /** Generate one period for one or more lines due in the same window; skips are reported into `skips`. */
    const generateInvoice = (
      fixture: SimulatorFixture,
      lineKeys: string[],
      period: (typeof periods)[number],
      skips: Array<Record<string, unknown>> = [],
    ) => generateInvoiceForNormalizedSelectionInputs({
      user: { user_id: context.userId, user_type: "internal", tenant: context.tenantId } as never,
      tenant: context.tenantId,
      knex: context.db,
      normalizedSelectorInputs: lineKeys.map((lineKey) => selectionFor(fixture, lineKey, period)),
      options: { fixedLineSkips: skips as never },
    });
    /** Preview one period the way the screen does. */
    const preview = async (fixture: SimulatorFixture, lineKey: string, period: (typeof periods)[number]) => {
      actionDatabase = context.db;
      try {
        return await previewInvoiceForSelectionInput(selectionFor(fixture, lineKey, period));
      } finally {
        actionDatabase = undefined;
      }
    };
    /** Preview several lines due in one window as one invoice, the way the grouped preview does. */
    const previewGroup = async (fixture: SimulatorFixture, lineKeys: string[], period: (typeof periods)[number]) => {
      actionDatabase = context.db;
      try {
        return await previewGroupedInvoicesForSelectionInputs([{
          previewGroupKey: "group",
          selectorInputs: lineKeys.map((lineKey) => selectionFor(fixture, lineKey, period)),
        }]);
      } finally {
        actionDatabase = undefined;
      }
    };
    const totalOf = async (invoice: { invoice_id: string } | null) => {
      if (!invoice) return 0;
      const charges = await context.db("invoice_charges")
        .where({ tenant: context.tenantId, invoice_id: invoice.invoice_id }).whereNot({ is_discount: true })
        .select("net_amount");
      return sum(charges.map((charge) => Number(charge.net_amount)));
    };
    const generate = async (fixture: SimulatorFixture, lineKey: string, _type: "Fixed" | "Hourly", period: (typeof periods)[number]) => {
      const invoice = await generateInvoice(fixture, [lineKey], period);
      if (!invoice) return 0;
      const charges = await context.db("invoice_charges")
        .where({ tenant: context.tenantId, invoice_id: invoice.invoice_id }).whereNot({ is_discount: true })
        .select("net_amount");
      return sum(charges.map((charge) => Number(charge.net_amount)));
    };

    const persistPeriods = async (lineKey: string, family: "fixed" | "hourly") => {
      await insertSupportedRows(context.db, "recurring_service_periods", periods.map((period) => ({
        tenant: context.tenantId, record_id: uuidv4(), schedule_key: `start-date:${lineKey}`,
        period_key: `${period.start}:${period.end}`, revision: 1, obligation_id: lineKey,
        charge_family: family, cadence_owner: "contract", due_position: "arrears", lifecycle_state: "generated",
        service_period_start: period.start, service_period_end: period.end,
        invoice_window_start: period.windowStart.slice(0, 10), invoice_window_end: period.windowEnd.slice(0, 10),
        provenance_kind: "generated", source_rule_version: "start-date-v1", reason_code: "initial_materialization",
        source_run_key: "start-date", created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
      })));
    };

    it("keeps the open hourly bill at $50 before the start date and bills the corrected $130 from it", async () => {
      const { db, tenantId: tenant } = context;
      const fixture = await seedSimulatorFixture(context, false);
      await repairMemberships(db, tenant);
      const line = fixture.lines.hourly;
      const configured = fixture.services.hourly;
      const orphan = await createPricedService(context, "Current hourly service", "hourly", 8000, undefined);
      await db("contract_lines").where({ tenant, contract_line_id: line }).update({ cadence_owner: "contract" });
      await db("contract_line_services").insert({ tenant, contract_line_id: line, service_id: orphan });
      await seedHistoricalActivity(context, fixture);
      // One hour of the unconfigured service in each period. The configured
      // service has one hour in the first and two in the second.
      const template = await db("time_entries").where({ tenant, contract_line_id: line, work_date: "2025-01-20" }).first();
      await insertSupportedRows(db, "time_entries", ["2025-01-20", "2025-02-20"].map((date) => ({
        ...template, entry_id: uuidv4(), service_id: orphan, work_date: date, entry_date: date,
        start_time: `${date}T13:00:00Z`, end_time: `${date}T14:00:00Z`, billable_duration: 60,
      })));
      await persistPeriods(line, "hourly");
      // Period two has two hours of the configured service.
      const assumptions = (periodIndex: number) => ({
        [assumptionKey(line, configured)]: { flat: periodIndex === 0 ? 1 : 2 },
        [assumptionKey(line, orphan)]: { flat: 1 },
      });
      const measureAll = async () => {
        const [first, second] = await measure(fixture, line, "Hourly", assumptions);
        return { first, second };
      };

      // Before repair: the unconfigured service is skipped everywhere.
      const before = await measureAll();
      expect([before.first.live, before.first.simulated]).toEqual([5000, 5000]);
      expect(before.second.live).toBe(before.second.simulated);

      // Repair between the periods. The open period keeps $50; the next
      // period is billed on the corrected roster.
      await repairMemberships(db, tenant, { today: REPAIRED_ON });
      const after = await measureAll();
      expect([after.first.live, after.first.simulated]).toEqual([5000, 5000]);
      expect(after.second.live).toBe(after.second.simulated);
      expect(after.second.live).toBe(before.second.live + 8000);
      // The screens show the repaired service as charged from the same day.
      expect(after.first.display.find((entry) => entry.serviceId === orphan)).toMatchObject({ charged: false, rate: 8000 });
      expect(after.second.display.find((entry) => entry.serviceId === orphan)).toMatchObject({ charged: true, rate: 8000 });
      // A member that was never repaired is charged in every period.
      expect(after.first.display.find((entry) => entry.serviceId === configured)).toMatchObject({ charged: true });
      // The Lines tab reads the same start day, as a calendar day a browser in
      // any timezone shows unchanged (not a Date at midnight UTC).
      const linesRoster = await runWithTenant(tenant, () => getContractLineServicesWithConfigurations(line, "live"));
      if (!Array.isArray(linesRoster)) throw new Error(`Could not read Lines roster: ${JSON.stringify(linesRoster)}`);
      expect(linesRoster.find((entry) => entry.service.service_id === orphan)?.configuration.repair_effective_from).toBe(REPAIRED_ON);
      expect(linesRoster.find((entry) => entry.service.service_id === configured)?.configuration.repair_effective_from ?? null).toBeNull();

      // Generation agrees with both. The skipped hour stays unbilled, not hidden.
      expect(await generate(fixture, line, "Hourly", periods[0])).toBe(5000);
      const skipped = await db("time_entries").where({ tenant, service_id: orphan, work_date: "2025-01-20" }).first();
      expect(skipped).toMatchObject({ invoiced: false, billable_duration: 60 });
      expect(await generate(fixture, line, "Hourly", periods[1])).toBe(after.second.live);

      // A rerun repairs nothing and moves nothing.
      expect(await repairMemberships(db, tenant, { today: "2025-03-01" })).toMatchObject({ repaired: 0 });
      expect(await db("contract_line_service_configuration").where({ tenant, contract_line_id: line, service_id: orphan })
        .select(db.raw("to_char(repair_effective_from, 'YYYY-MM-DD') as repair_effective_from")))
        .toEqual([{ repair_effective_from: REPAIRED_ON }]);
      // The January hour the old behaviour skipped is still visible as unbilled.
      expect(await db("time_entries").where({ tenant, service_id: orphan, work_date: "2025-01-20" }).first())
        .toMatchObject({ invoiced: false });
    }, 180_000);

    /** A Fixed line whose only service settings the repair creates, with the client's Hourly line alongside. */
    const seedRepairedFixed = async () => {
      const { db, tenantId: tenant } = context;
      const fixture = await seedSimulatorFixture(context, false);
      await repairMemberships(db, tenant);
      const line = fixture.lines.fixed;
      await db("contract_lines").where({ tenant, contract_line_id: line }).update({ cadence_owner: "contract" });
      const configs = await db("contract_line_service_configuration").where({ tenant, contract_line_id: line }).pluck<string[]>("config_id");
      for (const table of ["contract_line_service_rate_tiers", "contract_line_service_fixed_config", "contract_line_service_configuration"]) {
        await db(table).where({ tenant }).whereIn("config_id", configs).delete();
      }
      await persistPeriods(line, "fixed");
      // The client's other charge in the same earlier period: the Hourly line
      // has one recorded hour at $50 in the first period.
      await db("contract_lines").where({ tenant, contract_line_id: fixture.lines.hourly }).update({ cadence_owner: "contract" });
      await seedHistoricalActivity(context, fixture);
      await persistPeriods(fixture.lines.hourly, "hourly");
      return { fixture, line };
    };

    it("skips the new $100 fixed fee for an earlier period and charges it from the start date", async () => {
      const { db, tenantId: tenant } = context;
      const { fixture, line } = await seedRepairedFixed();

      const before = await measure(fixture, line, "Fixed", () => ({}));
      expect(before.map((period) => [period.live, period.simulated])).toEqual([[0, 0], [0, 0]]);
      // Before any repair the line has no settings at all: a genuine missing-settings
      // case, refused in generation and in preview. It is not skipped.
      await expect(generate(fixture, line, "Fixed", periods[0])).rejects.toMatchObject({ code: "FIXED_LINE_NO_SERVICES" });
      expect(await preview(fixture, line, periods[0])).toMatchObject({ success: false, code: "FIXED_LINE_NO_SERVICES" });
      expect(before.flatMap((period) => period.skipNotices)).toEqual([]);

      await repairMemberships(db, tenant, { today: REPAIRED_ON });
      const after = await measure(fixture, line, "Fixed", () => ({}));
      expect(after.map((period) => [period.live, period.simulated])).toEqual([[0, 0], [10000, 10000]]);
      expect(after.map((period) => period.display[0]?.charged)).toEqual([false, true]);
      // The simulator says why the earlier period adds nothing, and only for it.
      expect(after[0].skipNotices).toEqual([expect.objectContaining({
        severity: "info", line_key: line, message_params: expect.objectContaining({ date: REPAIRED_ON }),
      })]);
      expect(after[1].skipNotices).toEqual([]);

      // The earlier period is skipped, not refused: the preview names the reason,
      // generation goes through without the fee and carries the same reason. No $100 charge exists.
      expect(await preview(fixture, line, periods[0])).toMatchObject({ success: false, code: "FIXED_LINE_REPAIR_NOT_IN_EFFECT" });
      const skips: Array<Record<string, unknown>> = [];
      expect(await totalOf(await generateInvoice(fixture, [line], periods[0], skips))).toBe(0);
      expect(skips).toEqual([expect.objectContaining({
        code: "FIXED_LINE_REPAIR_NOT_IN_EFFECT", contractLineId: line, effectiveFrom: REPAIRED_ON,
      })]);
      // The block is not this Fixed line's alone any more: its other charges are untouched.
      expect(await generate(fixture, fixture.lines.hourly, "Hourly", periods[0])).toBe(5000);
      // From the start date the fee bills, and the preview no longer skips it.
      const later = await preview(fixture, line, periods[1]);
      expect(later).toMatchObject({ success: true });
      expect((later as { fixedLineSkips?: unknown }).fixedLineSkips).toBeUndefined();
      expect(await generate(fixture, line, "Fixed", periods[1])).toBe(10000);
      expect(await repairMemberships(db, tenant, { today: "2025-03-01" })).toMatchObject({ repaired: 0 });
    }, 180_000);

    it("changes no other amount on the invoice when it skips the new fixed fee", async () => {
      const { db, tenantId: tenant } = context;
      const { fixture, line } = await seedRepairedFixed();
      await repairMemberships(db, tenant, { today: REPAIRED_ON });

      // Both lines are due in the same window and invoice together.
      const lines = [line, fixture.lines.hourly];
      const shown = await previewGroup(fixture, lines, periods[0]);
      expect(shown).toMatchObject({ success: true });
      expect((shown as { previews: Array<{ fixedLineSkips?: unknown[]; data: { items?: unknown[] } }> }).previews[0].fixedLineSkips)
        .toEqual([expect.objectContaining({ contractLineId: line, effectiveFrom: REPAIRED_ON })]);
      const skips: Array<Record<string, unknown>> = [];
      const invoice = await generateInvoice(fixture, lines, periods[0], skips);
      expect(skips).toEqual([expect.objectContaining({ contractLineId: line })]);
      // Exactly the Hourly line's $50, as if the Fixed line were not there.
      expect(await totalOf(invoice)).toBe(5000);
      expect(await generate(fixture, line, "Fixed", periods[1])).toBe(10000);
    }, 180_000);

    it("surfaces the localized skip reason in the preview of a window that holds only the skipped Fixed line", async () => {
      const { db, tenantId: tenant } = context;
      const { fixture, line } = await seedRepairedFixed();
      await repairMemberships(db, tenant, { today: REPAIRED_ON });

      const invoicesBefore = await db("invoices").where({ tenant }).count({ count: "*" }).first();
      const shown = await preview(fixture, line, periods[0]) as { success: boolean; code?: string; error?: string; params?: Record<string, string> };
      expect(shown).toMatchObject({ success: false, code: "FIXED_LINE_REPAIR_NOT_IN_EFFECT" });
      expect(shown.params).toMatchObject({ date: REPAIRED_ON, count: "1", lineIds: line });
      expect(shown.params?.lines).toBeTruthy();
      expect(shown.error).toContain(REPAIRED_ON);
      // The preview screen translates the coded failure with the English invoicing strings.
      const invoicing = JSON.parse(readFileSync(resolve(__dirname, "../../../../../server/public/locales/en/msp/invoicing.json"), "utf8"));
      const translated = translateManualInvoiceFailure((key, options) => {
        const template = key.split(".").reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], invoicing) as string | undefined;
        expect(template, key).toBeTruthy();
        return template!.replace(/\{\{(\w+)\}\}/g, (_m, name: string) => String((options as Record<string, unknown>)[name] ?? ""));
      }, shown as never);
      expect(translated).toContain(shown.params!.lines);
      expect(translated).toContain(REPAIRED_ON);
      expect(translated).not.toContain("{{");
      expect(translated).not.toBe(shown.error);
      // Nothing was written by previewing.
      expect(await db("invoices").where({ tenant }).count({ count: "*" }).first()).toEqual(invoicesBefore);
    }, 180_000);

    it("keeps the Hourly amount of the same client unchanged when a Fixed line skips in the same earlier period", async () => {
      const { db, tenantId: tenant } = context;
      const { fixture, line } = await seedRepairedFixed();
      await repairMemberships(db, tenant, { today: REPAIRED_ON });
      const hourly = fixture.lines.hourly;

      // Hourly alone: the reference for "unchanged".
      const alone = await previewGroup(fixture, [hourly], periods[0]) as unknown as { success: boolean; previews: Array<{ fixedLineSkips?: unknown[]; data: Record<string, unknown> }> };
      expect(alone).toMatchObject({ success: true });
      expect(alone.previews[0].fixedLineSkips ?? []).toEqual([]);
      // Priced rows and totals, without the random per-preview row ids.
      const chargeRows = (entry: { data: Record<string, unknown> }) => {
        const data = entry.data as { items: Array<Record<string, unknown>>; subtotal: number; tax: number; total: number };
        return JSON.stringify({
          items: data.items.map(({ description, quantity, unitPrice, total, servicePeriodStart, servicePeriodEnd }) =>
            ({ description, quantity, unitPrice, total, servicePeriodStart, servicePeriodEnd })),
          subtotal: data.subtotal, tax: data.tax, total: data.total,
        });
      };

      const mixed = await previewGroup(fixture, [line, hourly], periods[0]) as unknown as typeof alone;
      expect(mixed).toMatchObject({ success: true });
      // The preview carries the skip, and every priced row is the Hourly one, as without the Fixed line.
      expect(mixed.previews[0].fixedLineSkips).toEqual([expect.objectContaining({
        code: "FIXED_LINE_REPAIR_NOT_IN_EFFECT", contractLineId: line, effectiveFrom: REPAIRED_ON,
      })]);
      expect(chargeRows(mixed.previews[0])).toBe(chargeRows(alone.previews[0]));

      // Generation: $50 exactly, no row for the Fixed line, and the skip is reported.
      const skips: Array<Record<string, unknown>> = [];
      const invoice = await generateInvoice(fixture, [line, hourly], periods[0], skips);
      expect(skips).toEqual([expect.objectContaining({ contractLineId: line })]);
      expect(await totalOf(invoice)).toBe(5000);
      const rows = await db("invoice_charges").where({ tenant, invoice_id: invoice!.invoice_id }).whereNot({ is_discount: true })
        .select("service_id", "net_amount");
      expect(rows.map((row) => Number(row.net_amount))).toEqual(expect.arrayContaining([5000]));
      expect(rows.some((row) => row.service_id === fixture.services.fixed)).toBe(false);
      expect(sum(rows.map((row) => Number(row.net_amount)))).toBe(5000);
    }, 180_000);

    it("bills the fee for an earlier period when staff authored the settings or cleared the repair marker", async () => {
      const { db, tenantId: tenant } = context;
      const { fixture, line } = await seedRepairedFixed();
      await repairMemberships(db, tenant, { today: REPAIRED_ON });
      // Staff edit the repaired settings before the period is finalized: the save clears the marker.
      expect(await db("contract_line_service_configuration").where({ tenant, contract_line_id: line })
        .whereNotNull("repair_effective_from").update({ repair_effective_from: null })).toBe(1);

      const after = await measure(fixture, line, "Fixed", () => ({}));
      expect(after.map((period) => [period.live, period.simulated])).toEqual([[10000, 10000], [10000, 10000]]);
      expect(after.flatMap((period) => period.skipNotices)).toEqual([]);
      expect(await preview(fixture, line, periods[0])).toMatchObject({ success: true });
      expect(await generate(fixture, line, "Fixed", periods[0])).toBe(10000);
    }, 180_000);

    it("still refuses a Fixed line with no service settings that the repair cannot fix", async () => {
      const { db, tenantId: tenant } = context;
      const { fixture, line } = await seedRepairedFixed();
      // No service on the line at all: nothing for the repair to create.
      await db("contract_line_services").where({ tenant, contract_line_id: line }).delete();
      expect(await repairMemberships(db, tenant, { today: REPAIRED_ON })).toMatchObject({ repaired: expect.any(Number) });
      expect(await db("contract_line_service_configuration").where({ tenant, contract_line_id: line }).count({ count: "*" }).first())
        .toMatchObject({ count: "0" });

      for (const period of periods) {
        expect(await preview(fixture, line, period)).toMatchObject({ success: false, code: "FIXED_LINE_NO_SERVICES" });
        await expect(generate(fixture, line, "Fixed", period)).rejects.toMatchObject({ code: "FIXED_LINE_NO_SERVICES" });
      }
    }, 180_000);

    it("simulates a catch-all pool on a line without Hourly configurations as billing does, before and after repair", async () => {
      const { db, tenantId: tenant, clientId } = context;
      const fixture = await seedSimulatorFixture(context, false);
      await repairMemberships(db, tenant);
      const line = fixture.lines.hourly;
      const service = fixture.services.hourly;
      await db("contract_lines").where({ tenant, contract_line_id: line }).update({ cadence_owner: "contract" });
      for (const table of ["contract_line_service_hourly_configs", "contract_line_service_hourly_config"]) {
        await db(table).where({ tenant, config_id: fixture.configs.hourly }).delete();
      }
      await db("contract_line_service_configuration").where({ tenant, config_id: fixture.configs.hourly }).delete();
      // One included hour a period, billed at $10 an hour beyond it.
      await db("contract_line_buckets").insert({
        tenant, bucket_id: uuidv4(), contract_line_id: line, bucket_name: "Included support",
        total_minutes: 60, overage_rate: 1000, allow_rollover: false, billing_period: "monthly", covers_all_services: true,
      });
      const pool = await db("contract_line_buckets").where({ tenant, contract_line_id: line }).first();
      await seedHistoricalActivity(context, fixture);
      await persistPeriods(line, "hourly");
      const assumptions = (periodIndex: number) => ({ [assumptionKey(line, service)]: { flat: periodIndex === 0 ? 1 : 2 } });
      const ledger = async () => sum((await db("bucket_usage").where({ tenant, bucket_id: pool.bucket_id }))
        .map((row) => Number(row.minutes_used)));
      const recordedMinutes = async (from: string, to: string) => sum(
        (await db("time_entries").where({ tenant, contract_line_id: line, service_id: service })
          .where("start_time", ">=", `${from}T00:00:00Z`).where("start_time", "<", `${to}T00:00:00Z`))
          .map((entry) => Number(entry.billable_duration)),
      );
      const measureBoth = async () => {
        const [first, second] = await measure(fixture, line, "Hourly", assumptions);
        return { first, second };
      };

      // Before repair no pool covers the member, in billing or the simulation.
      const before = await measureBoth();
      expect(before.first).toMatchObject({ live: 5000, simulated: 5000, liveHourlyHours: 1 });
      expect(before.second).toMatchObject({ live: 10000, simulated: 10000, liveHourlyHours: 2 });
      expect(await ledger()).toBe(0);

      // Repair between the periods. The second period's time was recorded
      // before it, so it has no pool draw and no pool row yet. Billing settles
      // the period's pool from the recorded time before it reads the hourly
      // charge or the ledger: nothing is lost and nothing is counted twice.
      expect(await repairMemberships(db, tenant, { today: REPAIRED_ON })).toMatchObject({ repaired: 1 });
      expect(await ledger()).toBe(0);
      const after = await measureBoth();
      // First period: unchanged, and still hourly. Second: the pool's overage
      // replaces the hourly charge for the same two hours.
      expect(after.first).toMatchObject({ live: 5000, simulated: 5000, liveHourlyHours: 1 });
      expect(after.second).toMatchObject({ live: 1000, simulated: 1000, liveHourlyHours: 0 });
      // Every recorded minute is in the ledger or on the hourly charge, never neither.
      expect(after.first.liveHourlyHours * 60 + 0).toBe(await recordedMinutes("2025-01-15", "2025-02-15"));
      expect(after.second.liveHourlyHours * 60 + await ledger()).toBe(await recordedMinutes("2025-02-15", "2025-03-15"));
      expect(await ledger()).toBe(120);
      // The screens show the repaired member as covered by the pool from the second period only.
      expect(after.first.display.find((entry) => entry.serviceId === service)).toMatchObject({ charged: false, rate: 5000 });
      expect(after.second.display.find((entry) => entry.serviceId === service)).toMatchObject({ charged: true, rate: 5000 });

      // A rerun repairs nothing, records no second draw and changes neither period.
      expect(await repairMemberships(db, tenant, { today: "2025-03-01" })).toMatchObject({ repaired: 0 });
      const rerun = await measureBoth();
      expect([rerun.first.live, rerun.first.simulated, rerun.second.live, rerun.second.simulated]).toEqual([5000, 5000, 1000, 1000]);
      expect(rerun.second.liveHourlyHours * 60 + await ledger()).toBe(await recordedMinutes("2025-02-15", "2025-03-15"));
      expect(await db("bucket_usage").where({ tenant, bucket_id: pool.bucket_id }).count({ count: "*" }).first()).toMatchObject({ count: "1" });
    }, 180_000);

    it("keeps every recorded minute on the hourly charge or in the pool when another service creates the period's pool row first", async () => {
      const { db, tenantId: tenant, clientId } = context;
      const fixture = await seedSimulatorFixture(context, false);
      await repairMemberships(db, tenant);
      const line = fixture.lines.hourly;
      const service = fixture.services.hourly;
      await db("contract_lines").where({ tenant, contract_line_id: line }).update({ cadence_owner: "contract" });
      for (const table of ["contract_line_service_hourly_configs", "contract_line_service_hourly_config"]) {
        await db(table).where({ tenant, config_id: fixture.configs.hourly }).delete();
      }
      await db("contract_line_service_configuration").where({ tenant, config_id: fixture.configs.hourly }).delete();
      // A second service with its own authored Hourly configuration, covered by the catch-all pool.
      const other = await createPricedService(context, "Authored hourly service", "hourly", 8000, undefined);
      const otherConfig = uuidv4();
      await db("contract_line_services").insert({ tenant, contract_line_id: line, service_id: other });
      await db("contract_line_service_configuration").insert({
        tenant, config_id: otherConfig, contract_line_id: line, service_id: other, configuration_type: "Hourly",
        custom_rate: null, quantity: null,
      });
      await db("contract_line_service_hourly_configs").insert({
        tenant, config_id: otherConfig, hourly_rate: 8000, minimum_billable_time: 15, round_up_to_nearest: 15,
      });
      await db("contract_line_service_hourly_config").insert({
        tenant, config_id: otherConfig, minimum_billable_time: 15, round_up_to_nearest: 15,
        enable_overtime: false, enable_after_hours_rate: false,
      });
      await db("contract_line_buckets").insert({
        tenant, bucket_id: uuidv4(), contract_line_id: line, bucket_name: "Included support",
        total_minutes: 60, overage_rate: 1000, allow_rollover: false, billing_period: "monthly", covers_all_services: true,
      });
      const pool = await db("contract_line_buckets").where({ tenant, contract_line_id: line }).first();
      await seedHistoricalActivity(context, fixture);
      await persistPeriods(line, "hourly");
      // The repaired service's time: 60 minutes in the first period, 120 in the second, recorded before any repair.
      const template = await db("time_entries").where({ tenant, contract_line_id: line, service_id: service, work_date: "2025-01-20" }).first();
      // The other service's time is saved through the production draw path, as saving a time entry does.
      const saveOtherEntry = async (date: string, minutes: number) => {
        const entry = {
          ...template, entry_id: uuidv4(), service_id: other, work_date: date, entry_date: date,
          start_time: `${date}T13:00:00Z`, end_time: new Date(Date.parse(`${date}T13:00:00Z`) + minutes * 60_000).toISOString(),
          billable_duration: minutes,
        };
        await insertSupportedRows(db, "time_entries", [entry]);
        await db.transaction(async (trx) => {
          await adjustTimeSpanDraw(trx, tenant, clientId, entry as never, 1);
        });
      };
      // Its first entries create both periods' pool rows before the repair, and before the repaired service has any draw.
      await saveOtherEntry("2025-01-25", 30);
      await saveOtherEntry("2025-02-18", 30);

      let otherSecondPeriodHours = 0.5;
      const assumptions = (periodIndex: number) => ({
        [assumptionKey(line, service)]: { flat: periodIndex === 0 ? 1 : 2 },
        [assumptionKey(line, other)]: { flat: periodIndex === 0 ? 0.5 : otherSecondPeriodHours },
      });
      const ledgerFor = async (index: number) => sum((await db("bucket_usage")
        .where({ tenant, bucket_id: pool.bucket_id }).whereRaw("period_start::text like ?", [`${periods[index].start}%`]))
        .map((row) => Number(row.minutes_used)));
      const recordedFor = async (index: number, serviceIds: string[]) => sum(
        (await db("time_entries").where({ tenant, contract_line_id: line }).whereIn("service_id", serviceIds)
          .where("start_time", ">=", `${periods[index].start}T00:00:00Z`).where("start_time", "<", `${periods[index].end}T00:00:00Z`))
          .map((entry) => Number(entry.billable_duration)),
      );
      /** Measure both periods, then check every recorded minute is on exactly one side of the line. */
      const measureAndAccount = async () => {
        const [first, second] = await measure(fixture, line, "Hourly", assumptions);
        const results = [first, second];
        for (const result of results) {
          // Time of a service the period does not yet cover stays as the old behaviour left it: skipped, not charged.
          const covered = [other, ...(result.display.find((entry) => entry.serviceId === service)?.charged ? [service] : [])];
          const recorded = await recordedFor(result.index, covered);
          const pooled = await ledgerFor(result.index);
          expect(result.liveHourlyHours * 60 + pooled).toBe(recorded);
          expect(result.live).toBe(result.simulated);
        }
        return { first, second };
      };

      // Before repair: the repaired service's time is skipped in both periods; the other service is pooled.
      const before = await measureAndAccount();
      expect(before.second.display.find((entry) => entry.serviceId === service)).toBeUndefined();
      expect(await ledgerFor(1)).toBe(30);

      // Repair between the periods. The second period's pool row already exists, holding only the other service's draw.
      expect(await repairMemberships(db, tenant, { today: REPAIRED_ON })).toMatchObject({ repaired: 1 });
      const after = await measureAndAccount();
      expect(after.first.display.find((entry) => entry.serviceId === service)).toMatchObject({ charged: false });
      expect(after.second.display.find((entry) => entry.serviceId === service)).toMatchObject({ charged: true });
      expect(await ledgerFor(0)).toBe(30);
      expect(await ledgerFor(1)).toBe(150);
      expect(after.second.liveHourlyHours).toBe(0);

      // Another save by the other service. Nothing is counted twice and the ledger keeps the repaired service's time.
      otherSecondPeriodHours = 1;
      await saveOtherEntry("2025-02-25", 30);
      const saved = await measureAndAccount();
      expect(await ledgerFor(1)).toBe(180);
      expect(saved.second.liveHourlyHours).toBe(0);

      // A rerun repairs nothing, reconciles an already consistent row to itself and moves no charge.
      expect(await repairMemberships(db, tenant, { today: "2025-03-01" })).toMatchObject({ repaired: 0 });
      const rows = async () => (await db("bucket_usage").where({ tenant, bucket_id: pool.bucket_id }).orderBy("period_start"))
        .map((row) => [String(row.period_start), Number(row.minutes_used), Number(row.overage_minutes)]);
      const snapshot = await rows();
      const rerun = await measureAndAccount();
      expect(await rows()).toEqual(snapshot);
      expect(await measureAndAccount()).toEqual(rerun);
      expect([rerun.first.live, rerun.second.live]).toEqual([saved.first.live, saved.second.live]);
      expect(await db("bucket_usage").where({ tenant, bucket_id: pool.bucket_id }).count({ count: "*" }).first()).toMatchObject({ count: "2" });

      // Reconciling an already consistent row changes nothing, for the repaired and the authored service alike,
      // and an authored service's earlier period is never rebuilt.
      for (const [serviceIds, index] of [[[service], 1], [[other], 1], [[other], 0], [[service], 0]] as const) {
        const changed = await db.transaction((trx) => reconcileRepairedPoolDraws(trx, tenant, {
          clientId, contractLineId: line, repairedServiceIds: serviceIds,
          periodStart: new Date(`${periods[index].start}T00:00:00Z`), periodEndExclusive: new Date(`${periods[index].end}T00:00:00Z`),
        }));
        expect(changed).toEqual([]);
      }
      expect(await rows()).toEqual(snapshot);

      // The generated invoice agrees with billing and the preview for the second period.
      expect(await generate(fixture, line, "Hourly", periods[1])).toBe(rerun.second.live);
    }, 240_000);
  });

  it.each([false, true])("prices historical Usage before and after repair (Bucket-only member: %s)", async (withBucket) => {
    const { db, tenantId: tenant, clientId } = context;
    const fixture = await seedSimulatorFixture(context, false);
    await repairMemberships(db, tenant);
    const lineId = fixture.lines.usage;
    const orphan = fixture.services.usage;
    await db("contract_lines").where({ tenant, contract_line_id: lineId }).update({ cadence_owner: "contract" });
    const configId = fixture.configs.usage;
    for (const table of ["contract_line_service_rate_tiers", "contract_line_service_usage_config", "contract_line_service_configuration"]) {
      await db(table).where({ tenant, config_id: configId }).delete();
    }
    await db("contract_line_services").where({ tenant, contract_line_id: lineId, service_id: orphan })
      .update({ custom_rate: 9999 });
    const draftBook = uuidv4();
    await db("catalog_price_books").insert({
      tenant, price_book_id: draftBook, name: "Unpublished rate", status: "draft", effective_date: "2025-02-10",
    });
    await db("service_prices").insert([
      { effective_date: "2025-02-01", rate: 300 },
      { effective_date: "2025-02-10", rate: 999, price_book_id: draftBook },
      { effective_date: "2025-03-01", rate: 0, is_retired: true },
      { effective_date: "2099-01-01", rate: 999 },
    ].map((price) => ({ tenant, service_id: orphan, currency_code: "USD", ...price })));

    const bucketMember = withBucket
      ? await createPricedService(context, "Covered usage", "usage", 400, undefined, "GB")
      : null;
    if (bucketMember) {
      await db("contract_line_services").insert({ tenant, contract_line_id: lineId, service_id: bucketMember });
      await addBucketOverlay(context, lineId, bucketMember, 2, 100);
    }
    const windows = [["2025-01-15", "2025-02-15"], ["2025-02-15", "2025-03-15"], ["2025-03-15", "2025-04-15"]];
    for (const [start] of windows) {
      await insertSupportedRows(db, "usage_tracking", [{
        tenant, usage_id: uuidv4(), client_id: clientId, contract_line_id: lineId, service_id: orphan,
        usage_date: start, quantity: 3, invoiced: false,
      }]);
    }
    if (bucketMember) {
      const activity = { contract_line_id: lineId, service_id: bucketMember, usage_date: "2025-01-20", quantity: 5 };
      await insertSupportedRows(db, "usage_tracking", [{
        ...activity, tenant, usage_id: uuidv4(), client_id: clientId, invoiced: false,
      }]);
      await db.transaction(async (trx) => {
        expect(await adjustQuantityDraw(trx, tenant, clientId, activity, 1)).toBe(5);
      });
    }

    const compare = async (override?: number) => {
      const scenario = await snapshotContractToScenario(db, tenant, {
        contractId: fixture.contractId, clientContractId: fixture.clientContractId,
      });
      const line = scenario.lines.find((row) => row.key === lineId)!;
      scenario.lines = [line];
      scenario.horizon = { start_date: "2025-01-15T00:00:00Z", period_count: 4 };
      scenario.assumptions[assumptionKey(lineId, orphan)] = { flat: 3 };
      if (bucketMember) {
        scenario.assumptions[assumptionKey(lineId, bucketMember)] = { flat: 0, overrides: { 1: 5 } };
      }
      const simulated = await simulateContractScenario(db, tenant, scenario);
      const usage = simulated.periods.flatMap((period) => period.lines).filter((charge) => charge.charge_type === "usage");
      const expected = override === undefined ? [200, 300, null] : [override, override, override];
      expect(usage.map((charge) => [charge.unit_price, charge.quantity, charge.net_amount])).toEqual(
        expected.flatMap((rate) => rate == null ? [] : [[rate, 3, rate * 3]]),
      );
      if (override === undefined) {
        expect(simulated.diagnostics).toContainEqual(expect.objectContaining({ message: expect.stringContaining("has no USD usage rate") }));
      } else {
        expect(simulated.diagnostics).toEqual([]);
      }

      const usageMember = line.services.find((service) => service.service_id === orphan)!;
      expect(usageCustomRate(usageMember)).toBe(override === undefined ? null : 274.25);
      if (override === undefined) {
        setUsageCustomRate(usageMember, 700);
        expect(usageCustomRate(usageMember)).toBe(700);
        const edited = await simulateContractScenario(db, tenant, scenario);
        expect(edited.periods.flatMap((period) => period.lines)
          .filter((charge) => charge.charge_type === "usage")
          .map((charge) => [charge.unit_price, charge.quantity, charge.net_amount]))
          .toEqual([[700, 3, 2100], [700, 3, 2100], [700, 3, 2100]]);
        expect(edited.diagnostics).toEqual([]);

        setUsageCustomRate(usageMember, null);
        expect(usageCustomRate(usageMember)).toBeNull();
        const cleared = await simulateContractScenario(db, tenant, scenario);
        expect(cleared.periods.flatMap((period) => period.lines)
          .filter((charge) => charge.charge_type === "usage")
          .map((charge) => [charge.unit_price, charge.quantity, charge.net_amount]))
          .toEqual([[200, 3, 600], [300, 3, 900]]);
        expect(cleared.diagnostics).toContainEqual(expect.objectContaining({
          message: expect.stringContaining("has no USD usage rate"),
        }));
      }

      const engine = BillingEngine.forTransaction(db as Knex.Transaction, tenant);
      for (const [index, [start, end]] of windows.entries()) {
        const timing = {
          duePosition: "arrears" as const, servicePeriodStart: start, servicePeriodEnd: end,
          servicePeriodStartExclusive: start, servicePeriodEndExclusive: end, coverageRatio: 1,
          servicePeriodRecordId: null,
        };
        const input = {
          clientId, billingPeriod: { tenant, startDate: start, endDate: end },
          line: {
            client_contract_line_id: lineId, contract_line_id: lineId, client_contract_id: fixture.clientContractId,
            client_id: clientId, contract_line_name: line.contract_line_name, contract_line_type: "Usage",
            currency_code: "USD", billing_timing: "arrears" as const, is_active: true, start_date: "2025-01-15", end_date: null,
          },
          cycle: "monthly", timing,
        };
        const live = await engine["calculateFamilyCharges"]<IUsageBasedCharge>("usage", input);
        const rate = expected[index];
        expect(live.map((charge) => [charge.serviceId, charge.rate, charge.quantity, charge.total])).toEqual(
          rate == null ? [] : [[orphan, rate, 3, rate * 3]],
        );
        if (rate == null) {
          const { usageStatuses } = await engine["resolveLineCharges"]({
            ...input, timings: { line: timing }, families: new Set(["usage"]),
          });
          expect(usageStatuses).toContainEqual(expect.objectContaining({
            service_id: orphan, status: "calculation_error", quantity: 3,
          }));
        }
        if (bucketMember && index === 0) {
          const unpooled = await engine["calculateFamilyCharges"]<IUsageBasedCharge>("usage", { ...input, pools: "ignore" });
          expect(unpooled).toContainEqual(expect.objectContaining({
            serviceId: bucketMember, quantity: 5, rate: 400, total: 2000,
          }));
          const bucket = await engine["calculateFamilyCharges"]<IBucketCharge>("bucket", input);
          expect(bucket).toEqual([expect.objectContaining({
            serviceId: bucketMember, unitsUsed: 5, includedUnits: 2, overageUnits: 3, overageRate: 100, total: 300,
          })]);
          expect(simulated.periods.flatMap((period) => period.lines).filter((charge) => charge.charge_type === "bucket"))
            .toEqual([expect.objectContaining({ service_id: bucketMember, quantity: 3, unit_price: 100, net_amount: 300,
              explanation: expect.objectContaining({ inputs: expect.arrayContaining([
                { label: "Consumed", value: expect.stringMatching(/^5 /) },
                { label: "Included", value: expect.stringMatching(/^2 /) },
              ]) }),
            })]);
        }
      }
    };

    await compare();
    expect(await repairMemberships(db, tenant)).toMatchObject({ repaired: 1 });
    await compare();
    expect(await repairMemberships(db, tenant)).toMatchObject({ repaired: 0 });
    if (!withBucket) {
      await db("contract_line_service_configuration").where({
        tenant, contract_line_id: lineId, service_id: orphan, configuration_type: "Usage",
      }).update({ custom_rate: 274.25 });
      await compare(275);
      // An unrelated orphan makes the next repair do real work while the
      // configured Usage override stays in place.
      await db("contract_line_services").insert({
        tenant, contract_line_id: fixture.lines.fixed, service_id: orphan,
      });
      expect(await repairMemberships(db, tenant)).toMatchObject({ repaired: 1 });
      await compare(275);
      expect(await repairMemberships(db, tenant)).toMatchObject({ repaired: 0 });
    }
  });

  it.each([["JPY", 125], ["USD", 1250]] as const)(
    "uses the persisted %s Lines rates in billing and simulation",
    async (currency, minorRate) => {
      const { db, tenantId: tenant, clientId } = context;
      const start = "2025-01-15";
      const end = "2025-02-15";
      await ensureClientBillingSettingsRow(db, { tenant, clientId });
      await db("clients").where({ tenant, client_id: clientId }).update({
        billing_cycle: "monthly", is_tax_exempt: true,
      });
      await db("client_billing_settings").where({ tenant, client_id: clientId })
        .update({ billing_cycle_anchor_day_of_month: 15 });

      const fixture = await seedSimulatorFixture(context, false, false);
      const { contractId, clientContractId } = fixture;
      await db("contracts").where({ tenant, contract_id: contractId }).update({ currency_code: currency });
      const fixedLineId = fixture.lines.fixed;
      const usageLineId = fixture.lines.usage;
      await db("contract_line_service_usage_config").where({ tenant, config_id: fixture.configs.usage })
        .update({ enable_tiered_pricing: false });
      const fixed = await db("contract_line_service_configuration")
        .where({ tenant, contract_line_id: fixedLineId, service_id: fixture.services.fixed }).first();
      await db("contract_line_service_fixed_config").where({ tenant, config_id: fixed.config_id })
        .update({ base_rate: 10, pricing_basis: "unit", base_rate_basis: "per_unit" });
      await db("contract_line_service_configuration").where({ tenant, config_id: fixed.config_id })
        .update({ custom_rate: null, quantity: 2 });
      await db("contract_lines").whereIn("contract_line_id", [fixedLineId, usageLineId]).where({ tenant })
        .update({ cadence_owner: "contract", custom_rate: null });
      await insertSupportedRows(db, "usage_tracking", [{
        tenant, usage_id: uuidv4(), client_id: clientId, contract_line_id: usageLineId,
        service_id: fixture.services.usage, usage_date: "2025-01-20", quantity: 3, invoiced: false,
      }]);

      await persistScenarioServicePeriods(context, await snapshotContractToScenario(db, tenant, fixture));
      actionDatabase = db;
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date(`${start}T12:00:00Z`));
      try {
        for (const [lineId, serviceId] of [
          [fixedLineId, fixture.services.fixed], [usageLineId, fixture.services.usage],
        ]) {
          const read = async () => {
            const roster = await runWithTenant(tenant, () => getContractLineServicesWithConfigurations(lineId, "live"));
            if (!Array.isArray(roster)) throw new Error(`Could not read Lines roster: ${JSON.stringify(roster)}`);
            return roster.find((service) => service.service.service_id === serviceId)!;
          };
          const initial = await read();
          for (const rate of [minorRate, minorRate]) {
            const version = await runWithTenant(tenant, () => getContractLineEditVersion(lineId));
            expect(typeof version).toBe("string");
            const result = await runWithTenant(tenant, () => saveContractLineEdit(lineId, {
              line: {}, expected_version: version as string, effective_boundary: start,
              members: [{ config_id: initial.configuration.config_id, service_id: serviceId, base_rate: rate }],
              added_service_ids: [], removed_service_ids: [], removed_config_ids: [], bucket_overlays: [],
            }));
            expect(result, `${currency} rate on ${lineId === fixedLineId ? "Fixed" : "Usage"}`).toMatchObject({ status: "saved" });
            const reopened = await read();
            const typed = reopened.typeConfig as { base_rate: number | string };
            expect(Number(typed.base_rate)).toBe(minorRate);
          }
        }
      } finally {
        vi.useRealTimers();
        actionDatabase = undefined;
      }

      const scenario = await snapshotContractToScenario(db, tenant, { contractId, clientContractId });
      scenario.lines = scenario.lines.filter(({ key }) => key === fixedLineId || key === usageLineId);
      scenario.horizon = { start_date: `${start}T00:00:00Z`, period_count: 2 };
      scenario.assumptions[assumptionKey(usageLineId, fixture.services.usage)] = { flat: 0, overrides: { 1: 3 } };
      const simulated = await simulateContractScenario(db, tenant, scenario);
      const engine = BillingEngine.forTransaction(db as Knex.Transaction, tenant);
      const timing = {
        duePosition: "arrears" as const, servicePeriodStart: start, servicePeriodEnd: end,
        servicePeriodStartExclusive: start, servicePeriodEndExclusive: end, coverageRatio: 1,
        servicePeriodRecordId: null,
      };
      for (const [lineId, quantity] of [[fixedLineId, 2], [usageLineId, 3]] as const) {
        const type = lineId === fixedLineId ? "Fixed" : "Usage";
        const live = await engine["calculateFamilyCharges"](type === "Fixed" ? "fixed" : "usage", {
          clientId, billingPeriod: { tenant, startDate: start, endDate: end },
          line: {
            client_contract_line_id: lineId, contract_line_id: lineId, client_contract_id: clientContractId,
            client_id: clientId, contract_line_name: type, contract_line_type: type,
            currency_code: currency, billing_timing: "arrears", is_active: true, start_date: start, end_date: null,
          },
          cycle: "monthly", timing,
        });
        expect(live.map(({ total }) => total)).toEqual([quantity * minorRate]);
        const charges = simulated.periods[1].lines.filter((charge) =>
          charge.service_id === (type === "Fixed" ? fixture.services.fixed : fixture.services.usage),
        );
        expect(charges.map(({ unit_price, net_amount }) => [unit_price, net_amount]))
          .toEqual([[minorRate, quantity * minorRate]]);
        if (process.env.CONTRACT_LINE_POOL_FIXTURE_EVIDENCE) {
          appendFileSync(process.env.CONTRACT_LINE_POOL_FIXTURE_EVIDENCE, JSON.stringify({
            type, currency, persistedRate: minorRate, live: live[0].total, simulated: charges[0].net_amount,
          }) + "\n");
        }
      }
    },
  );

  it("keeps legacy Bucket coverage and charges stable after persisting its roster", async () => {
    const { db, tenantId: tenant, clientId } = context;
    const fixture = await seedSimulatorFixture(context, true, false);
    const lineId = fixture.lines.hourly;
    const covered = fixture.services.hourly;
    const lineIdentity = { tenant, contract_line_id: lineId };
    const authored = await createPricedService(context, "Authored catch-all member", "hourly", 8000, undefined);
    const unpooled = await createPricedService(context, "Unpooled legacy member", "hourly", 8000, undefined);
    const pools = () => db("contract_line_buckets").where(lineIdentity);
    const poolId = (await pools().first()).bucket_id;

    await db("contract_lines").where(lineIdentity)
      .update({ contract_line_type: "Bucket", cadence_owner: "contract" });
    for (const table of ["contract_line_service_hourly_configs", "contract_line_service_hourly_config"]) {
      await db(table).where({ tenant, config_id: fixture.configs.hourly }).delete();
    }
    await db("contract_line_service_configuration").where(lineIdentity).delete();
    await db("contract_line_services").insert([
      { ...lineIdentity, service_id: unpooled, quantity: 3 },
      { ...lineIdentity, service_id: authored, quantity: 2 },
    ]);
    const authoredConfig = { ...lineIdentity, config_id: uuidv4(), service_id: authored, configuration_type: "Bucket", quantity: 2 };
    await db("contract_line_service_configuration").insert(authoredConfig);
    await pools().update({ covers_all_services: true });
    await seedHistoricalActivity(context, fixture);
    await db("time_entries").where({ ...lineIdentity, work_date: "2025-01-20" })
      .update({ billable_duration: 120, end_time: "2025-01-20T11:00:00Z" });
    await insertSupportedRows(db, "bucket_usage", [{
      ...lineIdentity, usage_id: uuidv4(), bucket_id: poolId, client_id: clientId,
      period_start: "2025-01-15", period_end: "2025-02-14",
      minutes_used: 120, overage_minutes: 60, rolled_over_minutes: 0, hours_used: 2, overage_hours: 1,
    }]);
    await db("clients").where({ tenant, client_id: clientId }).update({ is_tax_exempt: true });
    await persistScenarioServicePeriods(context, await snapshotContractToScenario(db, tenant, fixture));
    const original = await fingerprintTenantTables(db, tenant, [
      "contract_line_services", "contract_line_buckets", "contract_line_bucket_services", "bucket_usage",
    ]);
    const compare = async (stage: string) => {
      expect((await resolveBucketForLine(db, tenant, lineId, covered))?.bucket.bucket_id).toBe(poolId);
      expect((await resolveBucketForLine(db, tenant, lineId, authored))?.bucket.bucket_id).toBe(poolId);
      expect(await resolveBucketForLine(db, tenant, lineId, unpooled)).toBeNull();
      expect(await db("contract_line_service_configuration").where({ tenant, config_id: authoredConfig.config_id }).first())
        .toMatchObject({ ...authoredConfig, bucket_membership_only: false });
      const scenario = await snapshotContractToScenario(db, tenant, fixture);
      const line = scenario.lines.find(({ key }) => key === lineId)!;
      expect(line.contract_line_type).toBe("Bucket");
      expect(line.services.map((service) => service.service_id).sort()).toEqual([covered, unpooled, authored].sort());
      expect(line.pools?.map((pool) => pool.pool_id)).toEqual([poolId]);
      scenario.lines = [line];
      scenario.horizon = { start_date: "2025-01-15T00:00:00Z", period_count: 2 };
      scenario.assumptions[assumptionKey(lineId, covered)] = { flat: 0, overrides: { 1: 2 } };
      scenario.assumptions[assumptionKey(lineId, unpooled)] = { flat: 0, overrides: { 1: 20 } };

      const input = {
        clientId, billingPeriod: { tenant, startDate: "2025-01-15", endDate: "2025-02-15" },
        line: {
          client_contract_line_id: lineId, contract_line_id: lineId, client_contract_id: fixture.clientContractId,
          client_id: clientId, contract_line_name: line.contract_line_name, contract_line_type: "Bucket",
          currency_code: "USD", billing_timing: "arrears" as const, is_active: true, start_date: "2025-01-15", end_date: null,
        },
        cycle: "monthly",
        timing: {
          duePosition: "arrears" as const, servicePeriodStart: "2025-01-15", servicePeriodEnd: "2025-02-15",
          servicePeriodStartExclusive: "2025-01-15", servicePeriodEndExclusive: "2025-02-15", coverageRatio: 1,
          servicePeriodRecordId: null,
        },
      };
      const engine = BillingEngine.forTransaction(db as Knex.Transaction, tenant);
      const bucket = await engine["calculateFamilyCharges"]<IBucketCharge>("bucket", input);
      const hourly = await engine["calculateFamilyCharges"]("hourly", input);
      const usage = await engine["calculateFamilyCharges"]("usage", input);
      const simulated = await simulateContractScenario(db, tenant, scenario);
      const summary = {
        stage, coverage: { explicit: true, catchAllAuthored: true, catchAllUnconfigured: false },
        live: bucket.map(({ hoursUsed, overageHours, total }) => [hoursUsed, overageHours, total]),
        simulated: simulated.periods.flatMap((period) => period.lines).map(({ charge_type, quantity, net_amount }) => [charge_type, quantity, net_amount]),
      };
      if (process.env.CONTRACT_LINE_POOL_FIXTURE_EVIDENCE) {
        appendFileSync(process.env.CONTRACT_LINE_POOL_FIXTURE_EVIDENCE, JSON.stringify(summary) + "\n");
      }
      expect(hourly).toEqual([]);
      expect(usage).toEqual([]);
      expect(summary.live).toEqual([[2, 1, 1000]]);
      expect(summary.simulated).toEqual([["bucket", 1, 1000]]);
      const trx = await db.transaction();
      try {
        const invoice = await generateInvoiceForNormalizedSelectionInputs({
          user: { user_id: context.userId, user_type: "internal", tenant } as never,
          tenant,
          knex: trx,
          normalizedSelectorInputs: [buildContractCadenceDueSelectionInput({
            clientId, contractId: fixture.contractId, contractLineId: lineId,
            windowStart: "2025-02-15T00:00:00Z", windowEnd: "2025-03-15T00:00:00Z",
          })],
        });
        expect(invoice).not.toBeNull();
        const persisted = await trx("invoices").where({ tenant, invoice_id: invoice!.invoice_id }).first();
        const totals = [Number(persisted.subtotal), Number(persisted.tax), Number(persisted.total_amount)];
        expect(totals).toEqual([1000, 0, 1000]);
        expect(simulated.periods.reduce((sum, period) => sum + period.total, 0)).toBe(totals[2]);
        if (process.env.CONTRACT_LINE_POOL_FIXTURE_EVIDENCE) {
          appendFileSync(process.env.CONTRACT_LINE_POOL_FIXTURE_EVIDENCE, JSON.stringify({ stage, invoice: totals }) + "\n");
        }
      } finally {
        await trx.rollback();
      }
      expect(await fingerprintTenantTables(db, tenant, [
        "contract_line_services", "contract_line_buckets", "contract_line_bucket_services", "bucket_usage",
      ])).toEqual(original);
    };
    await compare("Bucket before repair");
    const repair = await repairLegacyBucket(db, tenant);
    expect(repair).toMatchObject({ repaired: 2, unresolved: 0 });
    await compare("Bucket after repair");
    const rerun = await repairLegacyBucket(db, tenant);
    expect(rerun).toMatchObject({ repaired: 0, unresolved: 0 });
    await compare("Bucket after rerun");
  });

  it("charges pool-only Usage once before and after membership repair", async () => {
    const { db, tenantId: tenant, clientId } = context;
    const record = (stage: string, values: unknown) => {
      const path = process.env.CONTRACT_LINE_POOL_FIXTURE_EVIDENCE;
      if (path) appendFileSync(path, `${JSON.stringify({ stage, values })}\n`);
    };
    if (process.env.TEST_DB_BACKEND === "citus") {
      const { rows } = await db.raw(`
        SELECT logicalrelid::text AS name
        FROM pg_dist_partition
        WHERE logicalrelid IN ('contract_line_buckets'::regclass, 'contract_line_bucket_services'::regclass,
          'contract_line_services'::regclass, 'contract_line_service_configuration'::regclass, 'contract_line_service_usage_config'::regclass)
        AND partmethod = 'h'
      `);
      record("distributed fixture tables", rows);
      expect(rows.map(({ name }: { name: string }) => name).sort()).toEqual([
        "contract_line_bucket_services", "contract_line_buckets",
        "contract_line_service_configuration", "contract_line_service_usage_config", "contract_line_services",
      ]);
    }
    // Repair any dev seed memberships before creating this fixture's orphan.
    await repairMemberships(db, tenant);
    const start = "2025-01-15";
    const end = "2025-02-15";
    await ensureClientBillingSettingsRow(db, { tenant, clientId });
    await db("clients").where({ tenant, client_id: clientId })
      .update({ billing_cycle: "monthly", is_tax_exempt: true });
    await db("client_billing_settings").where({ tenant, client_id: clientId })
      .update({ billing_cycle_anchor_day_of_month: 15 });

    const ordinary = await createPricedService(context, "Ordinary usage", "usage", 200, undefined, "GB");
    const covered = await createPricedService(context, "Pool-only usage", "usage", 400, undefined, "GB");
    const { contractId, clientContractId, contractLineId: lineId } = await createFixedPlanAssignment(context, ordinary, {
      planName: "Usage pool regression", startDate: start, cadenceOwner: "contract",
    });
    await db("contract_lines").where({ tenant, contract_line_id: lineId }).update({ contract_line_type: "Usage" });
    const ordinaryConfig = await convertLineConfiguration(context, lineId, ordinary, "Usage");
    await db("contract_line_service_usage_config").insert({
      tenant, config_id: ordinaryConfig, unit_of_measure: "GB", base_rate: 200,
    });
    const identity = { tenant, contract_line_id: lineId, service_id: covered };
    await db("contract_line_services").insert(identity);

    const poolId = uuidv4();
    await db("contract_line_buckets").insert({
      tenant, bucket_id: poolId, contract_line_id: lineId, bucket_name: "Usage allowance",
      total_minutes: 2, overage_rate: 100, allow_rollover: false, billing_period: "monthly", covers_all_services: false,
    });
    await db("contract_line_bucket_services").insert({ ...identity, bucket_id: poolId, burn_multiplier: 1 });
    const activity = { contract_line_id: lineId, service_id: covered, usage_date: "2025-01-20", quantity: 5 };
    await insertSupportedRows(db, "usage_tracking", [
      { ...activity, tenant, usage_id: uuidv4(), client_id: clientId, invoiced: false },
      { ...activity, tenant, usage_id: uuidv4(), client_id: clientId, invoiced: false, service_id: ordinary, quantity: 4 },
    ]);
    await db.transaction(async (trx) => {
      expect(await adjustQuantityDraw(trx, tenant, clientId, activity, 1)).toBe(5);
    });

    await persistScenarioServicePeriods(context, await snapshotContractToScenario(db, tenant, {
      contractId, clientContractId,
    }));

    const compare = async (stage: string, { pool = true, explicitRate = null as number | null, targetLineId = lineId } = {}) => {
      const scenario = await snapshotContractToScenario(db, tenant, {
        contractId, clientContractId,
      });
      const line = scenario.lines.find((row) => row.key === targetLineId)!;
      scenario.lines = [pool ? line : { ...line, pools: [] }];
      expect(line.services.map((service) => service.service_id).sort()).toEqual([ordinary, covered].sort());
      scenario.horizon = { start_date: `${start}T00:00:00Z`, period_count: 2 };
      scenario.assumptions[assumptionKey(targetLineId, ordinary)] = { flat: 0, overrides: { 1: 4 } };
      scenario.assumptions[assumptionKey(targetLineId, covered)] = { flat: 0, overrides: { 1: 5 } };

      const timing = {
        duePosition: "arrears" as const, servicePeriodStart: start, servicePeriodEnd: end,
        servicePeriodStartExclusive: start, servicePeriodEndExclusive: end, coverageRatio: 1,
        servicePeriodRecordId: null,
      };
      const input = {
        clientId, billingPeriod: { tenant, startDate: start, endDate: end },
        line: {
          client_contract_line_id: targetLineId, contract_line_id: targetLineId, client_contract_id: clientContractId,
          client_id: clientId, contract_line_name: line.contract_line_name, contract_line_type: "Usage",
          currency_code: "USD", billing_timing: "arrears" as const, is_active: true, start_date: start, end_date: null,
        },
        cycle: "monthly", timing, pools: pool ? "apply" as const : "ignore" as const,
      };
      const engine = BillingEngine.forTransaction(db as Knex.Transaction, tenant);
      const usage = await engine["calculateFamilyCharges"]<IUsageBasedCharge>("usage", input);
      const bucket = await engine["calculateFamilyCharges"]<IBucketCharge>("bucket", input);
      const simulated = await simulateContractScenario(db, tenant, scenario);
      const liveCharges = [...usage, ...bucket];
      const simulatedCharges = simulated.periods.flatMap((period) => period.lines);
      const actual = {
        liveUsage: usage.map((charge) => [charge.serviceId, charge.quantity, charge.rate, charge.total]).sort(),
        livePool: bucket.map((charge) => [charge.serviceId, charge.unitsUsed, charge.includedUnits, charge.overageUnits, charge.overageRate, charge.total]),
        simulation: simulatedCharges.map((charge) => [charge.charge_type, charge.service_id, charge.quantity, charge.unit_price, charge.net_amount]).sort(),
        liveSubtotal: liveCharges.reduce((sum, charge) => sum + charge.total, 0),
        simulatedSubtotal: simulated.periods.reduce((sum, period) => sum + period.subtotal, 0),
      };
      record(stage, actual);
      const expectedUsage = [[ordinary, 4, 200, 800]];
      if (explicitRate !== null) expectedUsage.push([covered, 5, explicitRate, 5 * explicitRate]);
      const subtotal = 800 + (pool ? 300 : 0) + (explicitRate === null ? 0 : 5 * explicitRate);
      expect(actual, stage).toEqual({
        liveUsage: expectedUsage.sort(),
        livePool: pool ? [[covered, 5, 2, 3, 100, 300]] : [],
        simulation: [
          ...(pool ? [["bucket", covered, 3, 100, 300]] : []),
          ...expectedUsage.map((charge) => ["usage", ...charge]),
        ].sort(),
        liveSubtotal: subtotal,
        simulatedSubtotal: subtotal,
      });
      expect(simulated.periods.reduce((sum, period) => sum + period.total, 0), stage)
        .toBe(liveCharges.reduce((sum, charge) => sum + charge.total + charge.tax_amount, 0));
      if (pool) {
        expect(simulatedCharges.find((charge) => charge.charge_type === "bucket")?.explanation.inputs)
          .toEqual(expect.arrayContaining([
            { label: "Consumed", value: expect.stringMatching(/^5 /) },
            { label: "Included", value: expect.stringMatching(/^2 /) },
          ]));

        // Generate the actual invoice under a savepoint so each repair stage
        // starts with the same unbilled entries and allowance.
        const trx = await (db as Knex.Transaction).transaction();
        try {
          const invoice = await generateInvoiceForNormalizedSelectionInputs({
            user: { user_id: context.userId, user_type: "internal", tenant } as never,
            tenant,
            knex: trx,
            normalizedSelectorInputs: [buildContractCadenceDueSelectionInput({
              clientId, contractId, contractLineId: targetLineId,
              windowStart: "2025-02-15T00:00:00Z", windowEnd: "2025-03-15T00:00:00Z",
            })],
          });
          expect(invoice, stage).not.toBeNull();
          const persisted = await trx("invoices").where({ tenant, invoice_id: invoice!.invoice_id }).first();
          record(`${stage} persisted invoice`, { subtotal: persisted.subtotal, tax: persisted.tax, total: persisted.total_amount });
          expect([Number(persisted.subtotal), Number(persisted.tax), Number(persisted.total_amount)], stage)
            .toEqual([subtotal, 0, subtotal]);
          expect(simulated.periods.reduce((sum, period) => sum + period.total, 0), stage)
            .toBe(Number(persisted.total_amount));
        } finally {
          await trx.rollback();
        }
      }
    };

    const readCoverage = async (stage: string, repaired: boolean) => {
      const configs = await db("contract_line_service_configuration").where(identity);
      const typed = configs.length === 0 ? [] : await db("contract_line_service_usage_config")
        .where({ tenant, config_id: configs[0].config_id });
      record(`${stage} configuration rows`, { configs, typed });
      expect(configs).toEqual(repaired ? [
        expect.objectContaining({ configuration_type: "Usage", usage_pool_only: true, custom_rate: null }),
      ] : []);
      expect(typed).toEqual(repaired ? [
        expect.objectContaining({ measurement_mode: "additive", base_rate: null }),
      ] : []);
      expect(await db("contract_line_services").where(identity)).toHaveLength(1);
      const usage = await db("bucket_usage").where({ tenant, client_id: clientId, bucket_id: poolId }).first();
      expect([Number(usage?.minutes_used), Number(usage?.overage_minutes)]).toEqual([5, 3]);
      return { configs, typed };
    };

    await readCoverage("before repair", false);
    await compare("before repair");
    await compare("before repair with pools disabled", { pool: false });
    const repair = await repairMemberships(db, tenant);
    record("repair counts", repair);
    expect(repair).toMatchObject({ repaired: 1, repairedPoolUsage: 1 });
    const repaired = await readCoverage("after repair", true);
    await compare("after repair");
    const rerun = await repairMemberships(db, tenant);
    record("rerun counts", rerun);
    expect(rerun).toMatchObject({ repaired: 0, repairedPoolUsage: 0 });
    expect(await readCoverage("after rerun", true)).toEqual(repaired);
    await compare("after rerun");
    await compare("after repair with pools disabled", { pool: false });

    // With no authored Usage on the line, pool-disabled membership fallback
    // still resolves the covered service's dated catalog price.
    await db("contract_line_service_configuration").where({ tenant, config_id: ordinaryConfig })
      .update({ usage_pool_only: true });
    await compare("pool disabled on a line with only fallback Usage", { pool: false, explicitRate: 400 });
    await db("contract_line_service_configuration").where({ tenant, config_id: ordinaryConfig })
      .update({ usage_pool_only: false });

    const templateId = uuidv4();
    await db("contract_templates").insert({ tenant, template_id: templateId, template_name: "Usage pool template", currency_code: "USD" });
    await ensureTemplateLineSnapshot(db, tenant, templateId, lineId);
    const templateLineId = lineId;
    expect(await db("contract_template_line_service_configuration")
      .where({ tenant, template_line_id: templateLineId, service_id: covered }).first())
      .toMatchObject({ usage_pool_only: true });
    const successors = [
      ["renewal clone", await cloneContractLineToContract(db, tenant, lineId, contractId, { unitPricingEffectiveDate: start })],
      ["template round trip", await cloneTemplateLineToContract(db, tenant, contractId, templateLineId, { currencyCode: "USD" })],
    ] as const;
    for (const [stage, clone] of successors) {
      const targetLineId = clone.contract_line_id;
      const cfg = await db("contract_line_service_configuration")
        .where({ tenant, contract_line_id: targetLineId, service_id: covered }).first();
      expect(cfg).toMatchObject({ usage_pool_only: true, custom_rate: null });
      expect(await db("contract_line_service_usage_config").where({ tenant, config_id: cfg.config_id }).first())
        .toMatchObject({ base_rate: null });
      const coveredActivity = { ...activity, contract_line_id: targetLineId };
      await insertSupportedRows(db, "usage_tracking", [
        { ...coveredActivity, tenant, usage_id: uuidv4(), client_id: clientId, invoiced: false },
        { ...coveredActivity, tenant, usage_id: uuidv4(), client_id: clientId, invoiced: false, service_id: ordinary, quantity: 4 },
      ]);
      await db.transaction(async (trx) => {
        expect(await adjustQuantityDraw(trx, tenant, clientId, coveredActivity, 1)).toBe(5);
      });
      const scenario = await snapshotContractToScenario(db, tenant, { contractId, clientContractId });
      await persistScenarioServicePeriods(context, {
        ...scenario,
        lines: scenario.lines.filter((line) => line.key === targetLineId),
      });
      await compare(stage, { targetLineId });
    }

    // A deliberate Usage configuration on the same member retains additive
    // pricing, whether or not the pool is part of the calculation.
    const configurationService = new ContractLineServiceConfigurationService(db, tenant);
    const authored = { ...identity, configuration_type: "Usage" as const, custom_rate: 450 };
    // A failed typed write must roll back the attempted promotion.
    await expect(runWithTenant(tenant, () => configurationService.createConfiguration(
      authored, { unit_of_measure: "GB", base_rate: 450 }, [{ tenant, min_quantity: 1, rate: null! }],
    ))).rejects.toMatchObject({ code: "23502" });
    expect(await readCoverage("after failed additive write", true)).toEqual(repaired);
    const configId = await runWithTenant(tenant, () => configurationService.createConfiguration(
      authored, { unit_of_measure: "GB", base_rate: 450 },
    ));
    expect(configId).toBe(repaired.configs[0].config_id);
    expect(await db("contract_line_services").where(identity)).toHaveLength(1);
    expect(await db("contract_line_bucket_services").where(identity)).toHaveLength(1);
    expect(await repairMemberships(db, tenant)).toMatchObject({ repaired: 0, repairedPoolUsage: 0, existingUsageWithPool: 1 });
    expect(await db("contract_line_service_configuration").where(identity))
      .toEqual([expect.objectContaining({ config_id: configId, configuration_type: "Usage", usage_pool_only: false })]);
    await expect(runWithTenant(tenant, () => configurationService.createConfiguration(
      authored, { unit_of_measure: "GB", base_rate: 450 },
    ))).rejects.toMatchObject({ code: "23505" });
    await compare("authored additive pricing", { explicitRate: 450 });
    await compare("authored additive pricing without pools", { explicitRate: 450, pool: false });

    // Previously coexisting rows may have either UUID order. The authored
    // configuration supplies the ordinary rate in both pricing paths.
    for (const markerId of [
      "00000000-0000-4000-8000-000000000000",
      "ffffffff-ffff-4fff-bfff-ffffffffffff",
    ]) {
      await db("contract_line_service_configuration").insert({
        ...identity, config_id: markerId, configuration_type: "Usage", usage_pool_only: true,
      });
      await db("contract_line_service_usage_config").insert({ tenant, config_id: markerId });
      // Lines and Overview must label, show and edit the row billing charges from: the
      // authored configuration, whichever ID sorts first.
      actionDatabase = db;
      try {
        const displayed = await runWithTenant(tenant, async () => ({
          lines: await getContractLineServicesWithConfigurations(lineId, "live"),
          overview: await getContractOverview(contractId),
        }));
        if (!Array.isArray(displayed.lines) || !("contractLines" in displayed.overview)) throw new Error("display read failed");
        const member = displayed.lines.find((entry) => entry.service.service_id === covered)!;
        expect(member.configuration, markerId).toMatchObject({ config_id: configId, usage_pool_only: false });
        expect(displayed.overview.contractLines.find((entry) => entry.contract_line_id === lineId)!
          .services.find((entry) => entry.service_id === covered)!.config_id, markerId).toBe(configId);
      } finally {
        actionDatabase = undefined;
      }
      await compare(`authored additive pricing with existing marker ${markerId}`, { explicitRate: 450 });
      await db("contract_line_service_usage_config").where({ tenant, config_id: markerId }).delete();
      await db("contract_line_service_configuration").where({ tenant, config_id: markerId }).delete();
    }
  });

  it.each([
    ["catch-all pool, no explicit assignment", { assigned: false, authored: false }],
    ["catch-all pool, explicit assignment", { assigned: true, authored: false }],
    ["catch-all pool, beside another authored Usage member", { assigned: false, authored: true }],
  ] as const)("keeps one charge for a Usage member of a catch-all pool before and after repair (%s)", async (_label, shape) => {
    const { db, tenantId: tenant, clientId } = context;
    await repairMemberships(db, tenant);
    const start = "2025-01-15";
    const end = "2025-02-15";
    await ensureClientBillingSettingsRow(db, { tenant, clientId });
    await db("clients").where({ tenant, client_id: clientId })
      .update({ billing_cycle: "monthly", is_tax_exempt: true });
    await db("client_billing_settings").where({ tenant, client_id: clientId })
      .update({ billing_cycle_anchor_day_of_month: 15 });

    const ordinary = await createPricedService(context, "Authored usage", "usage", 200, undefined, "GB");
    const covered = await createPricedService(context, "Catch-all usage", "usage", 400, undefined, "GB");
    const { contractId, clientContractId, contractLineId: lineId } = await createFixedPlanAssignment(context, ordinary, {
      planName: "Usage catch-all regression", startDate: start, cadenceOwner: "contract",
    });
    await db("contract_lines").where({ tenant, contract_line_id: lineId }).update({ contract_line_type: "Usage" });
    const ordinaryConfig = await convertLineConfiguration(context, lineId, ordinary, "Usage");
    await db("contract_line_service_usage_config").insert({
      tenant, config_id: ordinaryConfig, unit_of_measure: "GB", base_rate: 200,
    });
    if (!shape.authored) {
      // The line's only other member is not authored: make it an orphan too, so the member under test is the only one billed.
      for (const table of ["contract_line_service_usage_config", "contract_line_service_configuration"]) {
        await db(table).where({ tenant, config_id: ordinaryConfig }).delete();
      }
      await db("contract_line_services").where({ tenant, contract_line_id: lineId, service_id: ordinary }).delete();
    }
    const identity = { tenant, contract_line_id: lineId, service_id: covered };
    await db("contract_line_services").insert(identity);

    const poolId = uuidv4();
    await db("contract_line_buckets").insert({
      tenant, bucket_id: poolId, contract_line_id: lineId, bucket_name: "Catch-all allowance",
      total_minutes: 2, overage_rate: 100, allow_rollover: false, billing_period: "monthly", covers_all_services: true,
    });
    if (shape.assigned) {
      await db("contract_line_bucket_services").insert({ ...identity, bucket_id: poolId, burn_multiplier: 1 });
    }
    const activity = { contract_line_id: lineId, service_id: covered, usage_date: "2025-01-20", quantity: 5 };
    const rows = [{ ...activity, tenant, usage_id: uuidv4(), client_id: clientId, invoiced: false }];
    if (shape.authored) {
      rows.push({ ...activity, tenant, usage_id: uuidv4(), client_id: clientId, invoiced: false, service_id: ordinary, quantity: 4 });
    }
    await insertSupportedRows(db, "usage_tracking", rows);
    await db.transaction(async (trx) => {
      await adjustQuantityDraw(trx, tenant, clientId, activity, 1);
      if (shape.authored) await adjustQuantityDraw(trx, tenant, clientId, { ...activity, service_id: ordinary, quantity: 4 }, 1);
    });
    await persistScenarioServicePeriods(context, await snapshotContractToScenario(db, tenant, { contractId, clientContractId }));

    /** What live billing, the simulator and the Lines screen say about the member. */
    const read = async () => {
      const scenario = await snapshotContractToScenario(db, tenant, { contractId, clientContractId });
      const line = scenario.lines.find((row) => row.key === lineId)!;
      scenario.lines = [line];
      scenario.horizon = { start_date: `${start}T00:00:00Z`, period_count: 2 };
      scenario.assumptions[assumptionKey(lineId, covered)] = { flat: 0, overrides: { 1: 5 } };
      if (shape.authored) scenario.assumptions[assumptionKey(lineId, ordinary)] = { flat: 0, overrides: { 1: 4 } };
      const timing = {
        duePosition: "arrears" as const, servicePeriodStart: start, servicePeriodEnd: end,
        servicePeriodStartExclusive: start, servicePeriodEndExclusive: end, coverageRatio: 1, servicePeriodRecordId: null,
      };
      const input = {
        clientId, billingPeriod: { tenant, startDate: start, endDate: end },
        line: {
          client_contract_line_id: lineId, contract_line_id: lineId, client_contract_id: clientContractId,
          client_id: clientId, contract_line_name: line.contract_line_name, contract_line_type: "Usage",
          currency_code: "USD", billing_timing: "arrears" as const, is_active: true, start_date: start, end_date: null,
        },
        cycle: "monthly", timing,
      };
      const engine = BillingEngine.forTransaction(db as Knex.Transaction, tenant);
      const usage = await engine["calculateFamilyCharges"]<IUsageBasedCharge>("usage", input);
      const bucket = await engine["calculateFamilyCharges"]<IBucketCharge>("bucket", input);
      const simulated = await simulateContractScenario(db, tenant, scenario);
      const live = [...usage, ...bucket].reduce((sum, charge) => sum + charge.total, 0);
      // Lines: the member's own configuration decides whether Lines lists it as ordinary usage or pool-only.
      actionDatabase = db;
      let listed: unknown;
      try {
        listed = await runWithTenant(tenant, () => getContractLineServicesWithConfigurations(lineId, "live"));
      } finally {
        actionDatabase = undefined;
      }
      if (!Array.isArray(listed)) throw new Error("Lines read failed");
      const member = listed.find((entry) => entry.service.service_id === covered);
      const linesBilled = member?.configuration?.usage_pool_only === true
        ? "pool-only" : member?.configuration ? "ordinary" : "unconfigured";
      return {
        usage: usage.map((charge) => [charge.serviceId, charge.quantity, charge.total]).sort(),
        pool: bucket.map((charge) => [charge.unitsUsed, charge.includedUnits, charge.total]),
        live,
        simulated: simulated.periods.reduce((sum, period) => sum + period.subtotal, 0),
        linesBilled,
      };
    };

    const before = await read();
    expect(before.simulated).toBe(before.live);
    expect(await repairMemberships(db, tenant)).toMatchObject({ repaired: 1 });
    const after = await read();
    // Repair adds no charge and drops none: live billing and the simulator keep the bill they had.
    expect(after.live).toBe(before.live);
    expect(after.simulated).toBe(before.simulated);
    expect(after.usage).toEqual(before.usage);
    expect(after.pool).toEqual(before.pool);
    // Lines shows the member as pool-only exactly when billing treats it as pool-scoped membership, never as an authored charge.
    expect(after.linesBilled).toBe("pool-only");
    expect(await repairMemberships(db, tenant)).toMatchObject({ repaired: 0 });
    expect(await read()).toEqual(after);
    // The answer itself, so a shared regression cannot hide behind before == after.
    // Ordinary usage of the member when nothing absorbs it (5 x 400); the allowance overage when the pool draws it
    // (3 x 100); an authored member's own usage plus its draw on the pool (4 x 200 + 2 x 100).
    expect(after.live).toBe(shape.authored ? 1000 : shape.assigned ? 300 : 2000);
  });

  it("cleans up Usage pool membership when deleting or rebinding a configuration", async () => {
    const { db, tenantId: tenant, clientId, userId } = context;
    const serviceId = await createPricedService(context, "Pool membership lifecycle", "usage", 400, undefined, "GB");
    const { contractLineId } = await createFixedPlanAssignment(context, serviceId, {
      planName: "Usage membership lifecycle", startDate: "2025-01-15", cadenceOwner: "contract",
    });
    const source = { tenant, contract_line_id: contractLineId, service_id: serviceId };
    await db("contract_lines").where({ tenant, contract_line_id: contractLineId }).update({ contract_line_type: "Usage" });
    const configId = await convertLineConfiguration(context, contractLineId, serviceId, "Usage");
    await db("contract_line_service_configuration").where({ tenant, config_id: configId }).update({ usage_pool_only: true });
    await db("contract_line_service_usage_config").insert({ tenant, config_id: configId });
    const poolId = uuidv4();
    await db("contract_line_buckets").insert({
      tenant, bucket_id: poolId, contract_line_id: contractLineId, bucket_name: "Historical usage",
      total_minutes: 2, overage_rate: 100, billing_period: "monthly", covers_all_services: false,
    });
    await db("contract_line_bucket_services").insert({ ...source, bucket_id: poolId, burn_multiplier: 1 });
    await db.transaction(async (trx) => {
      await adjustQuantityDraw(trx, tenant, clientId, {
        ...source, usage_date: "2025-01-20", quantity: 5,
      }, 1);
    });
    const history = () => db("bucket_usage").where({ tenant, bucket_id: poolId });
    const historicalUsage = await history();
    expect(historicalUsage).toHaveLength(1);

    const service = new ContractLineServiceConfigurationService(db, tenant);
    const targetService = await createPricedService(context, "Rebind target", "usage", 800, undefined, "GB");
    const target = { ...source, service_id: targetService };
    const rebind = () => runWithTenant(tenant, () => service.rebindConfiguration(
      { tenant, user_id: userId, user_type: "internal" } as never, configId,
      { targetContractLineId: contractLineId, targetServiceId: targetService },
    ));
    const requireDetached = async (identity: typeof source) => {
      expect(await db("contract_line_services").where(identity)).toEqual([]);
      expect(await db("contract_line_service_configuration").where(identity)).toEqual([]);
      expect(await db("contract_line_bucket_services").where(identity)).toEqual([]);
      expect(await history()).toEqual(historicalUsage);
    };

    // A catch-all pool uses the authored roster. Attaching a pool-only row
    // alone would leave the new service uncovered.
    await db("contract_line_buckets").where({ tenant, bucket_id: poolId }).update({ covers_all_services: true });
    await expect(rebind()).rejects.toThrow("requires explicit Usage pool coverage");
    expect(await db("contract_line_services").where(source)).toHaveLength(1);
    expect(await db("contract_line_bucket_services").where(source)).toHaveLength(1);
    expect(await db("contract_line_services").where(target)).toEqual([]);
    expect(await history()).toEqual(historicalUsage);

    await db("contract_line_buckets").where({ tenant, bucket_id: poolId }).update({ covers_all_services: false });
    await db("contract_line_bucket_services").insert({ ...target, bucket_id: poolId, burn_multiplier: 1 });
    expect(await rebind()).toBe(configId);
    await requireDetached(source);
    expect(await db("contract_line_services").where(target)).toHaveLength(1);
    expect(await db("contract_line_service_configuration").where(target).first())
      .toMatchObject({ config_id: configId, usage_pool_only: true });
    expect(await resolveBucketForLine(db, tenant, contractLineId, targetService))
      .toMatchObject({ bucket: { bucket_id: poolId } });

    const bucketConfig = await runWithTenant(tenant, () => service.createConfiguration(
      { ...target, configuration_type: "Bucket" }, { billing_period: "monthly" },
    ));
    const removeConfiguration = (id: string) => runWithTenant(tenant, () => deleteConfiguration(id));
    actionDatabase = db;
    try {
      expect(await removeConfiguration(bucketConfig)).toBe(true);
      expect(await db("contract_line_services").where(target)).toHaveLength(1);
      expect(await db("contract_line_bucket_services").where(target)).toHaveLength(1);
      expect(await removeConfiguration(configId)).toBe(true);
    } finally {
      actionDatabase = undefined;
    }
    await requireDetached(target);
    expect(await db("contract_line_service_usage_config").where({ tenant, config_id: configId })).toEqual([]);

    for (const identity of [source, target]) {
      const id = await runWithTenant(tenant, () => service.createConfiguration(
        { ...identity, configuration_type: "Usage" }, { base_rate: 450, unit_of_measure: "GB" },
      ));
      expect(await db("contract_line_services").where(identity)).toHaveLength(1);
      expect(await db("contract_line_service_configuration").where(identity))
        .toEqual([expect.objectContaining({ config_id: id, usage_pool_only: false })]);
      expect(await resolveBucketForLine(db, tenant, contractLineId, identity.service_id)).toBeNull();
    }
    expect(await history()).toEqual(historicalUsage);
  });

  describe("board-review corrections compared on display, preview and the live bill", () => {
    const sumOf = (amounts: number[]) => amounts.reduce((total, amount) => total + amount, 0);
    const invoiceNet = async (trx: Knex, params: {
      contractId: string; contractLineId: string; windowStart: string; windowEnd: string;
    }) => {
      const invoice = await generateInvoiceForNormalizedSelectionInputs({
        user: { user_id: context.userId, user_type: "internal", tenant: context.tenantId } as never,
        tenant: context.tenantId,
        knex: trx,
        normalizedSelectorInputs: [buildContractCadenceDueSelectionInput({
          clientId: context.clientId, contractId: params.contractId, contractLineId: params.contractLineId,
          windowStart: params.windowStart, windowEnd: params.windowEnd,
        })],
      });
      expect(invoice).not.toBeNull();
      const charges = await trx("invoice_charges")
        .where({ tenant: context.tenantId, invoice_id: invoice!.invoice_id }).whereNot({ is_discount: true })
        .select("net_amount");
      return sumOf(charges.map((charge) => Number(charge.net_amount)));
    };

    it("bills, previews and shows the same hourly rate on a legacy Fixed line (saved, then cleared across USD 125 and 150)", async () => {
      const { db, tenantId: tenant } = context;
      const fixture = await seedSimulatorFixture(context, false);
      await repairMemberships(db, tenant);
      const lineId = fixture.lines.fixed;
      const serviceId = fixture.services.hourly;
      const config = { tenant, config_id: fixture.configs.hourly };
      await db("contract_line_services")
        .where({ tenant, contract_line_id: fixture.lines.hourly, service_id: serviceId })
        .update({ contract_line_id: lineId });
      await db("contract_line_service_configuration").where(config).update({ contract_line_id: lineId, custom_rate: 7500 });
      await db("contract_line_service_hourly_configs").where(config).update({ hourly_rate: 10000 });
      await db("contract_lines").where({ tenant, contract_line_id: lineId }).update({ cadence_owner: "contract" });
      await db("service_prices").insert([
        { tenant, service_id: serviceId, currency_code: "USD", effective_date: "2025-01-15", rate: 12500 },
        { tenant, service_id: serviceId, currency_code: "USD", effective_date: "2025-02-15", rate: 15000 },
      ]);
      await seedHistoricalActivity(context, fixture);
      for (const workDate of ["2025-01-20", "2025-02-20"]) {
        await db("time_entries").where({ tenant, contract_line_id: fixture.lines.hourly, work_date: workDate })
          .update({ contract_line_id: lineId, billable_duration: 180, end_time: `${workDate}T12:00:00Z` });
      }
      const periods = [
        { start: "2025-01-15", end: "2025-02-15", windowStart: "2025-02-15T00:00:00Z", windowEnd: "2025-03-15T00:00:00Z" },
        { start: "2025-02-15", end: "2025-03-15", windowStart: "2025-03-15T00:00:00Z", windowEnd: "2025-04-15T00:00:00Z" },
      ];
      await insertSupportedRows(db, "recurring_service_periods", periods.map((period) => ({
        tenant, record_id: uuidv4(), schedule_key: `rate-parity:${lineId}`,
        period_key: `${period.start}:${period.end}`, revision: 1, obligation_id: lineId,
        charge_family: "fixed", cadence_owner: "contract", due_position: "arrears", lifecycle_state: "generated",
        service_period_start: period.start, service_period_end: period.end,
        invoice_window_start: period.windowStart.slice(0, 10), invoice_window_end: period.windowEnd.slice(0, 10),
        provenance_kind: "generated", source_rule_version: "rate-parity-v1", reason_code: "initial_materialization",
        source_run_key: "rate-parity", created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
      })));

      for (const [edit, rates] of [["saved", [10000, 10000]], ["cleared", [12500, 15000]]] as const) {
        const trx = await (db as Knex.Transaction).transaction();
        try {
          if (edit === "cleared") {
            await trx("contract_line_service_configuration").where(config).update({ custom_rate: null });
            await trx("contract_line_service_hourly_configs").where(config).update({ hourly_rate: null, hourly_rate_explicit_zero: false });
          }
          const scenario = await snapshotContractToScenario(trx, tenant, {
            contractId: fixture.contractId, clientContractId: fixture.clientContractId,
          });
          scenario.lines = scenario.lines.filter((line) => line.key === lineId);
          scenario.horizon = { start_date: "2025-01-15", period_count: 3 };
          scenario.assumptions[assumptionKey(lineId, serviceId)] = { flat: 3 };
          const simulated = await simulateContractScenario(trx, tenant, scenario);

          for (const [index, period] of periods.entries()) {
            const rate = rates[index];
            // Overview and Lines read the rate as of the period they are looking at.
            actionDatabase = trx;
            vi.useFakeTimers({ toFake: ["Date"] });
            vi.setSystemTime(new Date(`${period.start}T12:00:00Z`));
            try {
              const displayed = await runWithTenant(tenant, async () => ({
                lines: await getContractLineServicesWithConfigurations(lineId, "live"),
                overview: await getContractOverview(fixture.contractId),
              }));
              if (!Array.isArray(displayed.lines) || !("contractLines" in displayed.overview)) throw new Error("display read failed");
              expect(displayed.lines.find(({ service }) => service.service_id === serviceId)!.effective_hourly_rate, `${edit} Lines ${index}`).toBe(rate);
              expect(displayed.overview.contractLines.find((entry) => entry.contract_line_id === lineId)!
                .services.find((entry) => entry.service_id === serviceId)!.custom_rate, `${edit} Overview ${index}`).toBe(rate);
            } finally {
              vi.useRealTimers();
              actionDatabase = undefined;
            }

            const previewed = simulated.periods[index + 1];
            expect(previewed.lines.find((charge) => charge.service_id === serviceId && charge.charge_type === "time"))
              .toMatchObject({ quantity: 3, unit_price: rate, net_amount: rate * 3 });
            const billed = await invoiceNet(trx, {
              contractId: fixture.contractId, contractLineId: lineId,
              windowStart: period.windowStart, windowEnd: period.windowEnd,
            });
            expect(billed, `${edit} invoice ${index}`).toBe(previewed.subtotal);
            expect(billed).toBe(10000 + rate * 3);
          }
        } finally {
          await trx.rollback();
        }
      }
    }, 240_000);

    it.each([
      ["authored row sorts first", "00000000-0000-4000-8000-000000000001", "ffffffff-ffff-4fff-bfff-fffffffffffe"],
      ["authored row sorts last", "ffffffff-ffff-4fff-bfff-fffffffffffe", "00000000-0000-4000-8000-000000000001"],
    ])("shows, edits, previews and bills the authored Usage row beside a pool-only row (%s)", async (_order, authoredId, poolOnlyId) => {
      const { db, tenantId: tenant, clientId } = context;
      await repairMemberships(db, tenant);
      const start = "2025-01-15";
      await ensureClientBillingSettingsRow(db, { tenant, clientId });
      await db("clients").where({ tenant, client_id: clientId }).update({ billing_cycle: "monthly", is_tax_exempt: true });
      await db("client_billing_settings").where({ tenant, client_id: clientId }).update({ billing_cycle_anchor_day_of_month: 15 });
      const ordinary = await createPricedService(context, "Ordinary usage", "usage", 200, undefined, "GB");
      const covered = await createPricedService(context, "Covered usage", "usage", 400, undefined, "GB");
      const { contractId, clientContractId, contractLineId: lineId } = await createFixedPlanAssignment(context, ordinary, {
        planName: "Usage row preference", startDate: start, cadenceOwner: "contract",
      });
      await db("contract_lines").where({ tenant, contract_line_id: lineId }).update({ contract_line_type: "Usage" });
      const ordinaryConfig = await convertLineConfiguration(context, lineId, ordinary, "Usage");
      await db("contract_line_service_usage_config").insert({ tenant, config_id: ordinaryConfig, unit_of_measure: "GB", base_rate: 200 });
      const identity = { tenant, contract_line_id: lineId, service_id: covered };
      await db("contract_line_services").insert(identity);
      // One authored configuration at 450 and one pool-only row, in the order under test.
      await db("contract_line_service_configuration").insert([
        { ...identity, config_id: authoredId, configuration_type: "Usage", usage_pool_only: false, custom_rate: 450 },
        { ...identity, config_id: poolOnlyId, configuration_type: "Usage", usage_pool_only: true },
      ]);
      await db("contract_line_service_usage_config").insert([
        { tenant, config_id: authoredId, unit_of_measure: "GB", base_rate: 450 },
        { tenant, config_id: poolOnlyId, unit_of_measure: "GB" },
      ]);
      const poolId = uuidv4();
      await db("contract_line_buckets").insert({
        tenant, bucket_id: poolId, contract_line_id: lineId, bucket_name: "Usage allowance",
        total_minutes: 2, overage_rate: 100, allow_rollover: false, billing_period: "monthly", covers_all_services: false,
      });
      await db("contract_line_bucket_services").insert({ ...identity, bucket_id: poolId, burn_multiplier: 1 });
      const activity = { contract_line_id: lineId, service_id: covered, usage_date: "2025-01-20", quantity: 5 };
      await insertSupportedRows(db, "usage_tracking", [
        { ...activity, tenant, usage_id: uuidv4(), client_id: clientId, invoiced: false },
        { ...activity, tenant, usage_id: uuidv4(), client_id: clientId, invoiced: false, service_id: ordinary, quantity: 4 },
      ]);
      await db.transaction(async (trx) => {
        expect(await adjustQuantityDraw(trx, tenant, clientId, activity, 1)).toBe(5);
      });
      await persistScenarioServicePeriods(context, await snapshotContractToScenario(db, tenant, { contractId, clientContractId }));

      const configRate = async (configId: string) => Number((await db("contract_line_service_usage_config")
        .where({ tenant, config_id: configId }).first()).base_rate ?? 0);
      // The ordinary service, the pool overage and the covered service at the authored rate.
      const totalAt = (rate: number) => 800 + 300 + 5 * rate;
      const compare = async (stage: string, rate: number) => {
        const scenario = await snapshotContractToScenario(db, tenant, { contractId, clientContractId });
        scenario.lines = scenario.lines.filter((line) => line.key === lineId);
        scenario.horizon = { start_date: `${start}T00:00:00Z`, period_count: 2 };
        scenario.assumptions[assumptionKey(lineId, ordinary)] = { flat: 0, overrides: { 1: 4 } };
        scenario.assumptions[assumptionKey(lineId, covered)] = { flat: 0, overrides: { 1: 5 } };
        const simulated = await simulateContractScenario(db, tenant, scenario);
        const previewed = simulated.periods.flatMap((period) => period.lines)
          .filter((charge) => charge.charge_type === "usage" && charge.service_id === covered);
        expect(previewed.map((charge) => [charge.unit_price, charge.net_amount]), stage).toEqual([[rate, 5 * rate]]);
        const trx = await (db as Knex.Transaction).transaction();
        try {
          const billed = await invoiceNet(trx, {
            contractId, contractLineId: lineId, windowStart: "2025-02-15T00:00:00Z", windowEnd: "2025-03-15T00:00:00Z",
          });
          expect(billed, stage).toBe(totalAt(rate));
          expect(simulated.periods.reduce((sum, period) => sum + period.subtotal, 0), stage).toBe(billed);
        } finally {
          await trx.rollback();
        }
      };

      const read = async () => {
        actionDatabase = db;
        try {
          const displayed = await runWithTenant(tenant, async () => ({
            lines: await getContractLineServicesWithConfigurations(lineId, "live"),
            overview: await getContractOverview(contractId),
          }));
          if (!Array.isArray(displayed.lines) || !("contractLines" in displayed.overview)) throw new Error("display read failed");
          return {
            lines: displayed.lines.find((entry) => entry.service.service_id === covered)!,
            overview: displayed.overview.contractLines.find((entry) => entry.contract_line_id === lineId)!
              .services.find((entry) => entry.service_id === covered)!,
          };
        } finally {
          actionDatabase = undefined;
        }
      };

      // Display: both screens show the authored row, not the pool-only one.
      const shown = await read();
      expect(shown.lines.configuration).toMatchObject({ config_id: authoredId, usage_pool_only: false });
      expect(shown.overview.config_id).toBe(authoredId);
      await compare("before the edit", 450);

      // The Lines editor saves to the row it displayed, and only that row.
      actionDatabase = db;
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date(`${start}T12:00:00Z`));
      try {
        const version = await runWithTenant(tenant, () => getContractLineEditVersion(lineId));
        const result = await runWithTenant(tenant, () => saveContractLineEdit(lineId, {
          line: {}, expected_version: version as string, effective_boundary: start,
          members: [{
            config_id: shown.lines.configuration.config_id, service_id: covered, base_rate: 500,
            measurement_mode: "additive", minimum_usage: 0, enable_tiered_pricing: false, unit_of_measure: "GB", rateTiers: [],
          }],
          added_service_ids: [], removed_service_ids: [], removed_config_ids: [], bucket_overlays: [],
        }));
        expect(result).toMatchObject({ status: "saved" });
      } finally {
        vi.useRealTimers();
        actionDatabase = undefined;
      }
      // A Usage rate is saved as a dated revision on the row the editor showed. The pool-only row gets none.
      const revisions = await db("usage_measurement_revisions").where({ tenant })
        .whereIn("config_id", [authoredId, poolOnlyId]).select("config_id");
      expect([...new Set(revisions.map((row) => row.config_id))]).toEqual([authoredId]);
      const rows = await db("contract_line_service_configuration").where(identity).select("config_id", "custom_rate");
      expect(rows.find((row) => row.config_id === poolOnlyId)!.custom_rate).toBeNull();
      expect(await configRate(poolOnlyId)).toBe(0);
      const reopened = await read();
      expect(reopened.lines.configuration).toMatchObject({ config_id: authoredId, usage_pool_only: false });
      await compare("after the edit", 500);
    }, 240_000);
  });

  describe("with a configured contract", () => {
  beforeEach(async () => {
    fixture = await seedSimulatorFixture(context);
  });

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
});

async function seedSimulatorFixture(
  context: TestContext,
  withBucket = true,
  withTax = true,
): Promise<SimulatorFixture> {
  const taxRateId = withTax ? await setupClientTaxConfiguration(context, {
    regionCode: "US-NY",
    regionName: "New York",
    description: "Simulator integration tax",
    startDate: "2020-01-01T00:00:00.000Z",
    taxPercentage: 10,
  }) : undefined;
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
  if (withBucket) {
    await addBucketOverlay(context, hourly.contractLineId, services.hourly, 60, 1_000);
  }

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
  taxRateId?: string,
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
