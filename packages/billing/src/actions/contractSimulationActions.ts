"use server";

import logger from "@alga-psa/core/logger";
import type {
  ContractScenario,
  ContractDraftSimulationInput,
  ContractSimulationRefusal,
  ContractSimulationResult,
  ContractSimulationUnavailable,
  SimulationDiagnostic,
  ISO8601String,
  ScenarioAssumptionPrefill,
} from "@alga-psa/types";
import {
  TIER_FEATURES,
  assertSimulationPeriodCountWithinBounds,
  blockedSimulationResult,
  isContractSimulationRefusalError,
  simulationRefusalToDiagnostic,
  isLicensedUserType,
} from "@alga-psa/types";
import { createTenantKnex } from "@alga-psa/db";
import { withAuth } from "@alga-psa/auth/withAuth";
import { hasPermission } from "@alga-psa/auth/rbac";
import { CONTRACTS_BILLING_AREA } from "../lib/billing/billingAreaPermission";
import { assertTenantTierAccess, TierAccessError } from "@alga-psa/licensing";
import { isAuthorizationThrow, NOT_AUTHENTICATED_MESSAGE } from "@alga-psa/ui/lib/errorHandling";

function isEnterpriseBuild(): boolean {
  return (
    process.env.EDITION === "ee" ||
    process.env.NEXT_PUBLIC_EDITION === "enterprise"
  );
}

const FORBIDDEN_MESSAGE =
  "You don't have access to the contract simulator. Ask an administrator if you need it.";
const TIER_REQUIRED_MESSAGE =
  "The contract simulator isn't included in your current plan.";

function forbiddenDiagnostic(): SimulationDiagnostic {
  return simulationRefusalToDiagnostic({
    message: FORBIDDEN_MESSAGE,
    code: "CONTRACT_SIMULATOR_FORBIDDEN",
    messageKey: "msp/contracts:contractSimulator.errors.permissionDenied",
  });
}

function tierRequiredDiagnostic(): SimulationDiagnostic {
  return simulationRefusalToDiagnostic({
    message: TIER_REQUIRED_MESSAGE,
    code: "CONTRACT_SIMULATOR_TIER_REQUIRED",
    messageKey: "msp/contracts:contractSimulator.errors.tierRequired",
  });
}

/**
 * Single access guard for every simulator action: require an internal user,
 * then billing:read, then the tenant's tier (the simulator is a Pro feature).
 * Must run before the EE module loads or any database access. Returns a
 * blocking diagnostic instead of throwing: Next.js hides the message of an
 * error thrown out of a server action in production, so a thrown denial
 * reached the user as "Minified React error #441". The diagnostic text never
 * names the tenant or user. Errors other than a tier failure propagate.
 */
async function simulatorAccessDenial(
  user: Parameters<typeof hasPermission>[0],
  tenant: string,
): Promise<SimulationDiagnostic | null> {
  if (!isLicensedUserType(user.user_type)) return forbiddenDiagnostic();
  if (!(await hasPermission(user, "billing", "read", undefined, CONTRACTS_BILLING_AREA))) return forbiddenDiagnostic();
  try {
    await assertTenantTierAccess(tenant, TIER_FEATURES.CONTRACT_SIMULATOR);
  } catch (error) {
    if (error instanceof TierAccessError) return tierRequiredDiagnostic();
    throw error;
  }
  return null;
}

const UNAVAILABLE: ContractSimulationUnavailable = {
  available: false,
  reason: "not_enterprise",
};

async function loadEnterpriseSimulator(): Promise<{
  snapshotContractToScenario: any;
  simulateContractScenario: any;
  loadRecentAverageAssumptions: any;
  loadReplayAssumptions: any;
  draftContractToScenario: any;
} | null> {
  if (!isEnterpriseBuild()) return null;
  try {
    const mod = await import("@enterprise/lib/billing/simulator");
    return {
      snapshotContractToScenario: (mod as any).snapshotContractToScenario,
      simulateContractScenario: (mod as any).simulateContractScenario,
      loadRecentAverageAssumptions: (mod as any).loadRecentAverageAssumptions,
      loadReplayAssumptions: (mod as any).loadReplayAssumptions,
      draftContractToScenario: (mod as any).draftContractToScenario,
    };
  } catch (error) {
    logger.debug(
      "[billing/contractSimulationActions] enterprise simulator module not available",
      {
        error,
      },
    );
    return null;
  }
}

const UNEXPECTED_MESSAGE =
  "The simulator couldn't run because of an unexpected error. Try again; if it keeps happening, contact support.";

/** The blocking diagnostic for a failure out of a simulator operation. */
function failureDiagnostic(
  operation: string,
  error: unknown,
): SimulationDiagnostic {
  if (isContractSimulationRefusalError(error)) {
    return simulationRefusalToDiagnostic(error);
  }
  // Not something the simulator refused on purpose: keep the detail in the
  // log and give the user a sentence instead of a minified React error.
  logger.error(
    `[billing/contractSimulationActions] ${operation} failed unexpectedly`,
    { error },
  );
  return simulationRefusalToDiagnostic({
    message: UNEXPECTED_MESSAGE,
    code: "CONTRACT_SIMULATION_UNEXPECTED",
    messageKey: "msp/contracts:contractSimulator.errors.unexpected",
  });
}

/**
 * The single classifier for anything thrown after the access check. A lapsed
 * session (NOT_AUTHENTICATED) is re-thrown so the auth layer can redirect; a
 * logged-out user must never be told to ask an administrator. A permission
 * denial or tier failure becomes the same safe diagnostic the guard returns
 * (Next.js hides a thrown server-action message in production, so a thrown
 * denial reached the user as "Minified React error #441"), a coded simulator
 * refusal becomes its own diagnostic, and anything else is logged and becomes
 * the generic unexpected one. No raw error text reaches the client.
 */
type FailureContext = { userId?: string; tenant: string };

function classifyFailure(
  operation: string,
  context: FailureContext,
  error: unknown,
): SimulationDiagnostic {
  if (error instanceof TierAccessError) return tierRequiredDiagnostic();
  if (isAuthorizationThrow(error)) {
    const code = (error as { code?: unknown } | null)?.code;
    if (
      code === "NOT_AUTHENTICATED" ||
      (error instanceof Error && error.message === NOT_AUTHENTICATED_MESSAGE)
    ) {
      throw error;
    }
    logger.warn(
      `[billing/contractSimulationActions] ${operation} denied`,
      { userId: context.userId, tenant: context.tenant },
    );
    return forbiddenDiagnostic();
  }
  return failureDiagnostic(operation, error);
}

/**
 * Boundary for the operations that don't return a result (snapshot, draft
 * scenario, prefill): everything after the access check runs inside it, so a
 * failure comes back as a typed refusal the UI renders instead of a throw.
 */
async function refusalAware<T>(
  operation: string,
  context: FailureContext,
  run: () => Promise<T>,
): Promise<T | ContractSimulationRefusal> {
  try {
    return await run();
  } catch (error) {
    return { refused: true, diagnostic: classifyFailure(operation, context, error) };
  }
}

/**
 * Same boundary for a simulation run. The simulator already returns a refusal
 * as a blocking result (periods: [], an `error` diagnostic); this catches one
 * that escaped, or a horizon-bounds failure, and returns it the same way.
 */
async function runAware<T>(
  scenario: ContractScenario,
  context: FailureContext,
  run: () => Promise<T>,
): Promise<T | ContractSimulationResult> {
  try {
    return await run();
  } catch (error) {
    return blockedSimulationResult(scenario, [
      classifyFailure("simulation run", context, error),
    ]);
  }
}

/**
 * Load a live contract's full billing configuration into an in-memory
 * scenario the simulator workspace can mutate freely. EE only; CE builds
 * receive a structured feature-unavailable result.
 */
export const getContractScenarioSnapshot = withAuth(
  async (
    user,
    { tenant },
    contractId: string,
    clientContractId?: string | null,
    clientId?: string | null,
    forceProfile = false,
  ): Promise<
    ContractScenario | ContractSimulationUnavailable | ContractSimulationRefusal
  > => {
    const denial = await simulatorAccessDenial(user, tenant);
    if (denial) return { refused: true, diagnostic: denial };

    return refusalAware("snapshot", { userId: user.user_id, tenant }, async () => {
      const ee = await loadEnterpriseSimulator();
      if (!ee?.snapshotContractToScenario) return UNAVAILABLE;
      const { knex } = await createTenantKnex();
      return ee.snapshotContractToScenario(knex, tenant, {
        contractId,
        clientContractId: clientContractId ?? null,
        clientId: clientId ?? null,
        forceProfile,
      });
    });
  },
);

export const getContractDraftSimulationScenario = withAuth(
  async (
    user,
    { tenant },
    draft: ContractDraftSimulationInput,
  ): Promise<
    ContractScenario | ContractSimulationUnavailable | ContractSimulationRefusal
  > => {
    const denial = await simulatorAccessDenial(user, tenant);
    if (denial) return { refused: true, diagnostic: denial };
    return refusalAware("draft scenario", { userId: user.user_id, tenant }, async () => {
      const ee = await loadEnterpriseSimulator();
      if (!ee?.draftContractToScenario) return UNAVAILABLE;
      const { knex } = await createTenantKnex();
      return ee.draftContractToScenario(knex, tenant, draft);
    });
  },
);

/**
 * Price a scenario through the shared pure billing compute layer over its
 * horizon. Strictly read-only against the database — no billing rows are
 * created, updated, or deleted by a simulation run.
 */
export const runContractSimulation = withAuth(
  async (
    user,
    { tenant },
    scenario: ContractScenario,
  ): Promise<
    ContractSimulationResult | ContractSimulationUnavailable
  > => {
    const denial = await simulatorAccessDenial(user, tenant);
    if (denial) return blockedSimulationResult(scenario, [denial]);

    // The bounds check runs inside the boundary but still before the EE module
    // or the database is touched.
    return runAware(scenario, { userId: user.user_id, tenant }, async () => {
      assertSimulationPeriodCountWithinBounds(scenario?.horizon?.period_count);
      const ee = await loadEnterpriseSimulator();
      if (!ee?.simulateContractScenario) return UNAVAILABLE;
      const { knex } = await createTenantKnex();
      return ee.simulateContractScenario(knex, tenant, scenario) as Promise<ContractSimulationResult>;
    });
  },
);

export const getRecentContractSimulationAssumptions = withAuth(
  async (
    user,
    { tenant },
    scenario: ContractScenario,
    periodCount = 3,
  ): Promise<
    | ScenarioAssumptionPrefill
    | ContractSimulationUnavailable
    | ContractSimulationRefusal
  > => {
    const denial = await simulatorAccessDenial(user, tenant);
    if (denial) return { refused: true, diagnostic: denial };
    return refusalAware("recent-average assumptions", { userId: user.user_id, tenant }, async () => {
      assertSimulationPeriodCountWithinBounds(scenario?.horizon?.period_count);
      assertSimulationPeriodCountWithinBounds(periodCount);
      const ee = await loadEnterpriseSimulator();
      if (!ee?.loadRecentAverageAssumptions) return UNAVAILABLE;
      const { knex } = await createTenantKnex();
      return ee.loadRecentAverageAssumptions(knex, tenant, scenario, periodCount);
    });
  },
);

export const getContractSimulationReplayAssumptions = withAuth(
  async (
    user,
    { tenant },
    scenario: ContractScenario,
    startDate: ISO8601String,
    endDateExclusive: ISO8601String,
  ): Promise<
    | ScenarioAssumptionPrefill
    | ContractSimulationUnavailable
    | ContractSimulationRefusal
  > => {
    const denial = await simulatorAccessDenial(user, tenant);
    if (denial) return { refused: true, diagnostic: denial };
    return refusalAware("replay assumptions", { userId: user.user_id, tenant }, async () => {
      assertSimulationPeriodCountWithinBounds(scenario?.horizon?.period_count);
      const ee = await loadEnterpriseSimulator();
      if (!ee?.loadReplayAssumptions) return UNAVAILABLE;
      const { knex } = await createTenantKnex();
      return ee.loadReplayAssumptions(knex, tenant, scenario, startDate, endDateExclusive);
    });
  },
);
