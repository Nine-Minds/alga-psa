import { beforeEach, describe, expect, it, vi } from "vitest";
import { CodedError } from "@alga-psa/ui/lib/errorHandling";
import { ContractSimulationBoundsError, MAX_SIMULATION_PERIODS } from "@alga-psa/types";
import { TierAccessError } from "@alga-psa/licensing";

const simulator = vi.hoisted(() => ({
  snapshotContractToScenario: vi.fn(),
  simulateContractScenario: vi.fn(),
  loadRecentAverageAssumptions: vi.fn(),
  loadReplayAssumptions: vi.fn(),
  draftContractToScenario: vi.fn(),
}));

vi.mock("@enterprise/lib/billing/simulator", () => simulator);
const log = vi.hoisted(() => ({ error: vi.fn(), debug: vi.fn(), warn: vi.fn(), info: vi.fn() }));
vi.mock("@alga-psa/core/logger", () => ({ default: log }));
const guards = vi.hoisted(() => {
  process.env.EDITION = "ee"; // @alga-psa/core/features reads the edition at import
  return {
    hasPermission: vi.fn(async (..._args: unknown[]) => true),
    resolveTenantTier: vi.fn(async (_tenant: string) => "pro"),
    createTenantKnex: vi.fn(async () => ({ knex: {} })),
    tenantDb: vi.fn(),
    currentUser: { user_id: "u", user_type: "internal" as string } as any,
  };
});
vi.mock("@alga-psa/db", () => ({
  createTenantKnex: guards.createTenantKnex,
  tenantDb: guards.tenantDb,
}));
vi.mock("@alga-psa/auth/rbac", () => ({ hasPermission: guards.hasPermission }));
// Run the real shared tier policy; only the tenant-tier lookup is stubbed.
vi.mock("@alga-psa/licensing/lib/tenant-tier", () => ({
  resolveTenantTier: guards.resolveTenantTier,
}));
vi.mock("@alga-psa/licensing", async () => ({
  ...(await vi.importActual<any>("@alga-psa/licensing")),
}));
vi.mock("@alga-psa/auth/withAuth", async () => {
  const { CodedError: Coded } = await import("@alga-psa/ui/lib/errorHandling");
  return {
    withAuth:
      (fn: (...args: any[]) => unknown) =>
      async (...args: unknown[]) => {
        // Mirrors withAuth: no session rejects before the action body runs.
        if (!guards.currentUser) throw new Coded("user is not logged in", "NOT_AUTHENTICATED");
        return fn(guards.currentUser, { tenant: "t" }, ...args);
      },
  };
});

const refusal = () =>
  new CodedError(
    '"Magic" on contract line "Support" has the configuration type "Mystery".',
    "CONTRACT_SIMULATION_UNSUPPORTED_SERVICE_CONFIGURATION",
    "msp/contracts:contractSimulator.errors.unsupportedServiceConfiguration",
    { serviceName: "Magic", lineName: "Support", configurationType: "Mystery" },
  );

const scenario = {
  scenario_id: "s1",
  currency_code: "USD",
  horizon: { start_date: "2026-07-01T00:00:00Z", period_count: 2 },
  lines: [],
} as any;

describe("contractSimulationActions refusals", () => {
  beforeEach(() => {
    process.env.EDITION = "ee";
    Object.values(simulator).forEach((fn) => fn.mockReset());
    guards.hasPermission.mockReset().mockResolvedValue(true);
    guards.resolveTenantTier.mockReset().mockResolvedValue("pro");
    guards.createTenantKnex.mockClear();
    guards.tenantDb.mockReset();
    guards.currentUser = { user_id: "u", user_type: "internal" };
  });

  it("resolves with a blocking result, not a rejection, when a coded refusal escapes a run", async () => {
    simulator.simulateContractScenario.mockRejectedValue(refusal());
    const { runContractSimulation } = await import("./contractSimulationActions");
    const result: any = await (runContractSimulation as any)(scenario);
    expect(result.periods).toEqual([]);
    expect(result.diagnostics).toEqual([
      expect.objectContaining({
        severity: "error",
        code: "CONTRACT_SIMULATION_UNSUPPORTED_SERVICE_CONFIGURATION",
        service_name: "Magic",
        line_name: "Support",
        configuration_type: "Mystery",
      }),
    ]);
  });

  it("resolves with a typed refusal for snapshot, draft and prefill actions", async () => {
    const actions: any = await import("./contractSimulationActions");
    simulator.snapshotContractToScenario.mockRejectedValue(refusal());
    simulator.draftContractToScenario.mockRejectedValue(refusal());
    simulator.loadRecentAverageAssumptions.mockRejectedValue(refusal());
    simulator.loadReplayAssumptions.mockRejectedValue(refusal());
    const outcomes = [
      await actions.getContractScenarioSnapshot("c1"),
      await actions.getContractDraftSimulationScenario({}),
      await actions.getRecentContractSimulationAssumptions(scenario),
      await actions.getContractSimulationReplayAssumptions(scenario, "a", "b"),
    ];
    for (const outcome of outcomes) {
      expect(outcome).toMatchObject({
        refused: true,
        diagnostic: { severity: "error", code: "CONTRACT_SIMULATION_UNSUPPORTED_SERVICE_CONFIGURATION" },
      });
    }
  });

  it("returns a generic blocking result for an unexpected error instead of rejecting", async () => {
    simulator.simulateContractScenario.mockRejectedValue(new Error("db exploded"));
    const { runContractSimulation } = await import("./contractSimulationActions");
    const result: any = await (runContractSimulation as any)(scenario);
    expect(result.periods).toEqual([]);
    expect(result.diagnostics[0]).toMatchObject({
      severity: "error",
      code: "CONTRACT_SIMULATION_UNEXPECTED",
      message_key: "msp/contracts:contractSimulator.errors.unexpected",
    });
    expect(result.diagnostics[0].message).not.toMatch(/db exploded/);
  });
});

const actionCalls: Array<[string, (a: any) => Promise<unknown>]> = [
  ["getContractScenarioSnapshot", (a) => a.getContractScenarioSnapshot("c1")],
  ["getContractDraftSimulationScenario", (a) => a.getContractDraftSimulationScenario({})],
  ["runContractSimulation", (a) => a.runContractSimulation(scenario)],
  ["getRecentContractSimulationAssumptions", (a) => a.getRecentContractSimulationAssumptions(scenario)],
  ["getContractSimulationReplayAssumptions", (a) => a.getContractSimulationReplayAssumptions(scenario, "a", "b")],
];

describe("contractSimulationActions access guard", () => {
  beforeEach(() => {
    process.env.EDITION = "ee";
    Object.values(simulator).forEach((fn) => fn.mockReset());
    guards.hasPermission.mockReset().mockResolvedValue(true);
    guards.resolveTenantTier.mockReset().mockResolvedValue("pro");
    guards.createTenantKnex.mockClear();
    guards.tenantDb.mockReset();
    guards.currentUser = { user_id: "u", user_type: "internal" };
  });

  const expectDenial = (name: string, outcome: any, code: string, key: string) => {
    const diagnostic = name === "runContractSimulation" ? outcome.diagnostics?.[0] : outcome.diagnostic;
    if (name === "runContractSimulation") {
      expect(outcome.periods).toEqual([]);
    } else {
      expect(outcome.refused).toBe(true);
    }
    expect(diagnostic).toMatchObject({
      severity: "error",
      code,
      message_key: `msp/contracts:contractSimulator.errors.${key}`,
    });
    expect(diagnostic.message).not.toMatch(/tenant|user_id|portal-/i);
  };
  const expectNoAccess = () => {
    expect(guards.createTenantKnex).not.toHaveBeenCalled();
    Object.values(simulator).forEach((fn) => expect(fn).not.toHaveBeenCalled());
  };

  it.each(actionCalls)("%s returns a tier-required denial below Pro without loading the simulator or the database", async (name, call) => {
    guards.resolveTenantTier.mockResolvedValue("solo");
    const actions = await import("./contractSimulationActions");
    expectDenial(name, await call(actions), "CONTRACT_SIMULATOR_TIER_REQUIRED", "tierRequired");
    expectNoAccess();
  });

  it.each(actionCalls)("%s denies a user without billing:read before checking the tier", async (name, call) => {
    guards.hasPermission.mockResolvedValue(false);
    const actions = await import("./contractSimulationActions");
    expectDenial(name, await call(actions), "CONTRACT_SIMULATOR_FORBIDDEN", "permissionDenied");
    expect(guards.resolveTenantTier).not.toHaveBeenCalled();
    expectNoAccess();
  });

  it.each(["Client Admin", "Finance"]) (
    "%s portal principal with billing:read is denied before simulator or database access",
    async (roleName) => {
      guards.currentUser = { user_id: `portal-${roleName}`, user_type: "client", roleName };
      const actions = await import("./contractSimulationActions");

      for (const [name, call] of actionCalls) {
        expectDenial(name, await call(actions), "CONTRACT_SIMULATOR_FORBIDDEN", "permissionDenied");
      }

      expect(guards.hasPermission).not.toHaveBeenCalled();
      expect(guards.resolveTenantTier).not.toHaveBeenCalled();
      expectNoAccess();
    },
  );

  it("denies in CE too without reporting not_enterprise to an unpermitted user", async () => {
    process.env.EDITION = "ce";
    delete process.env.NEXT_PUBLIC_EDITION;
    guards.currentUser = { user_id: "portal", user_type: "client" };
    const { getContractScenarioSnapshot } = await import("./contractSimulationActions");
    expect(await (getContractScenarioSnapshot as any)("c1")).toMatchObject({
      refused: true,
      diagnostic: { code: "CONTRACT_SIMULATOR_FORBIDDEN" },
    });
  });

  it.each(actionCalls)("%s rethrows a non-tier error from the tier check", async (_name, call) => {
    guards.resolveTenantTier.mockRejectedValue(new Error("tier lookup exploded"));
    const actions = await import("./contractSimulationActions");
    await expect(call(actions)).rejects.toThrow(/tier lookup exploded/);
    expectNoAccess();
  });

  it.each(actionCalls)("%s lets an authorized user reach the simulator", async (name, call) => {
    simulator.snapshotContractToScenario.mockResolvedValue({ scenario_id: "ok" });
    simulator.draftContractToScenario.mockResolvedValue({ scenario_id: "ok" });
    simulator.simulateContractScenario.mockResolvedValue({ periods: [] });
    simulator.loadRecentAverageAssumptions.mockResolvedValue({ ok: 1 });
    simulator.loadReplayAssumptions.mockResolvedValue({ ok: 1 });
    const actions = await import("./contractSimulationActions");
    const outcome: any = await call(actions);
    expect(outcome.refused).toBeUndefined();
    expect(Object.values(simulator).some((fn) => fn.mock.calls.length > 0)).toBe(true);
    expect(name).toBeTruthy();
  });

  it("keeps NOT_AUTHENTICATED thrown from inside the simulator", async () => {
    simulator.snapshotContractToScenario.mockRejectedValue(
      new CodedError("user is not logged in", "NOT_AUTHENTICATED"),
    );
    const { getContractScenarioSnapshot } = await import("./contractSimulationActions");
    await expect((getContractScenarioSnapshot as any)("c1")).rejects.toThrow(/not logged in/);
  });

  it("maps a permission error raised inside the simulator to the forbidden diagnostic without its raw text", async () => {
    simulator.snapshotContractToScenario.mockRejectedValue(
      new Error("Permission denied: Cannot read secret_table for tenant abc"),
    );
    simulator.simulateContractScenario.mockRejectedValue(new TierAccessError("contract_simulator" as any, "pro" as any, "solo" as any));
    const actions: any = await import("./contractSimulationActions");
    const snap = await actions.getContractScenarioSnapshot("c1");
    expect(snap).toMatchObject({ refused: true, diagnostic: { code: "CONTRACT_SIMULATOR_FORBIDDEN" } });
    expect(JSON.stringify(snap)).not.toMatch(/secret_table|abc/);
    const run = await actions.runContractSimulation(scenario);
    expect(run.diagnostics[0]).toMatchObject({ code: "CONTRACT_SIMULATOR_TIER_REQUIRED" });
  });

  it.each(actionCalls)("%s still rejects with NOT_AUTHENTICATED when logged out", async (_name, call) => {
    guards.currentUser = null;
    const actions = await import("./contractSimulationActions");
    await expect(call(actions)).rejects.toMatchObject({ code: "NOT_AUTHENTICATED" });
    expect(guards.hasPermission).not.toHaveBeenCalled();
    expectNoAccess();
  });

  it("maps a permission error raised inside prefill and replay to the forbidden diagnostic and logs it as a warning", async () => {
    log.warn.mockClear();
    log.error.mockClear();
    const raw = new Error("Permission denied: Cannot read invoices for client 9f2c");
    simulator.loadRecentAverageAssumptions.mockRejectedValue(raw);
    simulator.loadReplayAssumptions.mockRejectedValue(raw);
    simulator.simulateContractScenario.mockRejectedValue(raw);
    const actions: any = await import("./contractSimulationActions");
    const outcomes = [
      await actions.getRecentContractSimulationAssumptions(scenario),
      await actions.getContractSimulationReplayAssumptions(scenario, "a", "b"),
    ];
    for (const outcome of outcomes) {
      expect(outcome).toMatchObject({
        refused: true,
        diagnostic: {
          code: "CONTRACT_SIMULATOR_FORBIDDEN",
          message_key: "msp/contracts:contractSimulator.errors.permissionDenied",
        },
      });
    }
    const run = await actions.runContractSimulation(scenario);
    expect(run.diagnostics[0]).toMatchObject({ code: "CONTRACT_SIMULATOR_FORBIDDEN" });
    expect(JSON.stringify([...outcomes, run])).not.toMatch(/invoices|9f2c/);
    expect(log.warn).toHaveBeenCalledWith(
      expect.stringContaining("replay assumptions denied"),
      { userId: "u", tenant: "t" },
    );
    expect(log.error).not.toHaveBeenCalled();
  });

  it("keeps an unexpected error redacted on every non-run action", async () => {
    const boom = new Error("relation \"secret_table\" does not exist");
    simulator.snapshotContractToScenario.mockRejectedValue(boom);
    simulator.draftContractToScenario.mockRejectedValue(boom);
    simulator.loadRecentAverageAssumptions.mockRejectedValue(boom);
    simulator.loadReplayAssumptions.mockRejectedValue(boom);
    const actions: any = await import("./contractSimulationActions");
    const outcomes = [
      await actions.getContractScenarioSnapshot("c1"),
      await actions.getContractDraftSimulationScenario({}),
      await actions.getRecentContractSimulationAssumptions(scenario),
      await actions.getContractSimulationReplayAssumptions(scenario, "a", "b"),
    ];
    for (const outcome of outcomes) {
      expect(outcome).toMatchObject({
        refused: true,
        diagnostic: { code: "CONTRACT_SIMULATION_UNEXPECTED" },
      });
    }
    expect(JSON.stringify(outcomes)).not.toMatch(/secret_table/);
  });

  it("rejects portal replay assumptions carrying another client's scenario before protected reads", async () => {
    guards.currentUser = { user_id: "portal-finance", user_type: "client" };
    const actions: any = await import("./contractSimulationActions");
    const foreignScenario = {
      ...scenario,
      client_binding: { kind: "client", client_id: "another-client", client_name: "Another Client" },
    };

    await expect(actions.getContractSimulationReplayAssumptions(foreignScenario, "2026-01-01", "2026-02-01"))
      .resolves.toMatchObject({ refused: true, diagnostic: { code: "CONTRACT_SIMULATOR_FORBIDDEN" } });
    expect(guards.createTenantKnex).not.toHaveBeenCalled();
    expect(simulator.loadReplayAssumptions).not.toHaveBeenCalled();
  });

  it("lets a Pro tenant through", async () => {
    simulator.simulateContractScenario.mockResolvedValue({ periods: [] });
    const { runContractSimulation } = await import("./contractSimulationActions");
    await expect((runContractSimulation as any)(scenario)).resolves.toEqual({ periods: [] });
    expect(guards.resolveTenantTier).toHaveBeenCalledWith("t");
  });

  it("still returns not_enterprise in CE", async () => {
    process.env.EDITION = "ce";
    delete process.env.NEXT_PUBLIC_EDITION;
    const { runContractSimulation } = await import("./contractSimulationActions");
    await expect((runContractSimulation as any)(scenario)).resolves.toEqual({
      available: false,
      reason: "not_enterprise",
    });
  });
});

describe("contractSimulationActions horizon bounds", () => {
  const withCount = (period_count: number) => ({
    ...scenario,
    horizon: { ...scenario.horizon, period_count },
  });

  beforeEach(() => {
    process.env.EDITION = "ee";
    Object.values(simulator).forEach((fn) => fn.mockReset());
    // An authorized caller, so these cases reach the bounds check rather than
    // the access guard (and don't depend on what earlier blocks left behind).
    guards.hasPermission.mockReset().mockResolvedValue(true);
    guards.resolveTenantTier.mockReset().mockResolvedValue("pro");
    guards.createTenantKnex.mockClear();
    guards.currentUser = { user_id: "u", user_type: "internal" };
  });

  const horizonRefusal = {
    severity: "error",
    code: "CONTRACT_SIMULATION_HORIZON_TOO_LONG",
    message_key: "msp/contracts:contractSimulator.errors.horizonTooLong",
    message_params: { maxPeriods: MAX_SIMULATION_PERIODS },
  };

  it.each([MAX_SIMULATION_PERIODS + 1, 100000])("refuses %i periods before the EE module or database is touched", async (count) => {
    const actions: any = await import("./contractSimulationActions");
    const run = await actions.runContractSimulation(withCount(count));
    expect(run.periods).toEqual([]);
    expect(run.diagnostics[0]).toMatchObject(horizonRefusal);
    for (const outcome of [
      await actions.getRecentContractSimulationAssumptions(withCount(count)),
      await actions.getContractSimulationReplayAssumptions(withCount(count), "a", "b"),
      await actions.getRecentContractSimulationAssumptions(scenario, count),
    ]) {
      expect(outcome).toMatchObject({ refused: true, diagnostic: horizonRefusal });
    }
    expect(guards.createTenantKnex).not.toHaveBeenCalled();
    Object.values(simulator).forEach((fn) => expect(fn).not.toHaveBeenCalled());
  });

  it.each(["100000", 2.5, Number.NaN, undefined])("refuses a non-integer period_count (%s) at the action boundary", async (count) => {
    const actions: any = await import("./contractSimulationActions");
    const run = await actions.runContractSimulation(withCount(count as any));
    expect(run.diagnostics[0]).toMatchObject({ code: "CONTRACT_SIMULATION_HORIZON_TOO_LONG" });
    expect(guards.createTenantKnex).not.toHaveBeenCalled();
    Object.values(simulator).forEach((fn) => expect(fn).not.toHaveBeenCalled());
  });

  it("keeps ContractSimulationBoundsError a coded refusal", () => {
    const error = new ContractSimulationBoundsError(MAX_SIMULATION_PERIODS + 1);
    expect(error).toMatchObject({
      code: "CONTRACT_SIMULATION_HORIZON_TOO_LONG",
      messageKey: "msp/contracts:contractSimulator.errors.horizonTooLong",
    });
  });

  it("accepts MAX_SIMULATION_PERIODS itself", async () => {
    simulator.simulateContractScenario.mockResolvedValue({ periods: [] });
    const { runContractSimulation } = await import("./contractSimulationActions");
    await expect((runContractSimulation as any)(withCount(MAX_SIMULATION_PERIODS))).resolves.toEqual({ periods: [] });
  });
});
