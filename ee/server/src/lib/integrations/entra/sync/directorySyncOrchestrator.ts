import type { Knex } from 'knex';
import logger from '@alga-psa/core/logger';
import type { EntraDirectorySnapshot } from '../snapshot/types';
import { normalizeEntraId } from '../ownership/criteria';
import { normalizeEntitlementMembershipMode } from './clientPortalEntitlementResolution';
import {
  DEFAULT_ENTRA_MAX_SNAPSHOT_AGE_MS,
  type EntraContactLinkGuardError,
  type EntraContactLinkGuardErrorCode,
  type EntraExpectedSiblingMapping,
  areExpectedSiblingMappingsEqual,
  buildExpectedSiblingMappings,
  doesStaleErrorRequireFreshSnapshot,
  isEntraStaleTransitionError,
} from './transitionCommitGuards';
import {
  type DrainPendingEntraTransitionEffectsResult,
  type EntraTransitionEffectRegistry,
  drainAllPendingEntraTransitionEffectsWithDb,
} from './transitionEffectsLedger';
import {
  type EntraDirectorySyncPlan,
  type LoadedManagedDirectorySyncContext,
  loadManagedDirectorySyncContextWithDb,
  planDirectorySyncTransitions,
  reconcilePlannedDirectoryConflictsWithDb,
} from './syncPlanner';
import {
  type DirectoryClientTransferContribution,
  clearResolvedExcludedDiscrepanciesForPlanWithDb,
  reconcilePlannedDirectoryTransfersWithDb,
} from './contactLifecycleTransitions';
import { executeEntraSync, type ExecuteEntraSyncResult } from './syncEngine';

export const DEFAULT_MAX_ENTRA_STALE_REEVALUATIONS = 3;

export class EntraStaleDirectorySyncExhaustedError extends Error {
  public readonly code = 'STALE_REEVALUATION_EXHAUSTED' as const;
  public readonly retryable = true as const;
  public readonly attempts: number;
  public readonly lastStaleErrorCode: EntraContactLinkGuardErrorCode;
  public readonly encounteredCodes: readonly EntraContactLinkGuardErrorCode[];
  public readonly lastError: EntraContactLinkGuardError;

  constructor(params: {
    managedTenantId: string;
    attempts: number;
    encounteredCodes: readonly EntraContactLinkGuardErrorCode[];
    lastError: EntraContactLinkGuardError;
  }) {
    super(
      `Entra directory sync for managed tenant ${params.managedTenantId} exhausted ${params.attempts} stale-worker re-evaluation attempt(s); last guard error: ${params.lastError.code} (${params.lastError.message}).`
    );
    this.name = 'EntraStaleDirectorySyncExhaustedError';
    this.attempts = params.attempts;
    this.lastStaleErrorCode = params.lastError.code;
    this.encounteredCodes = [...params.encounteredCodes];
    this.lastError = params.lastError;
  }
}

export function isEntraStaleDirectorySyncExhaustedError(
  error: unknown
): error is EntraStaleDirectorySyncExhaustedError {
  return (
    error instanceof Error &&
    (error as { name?: string }).name === 'EntraStaleDirectorySyncExhaustedError' &&
    (error as { code?: unknown }).code === 'STALE_REEVALUATION_EXHAUSTED'
  );
}

export interface ExecuteManagedDirectorySyncWithReevaluationInput<TResult> {
  readonly tenantId: string;
  readonly managedTenantId: string;
  readonly dryRun?: boolean;
  /**
   * Maximum number of re-evaluations after an initial stale commit error.
   * Defaults to `3` (up to 4 total attempts).
   */
  readonly maxReevaluations?: number;
  readonly loadContext: (attempt: number) => Promise<LoadedManagedDirectorySyncContext | null>;
  readonly collectSnapshot: (
    context: LoadedManagedDirectorySyncContext,
    attempt: number,
    reason: 'initial' | 'stale_reevaluation'
  ) => Promise<EntraDirectorySnapshot>;
  readonly drainPendingEffects?: (
    stage: 'before_plan' | 'after_apply',
    attempt: number
  ) => Promise<DrainPendingEntraTransitionEffectsResult | null>;
  readonly applyPlan: (
    context: LoadedManagedDirectorySyncContext,
    plan: EntraDirectorySyncPlan,
    attempt: number
  ) => Promise<TResult>;
  readonly onStaleReevaluation?: (info: {
    attempt: number;
    error: EntraContactLinkGuardError;
    refreshSnapshot: boolean;
  }) => void;
}

export interface ExecuteManagedDirectorySyncWithReevaluationOutput<TResult> {
  readonly context: LoadedManagedDirectorySyncContext | null;
  readonly plan: EntraDirectorySyncPlan | null;
  readonly result: TResult | null;
  readonly attempts: number;
  readonly reevaluations: number;
  readonly staleErrorCodesEncountered: EntraContactLinkGuardErrorCode[];
  readonly preDrainResult: DrainPendingEntraTransitionEffectsResult | null;
  readonly postDrainResult: DrainPendingEntraTransitionEffectsResult | null;
}

/**
 * Reusable directory-sync apply / stale-worker re-evaluation orchestrator (F024, F031).
 *
 * Guarantees no last-writer-win overwrites:
 *   1. When `!dryRun`, drains pending cross-boundary transition effects before
 *      planning so failed transitions recover and promote `pending_reconciliation`
 *      links automatically.
 *   2. Plans from one coherent directory snapshot and all live active sibling mappings.
 *   3. If any commit guard rejects the plan with a stale-worker error
 *      (`STALE_SIBLING_MAPPINGS`, `STALE_MAPPING_REVISION`, `STALE_SNAPSHOT`,
 *      `PRIOR_OWNER_MISMATCH`, `INACTIVE_MAPPING`, `FOREIGN_OWNER`), reloads live
 *      directory context (and collects a fresh snapshot whenever the stale error
 *      or sibling set change requires one), re-runs `planDirectorySyncTransitions`,
 *      and retries up to `maxReevaluations`.
 *   4. Surfaces an explicit retryable `EntraStaleDirectorySyncExhaustedError` if
 *      bounded attempts are exhausted.
 *   5. When `!dryRun`, drains any newly persisted effects after apply completes.
 *      When `dryRun: true`, performs strictly zero writes and zero drainage.
 */
export async function executeManagedDirectorySyncWithReevaluation<TResult>(
  input: ExecuteManagedDirectorySyncWithReevaluationInput<TResult>
): Promise<ExecuteManagedDirectorySyncWithReevaluationOutput<TResult>> {
  const dryRun = Boolean(input.dryRun);
  const maxReevaluations = Math.max(
    0,
    input.maxReevaluations ?? DEFAULT_MAX_ENTRA_STALE_REEVALUATIONS
  );

  const staleErrorCodesEncountered: EntraContactLinkGuardErrorCode[] = [];
  let cachedSnapshot: EntraDirectorySnapshot | null = null;
  let previousSiblingVector: EntraExpectedSiblingMapping[] | null = null;
  let needFreshSnapshot = true;
  let preDrainResult: DrainPendingEntraTransitionEffectsResult | null = null;

  for (let attempt = 0; attempt <= maxReevaluations; attempt += 1) {
    if (!dryRun && input.drainPendingEffects) {
      preDrainResult = await input.drainPendingEffects('before_plan', attempt);
    }

    const context = await input.loadContext(attempt);
    if (!context) {
      return {
        context: null,
        plan: null,
        result: null,
        attempts: attempt + 1,
        reevaluations: attempt,
        staleErrorCodesEncountered,
        preDrainResult,
        postDrainResult: null,
      };
    }

    const currentSiblingVector = buildExpectedSiblingMappings(context.mappings);
    if (
      previousSiblingVector !== null &&
      !areExpectedSiblingMappingsEqual(previousSiblingVector, currentSiblingVector)
    ) {
      needFreshSnapshot = true;
    }

    if (cachedSnapshot === null || needFreshSnapshot) {
      cachedSnapshot = await input.collectSnapshot(
        context,
        attempt,
        attempt === 0 ? 'initial' : 'stale_reevaluation'
      );
      needFreshSnapshot = false;
    }
    previousSiblingVector = currentSiblingVector;

    const plan = planDirectorySyncTransitions({
      tenantId: context.tenantId,
      managedTenantId: context.managedTenantId,
      entraTenantId: context.entraTenantId,
      snapshot: cachedSnapshot,
      mappings: context.mappings,
      effectiveFilterConfig: context.effectiveFilterConfig,
      priorLinks: context.priorLinks,
      openConflictObjectIds: context.openConflictObjectIds,
    });

    try {
      const result = await input.applyPlan(context, plan, attempt);
      const postDrainResult =
        !dryRun && input.drainPendingEffects
          ? await input.drainPendingEffects('after_apply', attempt)
          : null;

      return {
        context,
        plan,
        result,
        attempts: attempt + 1,
        reevaluations: attempt,
        staleErrorCodesEncountered,
        preDrainResult,
        postDrainResult,
      };
    } catch (error) {
      if (!dryRun && isEntraStaleTransitionError(error)) {
        staleErrorCodesEncountered.push(error.code);
        if (attempt >= maxReevaluations) {
          if (input.drainPendingEffects) {
            try {
              await input.drainPendingEffects('after_apply', attempt);
            } catch (drainError) {
              logger.warn(
                'Best-effort post-apply Entra transition effect drain failed after stale re-evaluation exhaustion',
                {
                  tenantId: input.tenantId,
                  managedTenantId: input.managedTenantId,
                  attempt,
                  error: drainError instanceof Error ? drainError.message : String(drainError),
                }
              );
            }
          }
          throw new EntraStaleDirectorySyncExhaustedError({
            managedTenantId: context.managedTenantId,
            attempts: attempt + 1,
            encounteredCodes: staleErrorCodesEncountered,
            lastError: error,
          });
        }

        const refreshSnapshot = doesStaleErrorRequireFreshSnapshot(error);
        if (refreshSnapshot) {
          needFreshSnapshot = true;
        }
        input.onStaleReevaluation?.({
          attempt: attempt + 1,
          error,
          refreshSnapshot,
        });
        continue;
      }

      if (!dryRun && input.drainPendingEffects) {
        try {
          await input.drainPendingEffects('after_apply', attempt);
        } catch (drainError) {
          logger.warn(
            'Best-effort post-apply Entra transition effect drain failed after applyPlan error',
            {
              tenantId: input.tenantId,
              managedTenantId: input.managedTenantId,
              attempt,
              error: drainError instanceof Error ? drainError.message : String(drainError),
            }
          );
        }
      }

      throw error;
    }
  }

  throw new Error(
    `Unexpected exit from Entra directory sync re-evaluation loop for managed tenant ${input.managedTenantId}.`
  );
}

export interface RunManagedDirectorySyncWithDbInput {
  readonly tenantId: string;
  readonly managedTenantId: string;
  readonly targetClientId?: string | null;
  readonly dryRun?: boolean;
  readonly syncRunId?: string | null;
  readonly maxReevaluations?: number;
  readonly maxSnapshotAgeMs?: number | null;
  readonly nowMs?: number;
  readonly effectRegistry?: EntraTransitionEffectRegistry;
  readonly ignoreDrainBackoff?: boolean;
  readonly inProgressLeaseMs?: number;
  /**
   * Optional initial sibling mapping override (e.g., to exercise or enforce
   * caller-supplied revisions on attempt 0). Re-evaluations on attempt >= 1
   * always use the freshly reloaded live mappings from PostgreSQL.
   */
  readonly initialExpectedSiblingMappings?: readonly EntraExpectedSiblingMapping[];
  readonly collectSnapshot: (
    context: LoadedManagedDirectorySyncContext,
    attempt: number,
    reason: 'initial' | 'stale_reevaluation'
  ) => Promise<EntraDirectorySnapshot>;
  readonly onStaleReevaluation?: (info: {
    attempt: number;
    error: EntraContactLinkGuardError;
    refreshSnapshot: boolean;
  }) => void;
}

export interface RunManagedDirectorySyncWithDbResult {
  readonly transferContributionsByClientId: Record<string, DirectoryClientTransferContribution>;
  readonly clientResultsById: Record<string, ExecuteEntraSyncResult>;
}

/**
 * Convenience DB-backed directory sync runner using `executeManagedDirectorySyncWithReevaluation`
 * for server-side callers and PostgreSQL integration tests (T011).
 */
export async function runManagedDirectorySyncWithDb(
  knex: Knex,
  input: RunManagedDirectorySyncWithDbInput
): Promise<ExecuteManagedDirectorySyncWithReevaluationOutput<RunManagedDirectorySyncWithDbResult>> {
  const dryRun = Boolean(input.dryRun);
  const targetClientId =
    typeof input.targetClientId === 'string' && input.targetClientId.trim().length > 0
      ? input.targetClientId.trim()
      : null;
  const maxSnapshotAgeMs =
    input.maxSnapshotAgeMs !== undefined
      ? input.maxSnapshotAgeMs
      : DEFAULT_ENTRA_MAX_SNAPSHOT_AGE_MS;

  return executeManagedDirectorySyncWithReevaluation<RunManagedDirectorySyncWithDbResult>({
    tenantId: input.tenantId,
    managedTenantId: input.managedTenantId,
    dryRun,
    maxReevaluations: input.maxReevaluations,
    loadContext: async () =>
      loadManagedDirectorySyncContextWithDb(knex, {
        tenantId: input.tenantId,
        managedTenantId: input.managedTenantId,
      }),
    collectSnapshot: input.collectSnapshot,
    drainPendingEffects: async () =>
      drainAllPendingEntraTransitionEffectsWithDb(knex, {
        tenantId: input.tenantId,
        managedTenantId: input.managedTenantId,
        registry: input.effectRegistry,
        ignoreBackoff: input.ignoreDrainBackoff,
        inProgressLeaseMs: input.inProgressLeaseMs,
        nowMs: input.nowMs,
      }),
    onStaleReevaluation: input.onStaleReevaluation,
    applyPlan: async (context, plan, attempt) => {
      const expectedSiblingMappings =
        attempt === 0 && input.initialExpectedSiblingMappings
          ? buildExpectedSiblingMappings(input.initialExpectedSiblingMappings)
          : plan.expectedSiblingMappings;

      const mappingRevisionByClientId: Record<string, number> = {};
      for (const mapping of expectedSiblingMappings) {
        mappingRevisionByClientId[mapping.clientId] = mapping.revision;
      }

      let transferContributionsByClientId: Record<string, DirectoryClientTransferContribution> = {};
      if (!dryRun) {
        await reconcilePlannedDirectoryConflictsWithDb(knex, plan, { dryRun: false });
        const transferOutcome = await reconcilePlannedDirectoryTransfersWithDb(knex, plan, {
          dryRun: false,
          targetClientId,
          fieldSyncConfig: context.fieldSyncConfig,
          syncRunId: input.syncRunId ?? null,
          mappingRevisionByClientId,
          expectedSiblingMappings,
          maxSnapshotAgeMs,
          nowMs: input.nowMs,
          effectRegistry: input.effectRegistry,
          throwOnStaleTransitionError: true,
        });
        transferContributionsByClientId = transferOutcome.contributionsByClientId;
        await clearResolvedExcludedDiscrepanciesForPlanWithDb(knex, plan, {
          dryRun: false,
          targetClientId,
        });
      }

      const targetSlices = targetClientId
        ? plan.clientSlices.filter((slice) => slice.mapping.clientId === targetClientId)
        : plan.clientSlices;
      const dryRunDirectoryClientIds = dryRun
        ? targetSlices.map((slice) => slice.mapping.clientId)
        : undefined;

      const clientResultsById: Record<string, ExecuteEntraSyncResult> = {};
      for (const slice of targetSlices) {
        const userTransitions = slice.transitions.filter(
          (t) => t.kind === 'join' || t.kind === 'same_owner'
        );
        const sliceProvisioningMode =
          slice.mapping.clientPortalEntraProvisioningMode ?? 'disabled';
        const sliceEntitlementGroupId = slice.mapping.clientPortalEntitlementGroupId ?? null;
        const sliceEntitlementMode = normalizeEntitlementMembershipMode(
          slice.mapping.clientPortalEntitlementMembershipMode
        );
        const knownEntitlementMembers =
          sliceProvisioningMode !== 'disabled' && sliceEntitlementGroupId
            ? (() => {
                const normalizedGroupId = normalizeEntraId(sliceEntitlementGroupId);
                let fact = normalizedGroupId
                  ? plan.snapshot.groupMemberships[normalizedGroupId]
                  : undefined;
                if (!fact && normalizedGroupId) {
                  for (const [rawKey, entry] of Object.entries(plan.snapshot.groupMemberships)) {
                    if (normalizeEntraId(rawKey) === normalizedGroupId) {
                      fact = entry;
                      break;
                    }
                  }
                }
                const factMode =
                  fact?.status === 'known'
                    ? ((fact as { membershipMode?: 'direct' | 'transitive' }).membershipMode ??
                        plan.snapshot.membershipMode)
                    : undefined;
                return fact?.status === 'known' && factMode === sliceEntitlementMode
                  ? new Set(
                      fact.memberObjectIds
                        .map((id) => normalizeEntraId(id))
                        .filter((id): id is string => id !== null)
                    )
                  : null;
              })()
            : null;
        const attachSlicePortalEntitlement = <T extends (typeof slice.users)[number]>(user: T): T => {
          if (sliceProvisioningMode === 'disabled' || !sliceEntitlementGroupId) {
            return user;
          }
          const userKey = normalizeEntraId(user.entraObjectId);
          return {
            ...user,
            clientPortalEntitlement: {
              groupId: sliceEntitlementGroupId,
              membershipMode: sliceEntitlementMode,
              isMember:
                knownEntitlementMembers !== null
                  ? userKey !== null && knownEntitlementMembers.has(userKey)
                  : null,
            },
          };
        };
        const sliceUsersWithEntitlement =
          sliceProvisioningMode !== 'disabled' && sliceEntitlementGroupId
            ? slice.users.map(attachSlicePortalEntitlement)
            : slice.users;
        const sliceReturnTransitionsWithEntitlement =
          sliceProvisioningMode !== 'disabled' && sliceEntitlementGroupId
            ? slice.returnTransitions.map((transition) => ({
                ...transition,
                user: attachSlicePortalEntitlement(transition.user),
              }))
            : slice.returnTransitions;
        const result = await executeEntraSync({
          tenantId: input.tenantId,
          clientId: slice.mapping.clientId,
          managedTenantId: context.managedTenantId,
          mappingId: slice.mapping.mappingId,
          expectedMappingRevision:
            mappingRevisionByClientId[slice.mapping.clientId] ?? slice.mapping.revision,
          expectedSiblingMappings,
          users: sliceUsersWithEntitlement,
          ...(sliceProvisioningMode !== 'disabled'
            ? {
                portalEntitlement: {
                  provisioningMode: sliceProvisioningMode,
                  groupId: sliceEntitlementGroupId,
                  membershipMode: sliceEntitlementMode,
                  defaultRoleName: slice.mapping.clientPortalDefaultRoleName ?? 'User',
                  workflowTarget: slice.mapping.clientPortalWorkflowTarget ?? null,
                  workflowConfig: slice.mapping.clientPortalWorkflowConfig ?? null,
                  deactivateOnEntitlementRemoval: context.deactivateOnEntitlementRemoval,
                },
              }
            : {}),
          userTransitions,
          returnTransitions: sliceReturnTransitionsWithEntitlement,
          exclusionTransitions: slice.exclusionTransitions,
          departureTransitions: slice.departureTransitions,
          transfersIn: dryRun ? slice.transfersIn : [],
          transfersOut: dryRun ? slice.transfersOut : [],
          ...(dryRunDirectoryClientIds ? { dryRunDirectoryClientIds } : {}),
          snapshotId: plan.snapshotId,
          snapshotRevision: plan.snapshotRevision,
          snapshotCollectedAt: plan.snapshotCollectedAt,
          snapshotComplete: plan.snapshotComplete,
          maxSnapshotAgeMs,
          nowMs: input.nowMs,
          fieldSyncConfig: context.fieldSyncConfig,
          dryRun,
          disabledIdentities: slice.disabledIdentities,
          deletedIdentities: slice.deletedIdentities,
          excludedIdentities: slice.excludedIdentities,
          deactivateExcludedContacts: slice.deactivateExcludedContacts,
          heldConflicts: slice.heldConflicts,
          deferredIdentities: slice.deferredIdentities,
          enabledSourceUserCount: plan.enabledSourceUserCount,
          directoryEligibleUserCount: plan.directoryEligibleUserCount,
          entraTenantId: context.entraTenantId,
          syncRunId: input.syncRunId ?? undefined,
          effectRegistry: input.effectRegistry,
          throwOnStaleTransitionError: !dryRun,
        });
        clientResultsById[slice.mapping.clientId] = result;
      }

      return {
        transferContributionsByClientId,
        clientResultsById,
      };
    },
  });
}
