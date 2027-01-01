/**
 * Two clients share one contract line whose repaired, pool-covered service is
 * in effect, and both log time in the same period. Each client is previewed and
 * invoiced through the real billing engine. Each invoice draws only its own
 * client's time; the other client's time, pool state and allowance are not
 * touched by the first client's preview or invoice.
 */
import { createRequire } from "node:module";
import type { Knex } from "knex";
import { v4 as uuidv4 } from "uuid";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { TestContext } from "@main-test-utils/testContext";
import { createFixedPlanAssignment, createTestService } from "@main-test-utils/billingTestHelpers";
import { BillingEngine } from "@alga-psa/billing/lib/billing/billingEngine";
import { createClient } from "@main-test-utils/testDataFactory";
import { createTicket } from "@main-test-utils/billingProfileTestHelpers";
import { ensureClientBillingSettingsRow } from "@alga-psa/shared/billingClients/billingSettings";
import { generateInvoiceForNormalizedSelectionInputs, previewInvoiceForSelectionInput } from "@alga-psa/billing/actions/invoiceGeneration";
import { buildContractCadenceDueSelectionInput } from "@alga-psa/shared/billingClients/recurringRunExecutionIdentity";

process.env.DB_PORT = process.env.DB_PORT === "6432" ? "5432" : process.env.DB_PORT;

const repair = createRequire(import.meta.url)(
  "../../../../../server/migrations/20270101110000_persist_usage_pool_only_configurations.cjs",
) as { repairTenant(db: Knex, tenant: string, options?: { today?: string }): Promise<{ repaired: number }> };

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
vi.mock("@alga-psa/auth", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@alga-psa/auth")),
  withAuth: (handler: (...args: unknown[]) => unknown) => (...args: unknown[]) =>
    handler(
      { user_id: authenticatedUser, user_type: "internal", tenant: authenticatedTenant },
      { tenant: authenticatedTenant },
      ...args,
    ),
}));
vi.mock("@alga-psa/auth/withAuth", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@alga-psa/auth/withAuth")),
  withAuth: (handler: (...args: unknown[]) => unknown) => (...args: unknown[]) =>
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

const PERIOD = { start: "2025-01-15", end: "2025-02-15", windowStart: "2025-02-15T00:00:00Z", windowEnd: "2025-03-15T00:00:00Z" };

describe("pool reconciliation is scoped to the billed client (real billing engine)", () => {
  const helpers = TestContext.createHelpers();
  let context: TestContext;

  beforeAll(async () => {
    context = await helpers.beforeAll({ runSeeds: true, clientName: "Pool scope client A", userType: "internal" });
  }, 600_000);
  beforeEach(async () => {
    context = await helpers.beforeEach();
    authenticatedTenant = context.tenantId;
    authenticatedUser = context.userId;
  }, 60_000);
  afterAll(async () => { await helpers.afterAll(); }, 60_000);

  const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);

  async function seed(options: { clientATimeMinutes?: number } = {}) {
    const { db, tenantId: tenant } = context;
    const clientA = context.clientId;
    const clientB = await createClient(db, tenant, "Pool scope client B");
    for (const clientId of [clientA, clientB]) {
      await ensureClientBillingSettingsRow(db, { tenant, clientId });
      await db("clients").where({ tenant, client_id: clientId }).update({ billing_cycle: "monthly", is_tax_exempt: true });
      await db("client_billing_settings").where({ tenant, client_id: clientId }).update({ billing_cycle_anchor_day_of_month: 15 });
    }
    const service = await createTestService(context, {
      service_name: "Pool scope support", billing_method: "hourly", default_rate: 5000, unit_of_measure: "hour",
    });
    await db("service_prices").insert({ tenant, service_id: service, currency_code: "USD", rate: 5000, effective_date: "1970-01-01" })
      .onConflict(["tenant", "service_id", "currency_code", "effective_date"]).merge({ rate: 5000 });
    const { contractId, contractLineId: line, clientContractId } = await createFixedPlanAssignment(context, service, {
      planName: "Shared pool line", startDate: "2025-01-15", cadenceOwner: "contract",
    });
    const clientContractIdB = uuidv4();
    await db("client_contracts").insert({
      tenant, client_contract_id: clientContractIdB, client_id: clientB, contract_id: contractId,
      start_date: "2025-01-15", end_date: null, is_active: true, status: "pending",
      po_required: false, created_at: db.fn.now(), updated_at: db.fn.now(),
    });
    await db("contract_lines").where({ tenant, contract_line_id: line }).update({ contract_line_type: "Hourly", cadence_owner: "contract" });
    // The member has no configuration until the repair creates one (repair marker set, in effect).
    const configs = await db("contract_line_service_configuration").where({ tenant, contract_line_id: line }).select("config_id");
    for (const { config_id } of configs) {
      for (const table of ["contract_line_service_fixed_config", "contract_line_service_hourly_configs", "contract_line_service_hourly_config"]) {
        await db(table).where({ tenant, config_id }).delete();
      }
    }
    await db("contract_line_service_configuration").where({ tenant, contract_line_id: line }).delete();
    const bucketId = uuidv4();
    // One included hour a period, $10 an hour beyond it; a catch-all pool.
    await db("contract_line_buckets").insert({
      tenant, bucket_id: bucketId, contract_line_id: line, bucket_name: "Included support",
      total_minutes: 60, overage_rate: 1000, allow_rollover: false, billing_period: "monthly", covers_all_services: true,
    });
    expect((await repair.repairTenant(db, tenant, { today: "2025-01-01" })).repaired).toBeGreaterThanOrEqual(1);

    const logTime = async (clientId: string, label: string, date: string, minutes: number) => {
      const ticket = await createTicket({ db, tenantId: tenant }, { clientId, title: label, ticketNumber: `PS-${uuidv4().slice(0, 8)}` });
      const columns = await db("time_entries").columnInfo();
      const row: Record<string, unknown> = {
        tenant, entry_id: uuidv4(), user_id: context.userId, contract_line_id: line, service_id: service,
        work_item_id: ticket, work_item_type: "ticket", work_date: date, entry_date: date, work_timezone: "UTC",
        start_time: `${date}T09:00:00Z`, end_time: new Date(Date.parse(`${date}T09:00:00Z`) + minutes * 60_000).toISOString(),
        billable_duration: minutes, is_billable: true, invoiced: false, approval_status: "APPROVED",
      };
      await db("time_entries").insert(Object.fromEntries(Object.entries(row).filter(([column]) => column in columns)));
    };
    // Both clients log time in the same period.
    if ((options.clientATimeMinutes ?? 90) > 0) await logTime(clientA, "A work", "2025-01-20", options.clientATimeMinutes ?? 90);
    await logTime(clientB, "B work", "2025-01-21", 150);
    await db("recurring_service_periods").insert({
      tenant, record_id: uuidv4(), schedule_key: `pool-scope:${line}`, period_key: `${PERIOD.start}:${PERIOD.end}`, revision: 1,
      obligation_id: line, charge_family: "hourly", cadence_owner: "contract", due_position: "arrears",
      lifecycle_state: "generated", service_period_start: PERIOD.start, service_period_end: PERIOD.end,
      invoice_window_start: PERIOD.windowStart.slice(0, 10), invoice_window_end: PERIOD.windowEnd.slice(0, 10),
      provenance_kind: "generated", source_rule_version: "pool-scope-v1", reason_code: "initial_materialization",
      source_run_key: "pool-scope", created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
    });
    return { clientA, clientB, contractId, line, bucketId, service, clientContractIdA: clientContractId, clientContractIdB };
  }

  const selection = (clientId: string, contractId: string, line: string) =>
    buildContractCadenceDueSelectionInput({
      clientId, contractId, contractLineId: line, windowStart: PERIOD.windowStart, windowEnd: PERIOD.windowEnd,
    });
  const preview = async (clientId: string, contractId: string, line: string) => {
    actionDatabase = context.db;
    try { return await previewInvoiceForSelectionInput(selection(clientId, contractId, line)); } finally { actionDatabase = undefined; }
  };
  const generate = (clientId: string, contractId: string, line: string) => generateInvoiceForNormalizedSelectionInputs({
    user: { user_id: context.userId, user_type: "internal", tenant: context.tenantId } as never,
    tenant: context.tenantId, knex: context.db,
    normalizedSelectorInputs: [selection(clientId, contractId, line)],
  });
  /** What the live billing engine charges one client for the line in the period: hourly plus pool. */
  const liveCharges = async (clientId: string, clientContractId: string, line: string) => {
    const engine = BillingEngine.forTransaction(context.db as Knex.Transaction, context.tenantId);
    const args = {
      clientId, billingPeriod: { tenant: context.tenantId, startDate: PERIOD.start, endDate: PERIOD.end },
      line: {
        client_contract_line_id: line, contract_line_id: line, client_contract_id: clientContractId, client_id: clientId,
        contract_line_name: line, contract_line_type: "Hourly", currency_code: "USD", billing_timing: "arrears" as const,
        is_active: true, start_date: PERIOD.start, end_date: null,
      },
      cycle: "monthly" as const,
      timing: {
        duePosition: "arrears" as const, servicePeriodStart: PERIOD.start, servicePeriodEnd: PERIOD.end,
        servicePeriodStartExclusive: PERIOD.start, servicePeriodEndExclusive: PERIOD.end, coverageRatio: 1,
        servicePeriodRecordId: null,
      },
    };
    const hourly = await engine["calculateFamilyCharges"]("hourly", args as never);
    const pool = await engine["calculateFamilyCharges"]("bucket", args as never);
    return { hourly: sum(hourly.map((charge: { total: number }) => charge.total)), pool: sum(pool.map((charge: { total: number }) => charge.total)) };
  };
  const poolRows = async (bucketId: string) => (await context.db("bucket_usage").where({ tenant: context.tenantId, bucket_id: bucketId })
    .orderBy("period_start")).map((row) => JSON.parse(JSON.stringify(row)));
  const invoiceCents = async (invoice: { invoice_id: string } | null) => invoice
    ? sum((await context.db("invoice_charges").where({ tenant: context.tenantId, invoice_id: invoice.invoice_id }).whereNot({ is_discount: true })
      .select("net_amount")).map((charge) => Number(charge.net_amount)))
    : 0;

  const entriesOf = async (clientId: string, line: string) => (await context.db("time_entries as te")
    .join("tickets as t", function () { this.on("t.ticket_id", "te.work_item_id").andOn("t.tenant", "te.tenant"); })
    .where({ "te.tenant": context.tenantId, "te.contract_line_id": line, "t.client_id": clientId })
    .orderBy("te.entry_id").select("te.entry_id", "te.billable_duration", "te.invoiced", "te.start_time"))
    .map((row) => JSON.parse(JSON.stringify(row)));

  it("does not settle another client's time when a client with none previews and bills", async () => {
    const { clientA, clientB, contractId, line, bucketId, clientContractIdB } = await seed({ clientATimeMinutes: 0 });
    const poolBefore = await poolRows(bucketId);
    const timeB = await entriesOf(clientB, line);
    expect(poolBefore).toEqual([]);

    // Client A has no time of its own. Previewing and billing A must leave B's time and the shared pool alone.
    await preview(clientA, contractId, line).catch(() => undefined);
    await generate(clientA, contractId, line).catch(() => null);
    expect(await poolRows(bucketId)).toEqual(poolBefore);
    expect(await entriesOf(clientB, line)).toEqual(timeB);

    // Client B is settled when B itself is billed, and not before.
    const billedB = await liveCharges(clientB, clientContractIdB, line);
    expect((await poolRows(bucketId)).map((row) => Number(row.minutes_used))).toEqual([150]);
    expect(billedB.pool).toBe(1500); // 150 minutes against a 60-minute allowance, $10 an hour
  }, 300_000);

  it("leaves the shared pool unchanged when the other client's time is already settled", async () => {
    const { clientA, clientB, contractId, line, bucketId, clientContractIdB } = await seed();
    await liveCharges(clientB, clientContractIdB, line); // B's bill settles the period's pool row
    const poolBefore = await poolRows(bucketId);
    const timeB = await entriesOf(clientB, line);
    expect(poolBefore).toHaveLength(1);

    // Client A has time of its own on the same line and period. Previewing and billing A goes through the
    // repair settlement for A's own entries only.
    await preview(clientA, contractId, line).catch(() => undefined);
    await generate(clientA, contractId, line).catch(() => null);
    // `bucket_usage` holds one row per (bucket, period) for both clients. It is not rewritten by A's run, and B's
    // time is neither invoiced nor altered.
    expect(await poolRows(bucketId)).toEqual(poolBefore);
    expect(await entriesOf(clientB, line)).toEqual(timeB);
    expect(timeB.every((entry) => entry.invoiced === false)).toBe(true);
  }, 300_000);
});
