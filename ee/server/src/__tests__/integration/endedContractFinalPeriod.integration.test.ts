/**
 * The last arrears period of an ended contract is due in an invoice window the
 * contract no longer reaches. Generation bills it exactly once; periods already
 * due when the hold migration ran are billed only if a person releases them.
 */
import { createRequire } from "node:module";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { v4 as uuidv4 } from "uuid";
import { TestContext } from "@main-test-utils/testContext";
import {
  createFixedPlanAssignment,
  createTestService,
  setupClientTaxConfiguration,
} from "@main-test-utils/billingTestHelpers";
import {
  createAuthorizationBundle,
  createBundleAssignment,
  publishBundleRevision,
  upsertBundleRule,
} from "@alga-psa/authorization/bundles/service";
import { BillingEngine } from "@alga-psa/billing/lib/billing/billingEngine";
import { generateInvoiceForNormalizedSelectionInputs } from "@alga-psa/billing/actions/invoiceGeneration";
import { hardDeleteRecurringInvoice } from "@alga-psa/billing/actions/billingCycleActions";
import { getAvailableRecurringDueWork } from "@alga-psa/billing/actions/billingAndTax";
import {
  getHeldEndedContractPeriods,
  leaveHeldEndedContractPeriodUnbilledAction,
  releaseHeldEndedContractPeriodAction,
} from "@alga-psa/billing/actions/endedContractHoldActions";
import { restoreRecurringServicePeriod } from "@alga-psa/billing/actions/recurringServicePeriodActions";
import { loadInvoiceClaimedWindows } from "@alga-psa/billing/lib/billing/lateHourlyTime";
import { hasPermission } from "@alga-psa/auth/rbac";
import { retireContractLineServicePeriods } from "@alga-psa/shared/billingClients/contractLineBillingRetirement";
import { syncRecurringServicePeriodsForContract } from "../../../../../packages/billing/src/actions/recurringServicePeriodSync";
import { materializeContractCadenceServicePeriodsForContract } from "@alga-psa/billing/actions/contractCadenceServicePeriodMaterialization";
import { applyClientCadenceChange } from "@alga-psa/shared/billingClients/applyClientCadenceChange";
import { repairAllClientCadenceServicePeriodsForTenant } from "@alga-psa/shared/billingClients/clientCadenceScheduleRegeneration";
import {
  buildClientCadenceDueSelectionInput,
  buildContractCadenceDueSelectionInput,
} from "@alga-psa/shared/billingClients/recurringRunExecutionIdentity";

const migration = createRequire(import.meta.url)(
  "../../../../../server/migrations/20270102040000_hold_ended_contract_final_periods.cjs",
);

process.env.DB_PORT = process.env.DB_PORT === "6432" ? "5432" : process.env.DB_PORT;

let authenticatedTenant = "";
let authenticatedUser = "";
const asUser = () => ({ user_id: authenticatedUser, user_type: "internal", tenant: authenticatedTenant });
vi.mock("@alga-psa/auth", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@alga-psa/auth")),
  withAuth: (handler: (...args: unknown[]) => unknown) => async (...args: unknown[]) => {
    const { runWithTenant } = await import("@alga-psa/db");
    return runWithTenant(authenticatedTenant, async () =>
      handler(asUser(), { tenant: authenticatedTenant }, ...args));
  },
}));
vi.mock("@alga-psa/auth/withAuth", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@alga-psa/auth/withAuth")),
  withAuth: (handler: (...args: unknown[]) => unknown) => async (...args: unknown[]) => {
    const { runWithTenant } = await import("@alga-psa/db");
    return runWithTenant(authenticatedTenant, async () =>
      handler(asUser(), { tenant: authenticatedTenant }, ...args));
  },
}));
vi.mock("@alga-psa/db", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@alga-psa/db")),
}));
vi.mock("@alga-psa/auth/rbac", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@alga-psa/auth/rbac")),
  hasPermission: vi.fn().mockResolvedValue(true),
}));

type Cadence = "client" | "contract";

interface Contract {
  contractId: string;
  clientContractId: string;
  lineId: string;
  cadence: Cadence;
}

describe("Final arrears period of an ended contract", () => {
  const helpers = TestContext.createHelpers();
  let context: TestContext;

  beforeAll(async () => {
    context = await helpers.beforeAll({ runSeeds: true, clientName: "Ended contract client", userType: "internal" });
  }, 600_000);
  beforeEach(async () => {
    context = await helpers.beforeEach();
    authenticatedTenant = context.tenantId;
    authenticatedUser = context.userId;
  }, 60_000);
  afterAll(async () => {
    await helpers.afterAll();
  }, 60_000);

  /** A Fixed line of 100.00 a month. January's period is invoiced in the 2026-02-01 window. */
  async function seed(options: {
    end?: string | null;
    cadence?: Cadence;
    timing?: "advance" | "arrears";
    currency?: string;
    lineEnd?: string;
  } = {}): Promise<Contract> {
    const tenant = context.tenantId;
    const cadence = options.cadence ?? "client";
    const taxRateId = await setupClientTaxConfiguration(context);
    const serviceId = await createTestService(context, {
      service_name: `Support ${uuidv4().slice(0, 8)}`,
      billing_method: "fixed",
      default_rate: 10_000,
      tax_rate_id: taxRateId,
    });
    const contractId = uuidv4();
    const clientContractId = uuidv4();
    const { contractLineId: lineId } = await createFixedPlanAssignment(context, serviceId, {
      contractId,
      clientContractId,
      clientId: context.clientId,
      planName: "Support",
      baseRateCents: 10_000,
      startDate: "2025-11-01",
      endDate: options.end === undefined ? "2026-01-15" : options.end,
      billingFrequency: "monthly",
      billingTiming: options.timing ?? "arrears",
      cadenceOwner: cadence,
      enableProration: true,
    });
    if (options.currency) {
      await context.db("contracts").where({ tenant, contract_id: contractId }).update({ currency_code: options.currency });
    }
    if (options.lineEnd) {
      await context.db("contract_lines").where({ tenant, contract_line_id: lineId }).update({ end_date: options.lineEnd });
    }
    await context.db.transaction((trx) =>
      applyClientCadenceChange(trx, tenant, { clientId: context.clientId, billingCycle: "monthly", anchor: { dayOfMonth: 1 } }));
    if (cadence === "contract") {
      await context.db.transaction((trx) =>
        materializeContractCadenceServicePeriodsForContract(trx, { tenant, contractId, sourceRunPrefix: "test" }));
    }
    return { contractId, clientContractId, lineId, cadence };
  }

  const rows = (contract: Contract) =>
    context.db("recurring_service_periods")
      .where({ tenant: context.tenantId, obligation_id: contract.lineId })
      .whereNotIn("lifecycle_state", ["superseded", "archived"])
      .orderBy("service_period_start");

  const day = (value: unknown) => new Date(value as string).toISOString().slice(0, 10);

  /** The period of `contract` invoiced in the window starting `start`. */
  const periodIn = async (contract: Contract, start = "2026-02-01") =>
    (await rows(contract)).find((row) => day(row.invoice_window_start) === start)!;

  async function selector(contract: Contract, start = "2026-02-01") {
    const row = await periodIn(contract, start);
    const window = { windowStart: `${start}T00:00:00Z`, windowEnd: `${day(row.invoice_window_end)}T00:00:00Z` };
    return contract.cadence === "client"
      ? buildClientCadenceDueSelectionInput({
          clientId: context.clientId, scheduleKey: row.schedule_key, periodKey: row.period_key, ...window,
        })
      : buildContractCadenceDueSelectionInput({
          clientId: context.clientId, contractId: contract.contractId, contractLineId: contract.lineId, ...window,
        });
  }

  const generate = async (selectors: Awaited<ReturnType<typeof selector>>[]) =>
    generateInvoiceForNormalizedSelectionInputs({
      user: asUser() as never,
      tenant: context.tenantId,
      knex: context.db,
      normalizedSelectorInputs: selectors,
    });

  const invoices = () => context.db("invoices").where({ tenant: context.tenantId, client_id: context.clientId });
  const netsByLine = async () => {
    const detail = await context.db("invoice_charge_details as d")
      .join("invoice_charges as c", function () {
        this.on("c.tenant", "d.tenant").andOn("c.item_id", "d.item_id");
      })
      .join("contract_line_service_configuration as s", function () {
        this.on("s.tenant", "d.tenant").andOn("s.config_id", "d.config_id");
      })
      .where("d.tenant", context.tenantId)
      .select("s.contract_line_id", "c.net_amount");
    return Object.fromEntries(detail.map((row) => [row.contract_line_id, Number(row.net_amount)]));
  };

  /** Generation that is refused must leave no invoice behind. */
  async function expectRefused(contract: Contract, start = "2026-02-01") {
    const before = (await invoices()).length;
    await expect((async () => {
      const result = await generate([await selector(contract, start)]);
      if (!result || "actionError" in (result as object) || "permissionError" in (result as object)) {
        throw new Error("refused");
      }
    })()).rejects.toThrow();
    expect(await invoices()).toHaveLength(before);
  }

  /** The client's due work as Automatic Invoices lists it, as text, with its priced amounts. */
  async function dueWork() {
    const result = await getAvailableRecurringDueWork({ page: 1, pageSize: 100 });
    if (!("invoiceCandidates" in result)) throw new Error(JSON.stringify(result));
    return {
      listed: result.invoiceCandidates.flatMap((candidate) => candidate.members),
      gaps: result.materializationGaps,
    };
  }

  /** What the migration does on the day `now`: record who had ended, then hold what they owed. */
  const hold = async (now = new Date()) => {
    await migration.recordEndedAssignments(context.db, now);
    return migration.holdEndedContractFinalPeriods(context.db);
  };

  /** The system paths that create rows: client repair and contract sync. */
  const repairAndSync = async (contract: Contract, sourceRunPrefix = "repair") => {
    const tenant = context.tenantId;
    await context.db.transaction((trx) => repairAllClientCadenceServicePeriodsForTenant(trx, { tenant }));
    await context.db.transaction((trx) =>
      syncRecurringServicePeriodsForContract(trx, { tenant, contractId: contract.contractId, sourceRunPrefix }));
  };

  const setEndDate = (contract: Contract, end: string) =>
    context.db("client_contracts")
      .where({ tenant: context.tenantId, client_contract_id: contract.clientContractId })
      .update({ end_date: end });

  const claimedWindows = async (contract: Contract) =>
    (await loadInvoiceClaimedWindows(context.db, context.tenantId, [contract.lineId])).get(contract.lineId) ?? [];

  const deny = (action: string) =>
    vi.mocked(hasPermission).mockImplementation(async (_user, _resource, asked) => asked !== action);

  describe.each(["client", "contract"] as const)("generation, %s cadence", (cadence) => {
    it("bills the final part-period once, and again only after its draft is deleted", async () => {
      const contract = await seed({ cadence });

      await generate([await selector(contract)]);
      // 15 of January's 31 days.
      expect(await netsByLine()).toEqual({ [contract.lineId]: 4_839 });
      await expectRefused(contract);

      const [draft] = await invoices();
      expect(await hardDeleteRecurringInvoice({ invoiceId: draft.invoice_id })).toEqual({ success: true });
      expect(await invoices()).toHaveLength(0);
      await generate([await selector(contract)]);
      expect(await invoices()).toHaveLength(1);
      expect(await netsByLine()).toEqual({ [contract.lineId]: 4_839 });
    }, 180_000);
  });

  it("bills an ended and an active contract of one window together when both are selected", async () => {
    const ended = await seed();
    const active = await seed({ end: null });
    await generate([await selector(ended), await selector(active)]);
    expect(await netsByLine()).toEqual({ [ended.lineId]: 4_839, [active.lineId]: 10_000 });
  }, 180_000);

  it("neither bills nor is blocked by an ended contract that is not selected, whatever its currency", async () => {
    const ended = await seed({ currency: "EUR" });
    const active = await seed({ end: null });
    await generate([await selector(active)]);
    expect(await netsByLine()).toEqual({ [active.lineId]: 10_000 });
    expect((await periodIn(ended)).lifecycle_state).toBe("generated");
    expect((await invoices())[0].currency_code).toBe("USD");
  }, 180_000);

  it("refuses to mix currencies when both are selected", async () => {
    const ended = await seed({ currency: "EUR" });
    const active = await seed({ end: null });
    const selectors = [await selector(ended), await selector(active)];
    await expect((async () => {
      const result = await generate(selectors);
      if (result && ("actionError" in (result as object))) throw new Error((result as any).actionError);
    })()).rejects.toThrow();
    expect(await invoices()).toHaveLength(0);
  }, 180_000);

  it("leaves a project invoice without the ended line", async () => {
    const contract = await seed();
    const tenant = context.tenantId;
    const [projectId, statusId] = [uuidv4(), uuidv4()];
    await context.db("statuses").insert({
      tenant, status_id: statusId, name: `Open ${statusId}`, status_type: "project", is_closed: false,
      created_by: context.userId, order_number: 9_001,
    });
    await context.db("projects").insert({
      tenant, project_id: projectId, client_id: context.clientId, project_name: "Project",
      project_number: projectId.slice(0, 8), wbs_code: projectId.slice(0, 8), status: statusId, start_date: "2026-01-01",
    });
    await context.db("project_billing_configs").insert({
      tenant, config_id: uuidv4(), project_id: projectId, billing_model: "time_and_materials",
      currency: "USD", invoice_mode: "standalone",
    });
    const engine = new BillingEngine();
    const { runWithTenant } = await import("@alga-psa/db");
    const result = await runWithTenant(tenant, () => engine.calculateProjectBilling(projectId));
    expect(result.charges).toEqual([]);
    expect((await periodIn(contract)).lifecycle_state).toBe("generated");
  }, 180_000);

  describe("periods already due at install", () => {
    it("holds only the final periods of contracts that had ended, and a rerun changes nothing", async () => {
      const ended = await seed();
      const lastDay = await seed({ end: "2026-01-31" });
      const running = await seed({ end: null });
      const advance = await seed({ timing: "advance" });
      const lineOnly = await seed({ end: null, lineEnd: "2026-01-16" });
      const billed = await seed({ end: "2025-12-15" });
      await generate([await selector(billed, "2026-01-01")]);

      const snapshot = () => context.db("recurring_service_periods")
        .where({ tenant: context.tenantId })
        .orderBy("record_id")
        .select("record_id", "lifecycle_state", "provenance_kind", "reason_code", "updated_at");

      const held = await hold();
      expect(held.total).toBe(2);
      const after = await snapshot();
      const heldIds = after.filter((row) => row.reason_code === "ended_contract_period_held").map((row) => row.record_id);
      expect(heldIds.sort()).toEqual(
        [(await periodIn(ended)).record_id, (await periodIn(lastDay)).record_id].sort());
      for (const other of [running, advance, lineOnly, billed]) {
        expect((await rows(other)).map((row) => row.reason_code)).not.toContain("ended_contract_period_held");
      }

      expect((await hold()).total).toBe(0);
      expect(await snapshot()).toEqual(after);
    }, 180_000);

    it("holds by the day of install: a window not yet started stays due, also on a later rerun", async () => {
      const notStarted = await seed();
      expect((await hold(new Date("2026-01-31T12:00:00Z"))).total).toBe(0);
      expect((await hold(new Date("2026-02-01T12:00:00Z"))).total).toBe(0);
      expect((await periodIn(notStarted)).lifecycle_state).toBe("generated");

      const started = await seed();
      expect((await hold(new Date("2026-02-01T12:00:00Z"))).total).toBe(1);
      expect((await periodIn(started)).lifecycle_state).toBe("skipped");
    }, 180_000);

    it("the migration holds matching rows once; running it again changes nothing", async () => {
      const ended = await seed();
      const running = await seed({ end: null });
      await context.db.raw("alter table client_contracts drop column arrears_hold_through");
      const snapshot = async () => ({
        periods: await context.db("recurring_service_periods").where({ tenant: context.tenantId })
          .orderBy("record_id").select("record_id", "lifecycle_state", "reason_code", "updated_at"),
        cutoffs: await context.db("client_contracts").where({ tenant: context.tenantId })
          .orderBy("client_contract_id").select("client_contract_id", "arrears_hold_through"),
      });

      await migration.up(context.db);
      expect((await periodIn(ended)).reason_code).toBe("ended_contract_period_held");
      expect((await periodIn(running)).lifecycle_state).toBe("generated");
      const first = await snapshot();
      expect(first.cutoffs.filter((row) => row.arrears_hold_through)).toHaveLength(1);

      await migration.up(context.db);
      expect(await snapshot()).toEqual(first);
    }, 180_000);

    it("bills a contract that ends after install, even with a backdated end date and rows rebuilt later", async () => {
      const contract = await seed({ end: null });
      await hold();
      await setEndDate(contract, "2026-01-15");
      await context.db("recurring_service_periods")
        .where({ tenant: context.tenantId, record_id: (await periodIn(contract)).record_id }).del();
      await repairAndSync(contract);

      expect((await periodIn(contract)).lifecycle_state).toBe("generated");
      await generate([await selector(contract)]);
      expect(await netsByLine()).toEqual({ [contract.lineId]: 4_839 });
    }, 180_000);

    describe.each(["client", "contract"] as const)("rows that appear after install, %s cadence", (cadence) => {
      it("holds a past final period that repair or sync creates", async () => {
        const contract = await seed({ cadence });
        await context.db("recurring_service_periods")
          .where({ tenant: context.tenantId, record_id: (await periodIn(contract)).record_id }).del();
        await hold();
        expect(await periodIn(contract)).toBeUndefined();

        await repairAndSync(contract);
        expect(await periodIn(contract)).toMatchObject({
          lifecycle_state: "skipped", reason_code: "ended_contract_period_held",
        });
        await expectRefused(contract);
        expect(await getHeldEndedContractPeriods()).toMatchObject({ rows: [{ estimateCents: 4_839 }] });
      }, 180_000);

      it("holds a past final period that reactivating the line brings back", async () => {
        const contract = await seed({ cadence });
        const tenant = context.tenantId;
        const line = () => context.db("contract_lines").where({ tenant, contract_line_id: contract.lineId });
        await line().update({ is_active: false });
        await context.db.transaction((trx) =>
          retireContractLineServicePeriods(trx, tenant, contract.lineId, "2026-01-20"));
        expect(await periodIn(contract)).toBeUndefined();
        await hold();

        await line().update({ is_active: true });
        await context.db.transaction((trx) =>
          syncRecurringServicePeriodsForContract(trx, { tenant, contractId: contract.contractId, sourceRunPrefix: "on" }));
        expect(await periodIn(contract)).toMatchObject({
          lifecycle_state: "skipped", reason_code: "ended_contract_period_held",
        });
        await expectRefused(contract);
      }, 180_000);
    });

    describe.each(["client", "contract"] as const)("%s cadence", (cadence) => {
      it("stays held through schedule rebuilds, then bills once after release", async () => {
        const contract = await seed({ cadence });
        await hold();
        const held = await periodIn(contract);
        await expectRefused(contract);

        const tenant = context.tenantId;
        await context.db.transaction((trx) =>
          syncRecurringServicePeriodsForContract(trx, { tenant, contractId: contract.contractId, sourceRunPrefix: "edit" }));
        await context.db.transaction((trx) => repairAllClientCadenceServicePeriodsForTenant(trx, { tenant }));
        await context.db.transaction((trx) =>
          materializeContractCadenceServicePeriodsForContract(trx, { tenant, contractId: contract.contractId, sourceRunPrefix: "again" }));
        expect(await periodIn(contract)).toMatchObject({ record_id: held.record_id, lifecycle_state: "skipped" });

        const view = await getHeldEndedContractPeriods();
        expect(view).toMatchObject({
          canDecide: true,
          rows: [{ recordId: held.record_id, periodStart: "2026-01-01", periodEnd: "2026-01-16", estimateCents: 4_839, isLive: true }],
        });

        const inWindow = (work: Awaited<ReturnType<typeof dueWork>>) =>
          work.listed.filter((member) => String(member.invoiceWindowStart).startsWith("2026-02-01"));
        const beforeRelease = await dueWork();
        expect(inWindow(beforeRelease)).toEqual([]);
        expect(beforeRelease.gaps).toEqual([]);

        expect(await releaseHeldEndedContractPeriodAction(held.record_id)).toEqual({ released: true });
        expect(await invoices()).toHaveLength(0);
        expect(inWindow(await dueWork())).toMatchObject([{ canGenerate: true, amountCents: 4_839 }]);
        expect(await releaseHeldEndedContractPeriodAction(held.record_id)).toHaveProperty("actionError");
        await generate([await selector(contract)]);
        expect(await netsByLine()).toEqual({ [contract.lineId]: 4_839 });
        await expectRefused(contract);
        expect((await hold()).total).toBe(0);
      }, 180_000);

      it("rebuilds the part-period of a contract that is extended after the hold", async () => {
        const contract = await seed({ cadence });
        await hold();
        const held = await periodIn(contract);
        const tenant = context.tenantId;
        await context.db("client_contracts")
          .where({ tenant, client_contract_id: contract.clientContractId })
          .update({ end_date: "2026-06-30" });
        await context.db.transaction((trx) =>
          syncRecurringServicePeriodsForContract(trx, { tenant, contractId: contract.contractId, sourceRunPrefix: "extend" }));

        const rebuilt = await periodIn(contract);
        expect(rebuilt.record_id).not.toBe(held.record_id);
        expect(rebuilt).toMatchObject({ lifecycle_state: "generated", activity_window_end: null });
        await generate([await selector(contract)]);
        expect(await netsByLine()).toEqual({ [contract.lineId]: 10_000 });
      }, 180_000);

      it.each(["review list", "service periods tab"])("rebuilds a part-period released from the %s", async (route) => {
        const contract = await seed({ cadence });
        await hold();
        const held = await periodIn(contract);
        if (route === "review list") {
          expect(await releaseHeldEndedContractPeriodAction(held.record_id)).toEqual({ released: true });
        } else {
          expect(await restoreRecurringServicePeriod(held.record_id)).toHaveProperty("restoredRecord");
        }
        const released = await periodIn(contract);
        expect(released).toMatchObject({ lifecycle_state: "edited", reason_code: "ended_contract_period_released" });
        expect(await invoices()).toHaveLength(0);

        await setEndDate(contract, "2026-06-30");
        await context.db.transaction((trx) =>
          syncRecurringServicePeriodsForContract(trx, { tenant: context.tenantId, contractId: contract.contractId, sourceRunPrefix: "extend" }));
        const rebuilt = await periodIn(contract);
        expect(rebuilt.record_id).not.toBe(released.record_id);
        expect(rebuilt).toMatchObject({ lifecycle_state: "generated", activity_window_end: null });
        await generate([await selector(contract)]);
        expect(await netsByLine()).toEqual({ [contract.lineId]: 10_000 });
      }, 180_000);

      it("holds the rebuilt period again if the extension still ended before its window", async () => {
        const contract = await seed({ cadence });
        await hold();
        await setEndDate(contract, "2026-01-20");
        await context.db.transaction((trx) =>
          syncRecurringServicePeriodsForContract(trx, { tenant: context.tenantId, contractId: contract.contractId, sourceRunPrefix: "nudge" }));
        expect(await periodIn(contract)).toMatchObject({
          lifecycle_state: "skipped", reason_code: "ended_contract_period_held",
        });
        expect((await getHeldEndedContractPeriods() as any).rows).toMatchObject([{ periodEnd: "2026-01-21" }]);
      }, 180_000);
    });

    it("applies the same permission and switched-off rules to a held row on the service periods tab", async () => {
      const contract = await seed();
      await hold();
      const held = await periodIn(contract);
      try {
        deny("correct_history");
        expect(await restoreRecurringServicePeriod(held.record_id)).toHaveProperty("permissionError");
        expect(await releaseHeldEndedContractPeriodAction(held.record_id)).toHaveProperty("permissionError");
        // manage_future is not what decides a held row.
        deny("manage_future");
        await context.db("client_contracts")
          .where({ tenant: context.tenantId, client_contract_id: contract.clientContractId })
          .update({ is_active: false });
        expect(await restoreRecurringServicePeriod(held.record_id)).toHaveProperty("actionError");
        expect((await periodIn(contract)).lifecycle_state).toBe("skipped");
      } finally {
        vi.mocked(hasPermission).mockResolvedValue(true);
      }
    }, 180_000);

    it("treats a left-unbilled row the same way on the tab, and never carries its time to another invoice", async () => {
      const contract = await seed();
      await hold();
      const held = await periodIn(contract);
      expect(await claimedWindows(contract)).toEqual([]);
      await leaveHeldEndedContractPeriodUnbilledAction(held.record_id);
      expect(await claimedWindows(contract)).toEqual([]);
      try {
        deny("correct_history");
        expect(await restoreRecurringServicePeriod(held.record_id)).toHaveProperty("permissionError");
      } finally {
        vi.mocked(hasPermission).mockResolvedValue(true);
      }
      expect((await periodIn(contract)).reason_code).toBe("ended_contract_period_left_unbilled");
    }, 180_000);

    it("never bills a period that was left unbilled", async () => {
      const contract = await seed();
      await hold();
      const held = await periodIn(contract);
      expect(await leaveHeldEndedContractPeriodUnbilledAction(held.record_id)).toEqual({ leftUnbilled: true });
      expect(await releaseHeldEndedContractPeriodAction(held.record_id)).toHaveProperty("actionError");
      expect(await getHeldEndedContractPeriods()).toMatchObject({ rows: [] });
      await expectRefused(contract);
    }, 180_000);

    describe("client access scope", () => {
      /** Limits the signed-in user to the named clients with a published bundle, as Settings does. */
      async function limitUserTo(clientIds: string[]) {
        const tenant = context.tenantId;
        const actorUserId = context.userId;
        const bundle = await createAuthorizationBundle(context.db, { tenant, name: `Scope ${uuidv4()}`, actorUserId });
        await upsertBundleRule(context.db, {
          tenant, bundleId: bundle.bundleId, revisionId: bundle.revisionId, resourceType: "client", action: "read",
          templateKey: "selected_clients", config: { selectedClientIds: clientIds }, actorUserId,
        });
        await publishBundleRevision(context.db as never, { tenant, bundleId: bundle.bundleId, revisionId: bundle.revisionId, actorUserId });
        await createBundleAssignment(context.db, { tenant, bundleId: bundle.bundleId, targetType: "user", targetId: context.userId, actorUserId });
      }

      /** One held period under the test client and one under another client, which is the one returned. */
      async function twoClients() {
        const mine = await seed();
        const other = await seed();
        const otherClientId = uuidv4();
        const tenant = context.tenantId;
        await context.db("clients").insert({ tenant, client_id: otherClientId, client_name: "Hidden client" });
        await context.db("client_contracts").where({ tenant, client_contract_id: other.clientContractId }).update({ client_id: otherClientId });
        await hold();
        return { mine: await periodIn(mine), other: await periodIn(other), otherClientId };
      }

      const listed = async () => ((await getHeldEndedContractPeriods()) as { rows: { recordId: string }[] }).rows.map((row) => row.recordId);
      const recordRows = (recordId: string) =>
        context.db("recurring_service_periods")
          .where({ tenant: context.tenantId })
          .where((query) => query.where("record_id", recordId).orWhere("supersedes_record_id", recordId));

      it("shows an unrestricted user every client's held periods", async () => {
        const { mine, other } = await twoClients();
        expect((await listed()).sort()).toEqual([mine.record_id, other.record_id].sort());
        expect(await releaseHeldEndedContractPeriodAction(other.record_id)).toEqual({ released: true });
        expect(await leaveHeldEndedContractPeriodUnbilledAction(mine.record_id)).toEqual({ leftUnbilled: true });
      }, 180_000);

      it.each([
        ["release", releaseHeldEndedContractPeriodAction, { released: true }],
        ["leave unbilled", leaveHeldEndedContractPeriodUnbilledAction, { leftUnbilled: true }],
      ])("limits list and %s to the user's own clients", async (_label, action, done) => {
        const { mine, other, otherClientId } = await twoClients();
        await limitUserTo([context.clientId]);
        expect(await listed()).toEqual([mine.record_id]);

        const before = await recordRows(other.record_id);
        const refused = await action(other.record_id);
        expect(refused).toHaveProperty("actionError");
        // Answers as for any record that is not held, so it names nothing.
        expect(refused).toEqual(await action(uuidv4()));
        expect(JSON.stringify(refused)).not.toMatch(new RegExp(`Hidden client|Support|${otherClientId}`));
        expect(await recordRows(other.record_id)).toEqual(before);

        expect(await action(mine.record_id)).toEqual(done);
      }, 180_000);
    });

    it("does not release the period of a contract that is switched off", async () => {
      const contract = await seed();
      await hold();
      await context.db("client_contracts")
        .where({ tenant: context.tenantId, client_contract_id: contract.clientContractId })
        .update({ is_active: false });
      const held = await periodIn(contract);
      expect(await getHeldEndedContractPeriods()).toMatchObject({ rows: [{ isLive: false, estimateCents: null }] });
      expect(await releaseHeldEndedContractPeriodAction(held.record_id)).toHaveProperty("actionError");
      expect((await periodIn(contract)).lifecycle_state).toBe("skipped");
    }, 180_000);
  });
});
