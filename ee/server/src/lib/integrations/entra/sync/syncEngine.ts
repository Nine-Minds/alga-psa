import logger from '@alga-psa/core/logger';
import type { EntraSyncUser, EntraSyncUserIssue, EntraSyncUserIssueStage } from './types';
import { buildContactFieldSyncPatch, buildEntraContactPhoneRows } from './contactFieldSync';
import { DEACTIVATABLE_EXCLUSION_REASONS } from './userFilterPipeline';
import { EntraSyncResultAggregator, type EntraTenantSyncCounters } from './syncResultAggregator';
import { findContactMatchesByEmail, findExistingLinkedContactForClient } from './contactMatcher';
import type { EntraContactLinkWriteGuard } from './contactLinkRepository';
import {
  createContactForEntraUser,
  linkExistingMatchedContact,
  previewLinkedContactChange,
  previewEmailOwnershipForCreate,
  queueAmbiguousContactMatch,
  reactivateExcludedEntraContact,
  reactivateDisabledSharedMailboxContact,
} from './contactReconciler';
import {
  evaluateClientPortalProvisioningEligibility,
  handleEligibleClientPortalProvisioning,
  handleIneligibleClientPortalLifecycle,
  type ClientPortalProvisioningResult,
} from './clientPortalProvisioning';
import { publishWorkflowManagedPortalProvisioningEvent } from './workflowManagedProvisioning';
import {
  queueEntraPortalConflict,
  settleEntraEmailConflicts,
  type EntraPortalConflictType,
} from '../reconciliationQueueService';
import {
  excludeForeignOwnedEntraIdentities,
  excludeSharedMailboxEntraIdentities,
  markDeletedEntraUsersInactive,
  markDisabledEntraUsersInactive,
  markExcludedEntraUsersInactive,
  selectDeactivatableExcludedEntraIdentities,
  selectLinkedEntraIdentities,
  type EntraIdentityRef,
  type EntraLegacyInactivationOptions,
} from './disableHandler';
import {
  applyEntraContactDeparture,
  applyEntraContactExclusion,
  applyEntraContactReturn,
  previewEntraContactReturn,
} from './contactLifecycleTransitions';
import { previewEntraContactTransferDestination } from './contactTransferCommand';
import { isExclusionReasonDeactivatable } from './contactTransitionHistory';
import { normalizeEntraId } from '../ownership/criteria';
import {
  type EntraExpectedSiblingMapping,
  type EntraSnapshotFreshnessGuard,
  isEntraStaleTransitionError,
} from './transitionCommitGuards';
import type { EntraTransitionEffectRegistry } from './transitionEffectsLedger';
import {
  coManagedSeatConsequenceActionForState,
  previewLiveCoManagedSeatAssignmentsForContacts,
  summarizeEntraCoManagedSeatConsequences,
  type EntraCoManagedSeatConsequence,
  type EntraCoManagedSeatConsequenceAction,
  type EntraCoManagedSeatConsequenceSummary,
  type LiveCoManagedSeatAssignmentForContact,
} from './coManagedSeatTransitionEffect';
import {
  createEmptyEntraLegacyCoManagedSeatReviewSummary,
  previewSuspectLegacyCoManagedSeatReviewsForCandidates,
  type EntraLegacyCoManagedSeatReviewConsequence,
  type EntraLegacyCoManagedSeatReviewSummary,
  type LegacyCoManagedSeatPreviewCandidate,
} from './legacyCoManagedSeatReview';
import type {
  EntraSyncDepartureTransition,
  EntraSyncExclusionTransition,
  EntraSyncJoinTransition,
  EntraSyncReturnTransition,
  EntraSyncSameOwnerTransition,
  EntraSyncTransferTransition,
} from './syncPlanner';

export type {
  EntraCoManagedSeatConsequence,
  EntraCoManagedSeatConsequenceAction,
  EntraCoManagedSeatConsequenceSummary,
  EntraLegacyCoManagedSeatReviewConsequence,
  EntraLegacyCoManagedSeatReviewSummary,
};

/** What the sync would do to one identity, in the operator's terms. */
export type EntraSyncPreviewBucket =
  | 'create'
  | 'link'
  | 'needs_decision'
  /** The email already belongs to a contact at another client (or at none): queued for review, not created or linked. */
  | 'conflict'
  /** Same as `conflict`, but an operator already dismissed the review item: the sync skips it and queues nothing. */
  | 'dismissed'
  | 'no_change'
  | 'mark_inactive';

export interface EntraSyncPreviewIdentity {
  bucket: EntraSyncPreviewBucket;
  reason?:
    | 'excluded_by_filter'
    | 'disabled_upstream'
    | 'deleted_upstream'
    | 'ownership_conflict'
    | 'transferred_out';
  entraObjectId: string;
  displayName: string | null;
  email: string | null;
  userPrincipalName: string | null;
  /**
   * Co-managed invitation/seat consequences predicted when this authority-ending
   * transition affects a contact holding a live co-managed seat assignment.
   * Omitted when no co-managed consequence exists.
   */
  coManagedSeatConsequences?: EntraCoManagedSeatConsequenceAction[];
}

export interface EntraDisabledIdentityInput extends EntraIdentityRef {
  displayName?: string | null;
  email?: string | null;
  userPrincipalName?: string | null;
}

export interface EntraExcludedIdentityInput extends EntraDisabledIdentityInput {
  reason: string;
}

export interface EntraHeldConflictInput extends EntraDisabledIdentityInput {
  competingClientIds?: readonly string[];
  competingMappingIds?: readonly string[];
  priorClientId?: string | null;
  priorContactNameId?: string | null;
}

export interface EntraDeferredIdentityInput extends EntraIdentityRef {
  reason: string;
  reasons?: readonly string[];
  missingFacts?: readonly string[];
}

export interface ExecuteEntraSyncInput {
  tenantId: string;
  clientId: string;
  managedTenantId: string | null;
  mappingId?: string | null;
  expectedMappingRevision?: number;
  users: EntraSyncUser[];
  portalEntitlement?: {
    provisioningMode: 'disabled' | 'built_in' | 'workflow_managed';
    groupId: string | null;
    membershipMode: 'direct' | 'transitive';
    defaultRoleName?: string | null;
    workflowTarget?: string | null;
    workflowConfig?: Record<string, unknown> | null;
    deactivateOnEntitlementRemoval?: boolean;
  };
  syncRunId?: string;
  fieldSyncConfig?: Record<string, unknown>;
  dryRun?: boolean;
  /**
   * Identities the provider reported as disabled upstream. Handled here rather
   * than by the caller so the dry-run guard is total: F8 was a real preview
   * that deactivated real contacts because inactivation ran outside this
   * function and outside the flag.
   */
  disabledIdentities?: EntraDisabledIdentityInput[];
  deletedIdentities?: EntraDisabledIdentityInput[];
  excludedIdentities?: EntraExcludedIdentityInput[];
  deactivateExcludedContacts?: boolean;
  /**
   * Directory-level overlapping-ownership conflicts affecting this client.
   * Held with zero link/contact/portal writes; counted as ambiguous and surfaced
   * in `needs_decision` on dry run.
   */
  heldConflicts?: EntraHeldConflictInput[];
  /**
   * Identities deferred due to incomplete directory facts.
   * Zero link/contact/portal/queue writes and zero inferred departures.
   */
  deferredIdentities?: EntraDeferredIdentityInput[];
  enabledSourceUserCount?: number;
  /**
   * Eligible user count across the whole directory so the mass-exclusion safety
   * brake reflects directory-wide eligibility rather than a legitimately empty
   * sibling partition. Falls back to `users.length` when omitted.
   */
  directoryEligibleUserCount?: number;
  entraTenantId?: string;
  /** S7 typed lifecycle transitions from `planDirectorySyncTransitions`. */
  userTransitions?: readonly (EntraSyncJoinTransition | EntraSyncSameOwnerTransition)[];
  returnTransitions?: readonly EntraSyncReturnTransition[];
  exclusionTransitions?: readonly EntraSyncExclusionTransition[];
  departureTransitions?: readonly EntraSyncDepartureTransition[];
  /** Dry-run-only transfer preview inputs (real transfers run once at directory scope). */
  transfersIn?: readonly EntraSyncTransferTransition[];
  transfersOut?: readonly EntraSyncTransferTransition[];
  /**
   * Client IDs included in the same directory-wide dry run so ambiguous/blocked
   * transfer counts are owned once by the destination slice (matching real-run
   * semantics) rather than double-counted across source and destination slices.
   * Omitted or single-client for standalone preflights.
   */
  dryRunDirectoryClientIds?: readonly string[];
  expectedSiblingMappings?: readonly EntraExpectedSiblingMapping[];
  snapshotId?: string | null;
  snapshotRevision?: string | null;
  snapshotCollectedAt?: string | null;
  snapshotComplete?: boolean;
  maxSnapshotAgeMs?: number | null;
  nowMs?: number;
  effectRegistry?: EntraTransitionEffectRegistry;
  /**
   * When true (directory-sync re-evaluation orchestrator), immediately rethrows
   * stale transition guard errors instead of recording them as per-user failures
   * so the caller can reload live context/snapshot and re-evaluate.
   */
  throwOnStaleTransitionError?: boolean;
}

export interface ExecuteEntraSyncResult {
  dryRun: boolean;
  counters: EntraTenantSyncCounters;
  /** Per-user failures and field notices, in user order. */
  userIssues: EntraSyncUserIssue[];
  /** Per-identity classification. Only collected on a dry run. */
  preview?: EntraSyncPreviewIdentity[];
  /** Co-managed invitation and seat consequences predicted by a dry run. */
  coManagedSeatConsequences?: EntraCoManagedSeatConsequenceSummary;
  /** Legacy unlinked co-managed seat manual-review consequences predicted by a dry run (zero writes). */
  legacyCoManagedSeatReviews?: EntraLegacyCoManagedSeatReviewSummary;
  warnings?: string[];
  excludedContactsOutOfScope: number;
}

function isInactivationEnabled(config: Record<string, unknown> | undefined): boolean {
  const value = config?.markInactiveWhenDisabled ?? config?.mark_inactive_when_disabled;
  // Absent means the setting predates the toggle, where inactivation was
  // unconditional; preserve that rather than silently changing behaviour.
  if (value === undefined || value === null) {
    return true;
  }
  return value === true || value === 'true' || value === 1 || value === '1';
}

function describeUser(
  user: EntraSyncUser,
  bucket: EntraSyncPreviewBucket
): EntraSyncPreviewIdentity {
  return {
    bucket,
    entraObjectId: user.entraObjectId,
    displayName: user.displayName,
    email: user.email,
    userPrincipalName: user.userPrincipalName,
  };
}

function phoneNoticeIssues(
  user: EntraSyncUser,
  stage: EntraSyncUserIssueStage,
  contactNameId: string | null
): EntraSyncUserIssue[] {
  return buildEntraContactPhoneRows(user).notices.map((notice) => ({
    severity: 'notice' as const,
    stage,
    entraObjectId: user.entraObjectId,
    userPrincipalName: user.userPrincipalName,
    displayName: user.displayName,
    contactNameId,
    field: notice.field,
    message: notice.message,
  }));
}

function describePortalConflict(
  reason: NonNullable<ClientPortalProvisioningResult['reason']>
): string {
  switch (reason) {
    case 'email_conflict':
      return 'Client portal provisioning skipped due to email conflict with another account; routed to review.';
    case 'oauth_link_conflict':
      return 'Client portal provisioning skipped due to conflicting Microsoft OAuth account link; routed to review.';
    case 'contact_conflict':
      return 'Client portal provisioning skipped because multiple client portal users map to this contact; routed to review.';
    case 'role_conflict':
      return 'Client portal provisioning skipped because the configured default portal role could not be resolved; routed to review.';
  }
}

async function reconcilePortalAccessForContact(params: {
  input: ExecuteEntraSyncInput;
  userWithEntitlement: EntraSyncUser;
  contactNameId: string;
  stage: EntraSyncUserIssueStage;
  counters: EntraSyncResultAggregator;
  issues: EntraSyncUserIssue[];
}): Promise<void> {
  const { input, userWithEntitlement, contactNameId, stage, counters, issues } = params;
  const eligibility = evaluateClientPortalProvisioningEligibility(
    userWithEntitlement,
    input.portalEntitlement
  );
  // A shared mailbox is never eligible for portal provisioning, including
  // workflow-managed provisioning and existing-contact lifecycle actions.
  if (userWithEntitlement.mailboxKind === 'shared') {
    return;
  }

  if (eligibility.eligible) {
    const provisioning = await handleEligibleClientPortalProvisioning(
      {
        tenantId: input.tenantId,
        clientId: input.clientId,
        managedTenantId: input.managedTenantId,
        mappingId: input.mappingId ?? null,
        contactNameId,
        defaultRoleName: input.portalEntitlement?.defaultRoleName || 'User',
      },
      userWithEntitlement
    );
    if (provisioning.outcome === 'skipped_conflict') {
      const conflictReason: EntraPortalConflictType = provisioning.reason ?? 'email_conflict';
      const message = describePortalConflict(provisioning.reason ?? 'email_conflict');
      counters.increment('skipped');
      issues.push({
        severity: 'notice',
        stage,
        entraObjectId: userWithEntitlement.entraObjectId,
        userPrincipalName: userWithEntitlement.userPrincipalName,
        displayName: userWithEntitlement.displayName,
        contactNameId,
        message,
      });
      await queueEntraPortalConflict({
        tenantId: input.tenantId,
        managedTenantId: input.managedTenantId,
        clientId: input.clientId,
        mappingId: input.mappingId ?? null,
        contactNameId,
        entraTenantId: userWithEntitlement.entraTenantId,
        entraObjectId: userWithEntitlement.entraObjectId,
        userPrincipalName: userWithEntitlement.userPrincipalName,
        displayName: userWithEntitlement.displayName,
        email: userWithEntitlement.email,
        conflictType: conflictReason,
        source: 'entra_sync',
        message,
        evidence: {
          reason: conflictReason,
          stage,
          groupId: input.portalEntitlement?.groupId ?? null,
          membershipMode: input.portalEntitlement?.membershipMode ?? 'transitive',
          defaultRoleName: input.portalEntitlement?.defaultRoleName ?? 'User',
        },
      });
    }
    return;
  }

  if (eligibility.reason === 'workflow_managed') {
    await publishWorkflowManagedPortalProvisioningEvent(
      {
        tenantId: input.tenantId,
        clientId: input.clientId,
        managedTenantId: input.managedTenantId,
        mappingId: input.mappingId ?? null,
        contactNameId,
        defaultRoleName: input.portalEntitlement?.defaultRoleName || 'User',
        syncRunId: input.syncRunId,
        workflowTarget: input.portalEntitlement?.workflowTarget,
        workflowConfig: input.portalEntitlement?.workflowConfig || null,
      },
      userWithEntitlement
    );
    return;
  }

  const lifecycle = await handleIneligibleClientPortalLifecycle(
    {
      tenantId: input.tenantId,
      clientId: input.clientId,
      managedTenantId: input.managedTenantId,
      mappingId: input.mappingId ?? null,
      contactNameId,
      defaultRoleName: input.portalEntitlement?.defaultRoleName || 'User',
    },
    userWithEntitlement,
    eligibility,
    {
      deactivateOnEntitlementRemoval: input.portalEntitlement?.deactivateOnEntitlementRemoval,
    }
  );
  if (lifecycle.outcome === 'deactivated') {
    counters.increment('inactivated');
  }
}

function normalizeUserPortalEntitlementForInput(
  input: ExecuteEntraSyncInput,
  user: EntraSyncUser
): EntraSyncUser {
  if (!input.portalEntitlement) {
    return user;
  }
  const normalizedInputGroupId = normalizeEntraId(input.portalEntitlement.groupId);
  const normalizedUserGroupId = normalizeEntraId(user.clientPortalEntitlement?.groupId ?? null);
  const inputMembershipMode = input.portalEntitlement.membershipMode;
  const userMembershipMode = user.clientPortalEntitlement?.membershipMode ?? 'transitive';
  const entitlementMatchesInput =
    normalizedInputGroupId !== null &&
    normalizedUserGroupId === normalizedInputGroupId &&
    userMembershipMode === inputMembershipMode;
  return {
    ...user,
    clientPortalEntitlement: {
      groupId: input.portalEntitlement.groupId,
      membershipMode: input.portalEntitlement.membershipMode,
      isMember: entitlementMatchesInput ? (user.clientPortalEntitlement?.isMember ?? null) : null,
    },
  };
}

/**
 * Syncs one user. Throws on any failure; the caller records it and moves on.
 * `ctx.progress` tells the caller how far this user got before a throw.
 * Field notices are pushed onto `ctx.issues`.
 */
async function syncOneEntraUser(
  input: ExecuteEntraSyncInput,
  user: EntraSyncUser,
  ctx: {
    dryRun: boolean;
    counters: EntraSyncResultAggregator;
    preview: EntraSyncPreviewIdentity[] | undefined;
    progress: { stage: EntraSyncUserIssueStage; contactNameId: string | null };
    /** Owned by the caller so notices survive a later throw. */
    issues: EntraSyncUserIssue[];
    userTransition?: EntraSyncJoinTransition | EntraSyncSameOwnerTransition;
    snapshotFreshness?: EntraSnapshotFreshnessGuard;
  }
): Promise<void> {
  const { dryRun, counters, preview, issues, userTransition, snapshotFreshness } = ctx;
  const userWithEntitlement = normalizeUserPortalEntitlementForInput(input, user);
  ctx.progress.stage = 'match';
  const linkGuard: EntraContactLinkWriteGuard = {
    managedTenantId: input.managedTenantId,
    mappingId: input.mappingId,
    expectedMappingRevision: input.expectedMappingRevision,
    ...(input.expectedSiblingMappings !== undefined
      ? { expectedSiblingMappings: input.expectedSiblingMappings }
      : {}),
    ...(snapshotFreshness ? { snapshotFreshness } : {}),
    ...(input.effectRegistry ? { effectRegistry: input.effectRegistry } : {}),
    ...(input.syncRunId ? { syncRunId: input.syncRunId } : {}),
    ...(userTransition?.kind === 'join'
      ? {
          transitionKind: 'join' as const,
          expectedPriorClientId: null,
          expectedPriorContactNameId: null,
          expectedPriorLinkId: null,
        }
      : userTransition?.kind === 'same_owner'
        ? {
            transitionKind: 'same_owner' as const,
            expectedPriorClientId: userTransition.priorOwner.clientId,
            expectedPriorContactNameId: userTransition.priorOwner.contactNameId,
            expectedPriorLinkId: userTransition.priorOwner.linkId,
            expectedPriorIsActive: userTransition.priorOwner.isActive,
            expectedPriorLinkStatus: userTransition.priorOwner.linkStatus,
          }
        : {}),
  };
  const existingLinked = await findExistingLinkedContactForClient(
    input.tenantId,
    input.clientId,
    userWithEntitlement
  );
  const candidates = existingLinked
    ? [existingLinked]
    : await findContactMatchesByEmail(input.tenantId, input.clientId, userWithEntitlement);

  if (candidates.length > 1) {
    if (dryRun) {
      counters.increment('ambiguous');
      preview?.push(describeUser(user, 'needs_decision'));
    } else {
      await queueAmbiguousContactMatch(
        input.tenantId,
        input.clientId,
        input.managedTenantId,
        userWithEntitlement,
        candidates,
        {
          mappingId: input.mappingId,
          mappingRevision: input.expectedMappingRevision,
        }
      );
      counters.increment('ambiguous');
    }
    return;
  }

  if (candidates.length === 1) {
    ctx.progress.stage = 'link';
    if (dryRun) {
      counters.increment('linked');
      // The preview answers "would this change anything?" with the same rule
      // the real run applies, so the counts match on unchanged data.
      const outcome = await previewLinkedContactChange(
        input.tenantId,
        input.clientId,
        candidates[0],
        user,
        input.fieldSyncConfig
      );
      if ('phone_numbers' in buildContactFieldSyncPatch(user, input.fieldSyncConfig)) {
        issues.push(...phoneNoticeIssues(user, 'link', null));
      }
      const wouldReactivateExcluded = await reactivateExcludedEntraContact(
        input.tenantId,
        input.clientId,
        candidates[0].contactNameId,
        true,
        userWithEntitlement
      );
      const wouldRecoverSharedMailbox = userWithEntitlement.mailboxKind === 'shared'
        && await reactivateDisabledSharedMailboxContact(
          input.tenantId,
          input.clientId,
          candidates[0].contactNameId,
          true
        );
      if (outcome.fieldsWouldChange || wouldReactivateExcluded || wouldRecoverSharedMailbox) counters.increment('updated');
      preview?.push(
        describeUser(
          user,
          outcome.alreadyLinked && !outcome.fieldsWouldChange && !wouldReactivateExcluded && !wouldRecoverSharedMailbox ? 'no_change' : 'link'
        )
      );
    } else {
      const linkedContact = await linkExistingMatchedContact(
        input.tenantId,
        input.clientId,
        candidates[0],
        userWithEntitlement,
        input.fieldSyncConfig,
        linkGuard
      );
      ctx.progress.contactNameId = linkedContact.contactNameId;
      counters.increment('linked');
      if ('phone_numbers' in buildContactFieldSyncPatch(user, input.fieldSyncConfig)) {
        issues.push(...phoneNoticeIssues(user, 'link', linkedContact.contactNameId));
      }
      // `updated` counts contacts whose values the field-sync rules actually
      // changed. A link that overwrote nothing is a link and nothing more.
      const reactivatedExcluded = await reactivateExcludedEntraContact(
        input.tenantId,
        input.clientId,
        linkedContact.contactNameId,
        false,
        userWithEntitlement
      );
      if (linkedContact.fieldsUpdated || linkedContact.recovered || reactivatedExcluded) counters.increment('updated');
      await reconcilePortalAccessForContact({
        input,
        userWithEntitlement,
        contactNameId: linkedContact.contactNameId,
        stage: 'link',
        counters,
        issues,
      });
    }
    return;
  }

  ctx.progress.stage = 'create';
  if (dryRun) {
    const ownership = await previewEmailOwnershipForCreate(input.tenantId, input.clientId, userWithEntitlement);
    if (ownership.kind === 'conflict') {
      // Counted and bucketed as the real run will: a dismissed identity is skipped, not re-queued.
      counters.increment(ownership.dismissed ? 'dismissed' : 'conflict');
      preview?.push(describeUser(user, ownership.dismissed ? 'dismissed' : 'conflict'));
    } else if (ownership.kind === 'same_client_owner') {
      counters.increment('linked');
      preview?.push(describeUser(user, 'link'));
    } else {
      counters.increment('created');
      issues.push(...phoneNoticeIssues(user, 'create', null));
      preview?.push(describeUser(user, 'create'));
    }
  } else {
    const createdContact = await createContactForEntraUser(
      input.tenantId,
      input.clientId,
      userWithEntitlement,
      input.fieldSyncConfig,
      linkGuard
    );
    if (createdContact.action === 'conflict') {
      // Queued for an operator (or already dismissed by one): no contact, link or portal user.
      // Counted so the run report shows the skip, then on to the next user.
      counters.increment(createdContact.dismissed ? 'dismissed' : 'conflict');
      return;
    }
    ctx.progress.contactNameId = createdContact.contactNameId;
    if (createdContact.action === 'linked') {
      counters.increment('linked');
      if ('phone_numbers' in buildContactFieldSyncPatch(user, input.fieldSyncConfig)) {
        issues.push(...phoneNoticeIssues(user, 'link', createdContact.contactNameId));
      }
      const reactivatedExcluded = await reactivateExcludedEntraContact(
        input.tenantId,
        input.clientId,
        createdContact.contactNameId,
        false,
        userWithEntitlement
      );
      if (createdContact.fieldsUpdated || createdContact.recovered || reactivatedExcluded) {
        counters.increment('updated');
      }
    } else {
      counters.increment('created');
      if (createdContact.action === 'created') {
        issues.push(...phoneNoticeIssues(user, 'create', createdContact.contactNameId));
      }
    }
    await reconcilePortalAccessForContact({
      input,
      userWithEntitlement,
      contactNameId: createdContact.contactNameId,
      stage: 'create',
      counters,
      issues,
    });
  }
  return;
}

export async function executeEntraSync(
  input: ExecuteEntraSyncInput
): Promise<ExecuteEntraSyncResult> {
  const dryRun = Boolean(input.dryRun);
  const counters = new EntraSyncResultAggregator();
  const preview: EntraSyncPreviewIdentity[] | undefined = dryRun ? [] : undefined;
  const coManagedConsequences: EntraCoManagedSeatConsequence[] = [];
  const legacyPreviewCandidates: LegacyCoManagedSeatPreviewCandidate[] = [];
  const siblingClientIds = Array.from(
    new Set([
      input.clientId,
      ...(input.expectedSiblingMappings?.map((mapping) => mapping.clientId) ?? []),
      ...(input.dryRunDirectoryClientIds ?? []),
    ])
  ).filter((id) => id.trim().length > 0);
  const warnings: string[] = [];
  const userIssues: EntraSyncUserIssue[] = [];
  let excludedContactsOutOfScope = 0;

  const collectAssignmentsForContactIds = (
    byContact: ReadonlyMap<string, LiveCoManagedSeatAssignmentForContact[]>,
    contactIds: readonly string[]
  ): LiveCoManagedSeatAssignmentForContact[] => {
    const collected: LiveCoManagedSeatAssignmentForContact[] = [];
    const seenAssignmentIds = new Set<string>();
    for (const contactId of contactIds) {
      const list = byContact.get(contactId);
      if (!list) continue;
      for (const item of list) {
        if (!seenAssignmentIds.has(item.assignmentId)) {
          seenAssignmentIds.add(item.assignmentId);
          collected.push(item);
        }
      }
    }
    return collected;
  };

  const recordCoManagedConsequences = (params: {
    assignments: readonly LiveCoManagedSeatAssignmentForContact[];
    transitionKind: 'transfer' | 'departure' | 'exclusion';
    reason:
      | 'transferred_out'
      | 'disabled_upstream'
      | 'deleted_upstream'
      | 'excluded_by_filter';
    entraObjectId: string;
    displayName: string | null;
    email: string | null;
    userPrincipalName: string | null;
  }): EntraCoManagedSeatConsequenceAction[] => {
    const actions: EntraCoManagedSeatConsequenceAction[] = [];
    const seenActions = new Set<EntraCoManagedSeatConsequenceAction>();
    for (const assignment of params.assignments) {
      const action = coManagedSeatConsequenceActionForState(assignment.state);
      if (!seenActions.has(action)) {
        seenActions.add(action);
        actions.push(action);
      }
      coManagedConsequences.push({
        action,
        assignmentId: assignment.assignmentId,
        arrangementId: assignment.arrangementId,
        clientId: assignment.clientId,
        contactNameId: assignment.contactId,
        currentState: assignment.state,
        transitionKind: params.transitionKind,
        reason: params.reason,
        entraObjectId: params.entraObjectId,
        displayName: params.displayName,
        email: params.email,
        userPrincipalName: params.userPrincipalName,
      });
    }
    return actions;
  };

  const userTransitionByObjectKey = new Map<
    string,
    EntraSyncJoinTransition | EntraSyncSameOwnerTransition
  >();
  for (const transition of input.userTransitions || []) {
    const key = normalizeEntraId(transition.identity.entraObjectId);
    if (key) {
      userTransitionByObjectKey.set(key, transition);
    }
  }

  const snapshotFreshness: EntraSnapshotFreshnessGuard | undefined =
    input.snapshotId !== undefined ||
    input.snapshotRevision !== undefined ||
    input.snapshotCollectedAt !== undefined ||
    input.snapshotComplete !== undefined ||
    input.maxSnapshotAgeMs !== undefined
      ? {
          snapshotId: input.snapshotId,
          snapshotRevision: input.snapshotRevision,
          snapshotCollectedAt: input.snapshotCollectedAt,
          snapshotComplete: input.snapshotComplete,
          maxSnapshotAgeMs: input.maxSnapshotAgeMs,
          nowMs: input.nowMs,
        }
      : undefined;

  // Identities this run linked (or created) at the client: their email-conflict items are settled below.
  const settledIdentities: Array<{ entraTenantId: string; entraObjectId: string; contactNameId: string }> = [];
  for (const user of input.users) {
    const progress: { stage: EntraSyncUserIssueStage; contactNameId: string | null } = {
      stage: 'match',
      contactNameId: null,
    };
    const issues: EntraSyncUserIssue[] = [];
    const objectKey = normalizeEntraId(user.entraObjectId);
    const userTransition = objectKey ? userTransitionByObjectKey.get(objectKey) : undefined;
    try {
      await syncOneEntraUser(input, user, {
        dryRun,
        counters,
        preview,
        progress,
        issues,
        userTransition,
        snapshotFreshness,
      });
      if (!dryRun && progress.contactNameId) {
        settledIdentities.push({
          entraTenantId: user.entraTenantId,
          entraObjectId: user.entraObjectId,
          contactNameId: progress.contactNameId,
        });
      }
      if (dryRun && userTransition?.kind === 'join') {
        legacyPreviewCandidates.push({
          triggerKind: 'join',
          entraObjectId: user.entraObjectId,
          displayName: user.displayName ?? null,
          email: user.email ?? null,
          userPrincipalName: user.userPrincipalName ?? null,
          clientIds: siblingClientIds,
        });
      }
      userIssues.push(...issues);
    } catch (error) {
      if (input.throwOnStaleTransitionError && isEntraStaleTransitionError(error)) {
        throw error;
      }
      userIssues.push(...issues);
      counters.increment('failed');
      const message = error instanceof Error ? error.message : String(error);
      userIssues.push({
        severity: 'failure',
        stage: progress.stage,
        entraObjectId: user.entraObjectId,
        userPrincipalName: user.userPrincipalName,
        displayName: user.displayName,
        contactNameId: progress.contactNameId,
        message,
      });
      logger.warn('Entra sync: user failed, continuing', {
        tenantId: input.tenantId,
        clientId: input.clientId,
        entraObjectId: user.entraObjectId,
        stage: progress.stage,
        error: message,
      });
    }
  }

  if (settledIdentities.length > 0) {
    try {
      await settleEntraEmailConflicts({
        tenantId: input.tenantId,
        clientId: input.clientId,
        identities: settledIdentities,
      });
    } catch (error) {
      // Housekeeping only: the contacts are linked; a stale item is left for the operator to dismiss.
      logger.warn('Entra sync: could not settle email-conflict review items', {
        tenantId: input.tenantId,
        clientId: input.clientId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  // Return transitions (F028): re-bind the verified inactive local contact and
  // restore only sync-managed state without restoring revoked privileges.
  for (const returnTransition of input.returnTransitions || []) {
    const user = returnTransition.user;
    try {
      if (dryRun) {
        const returnPreview = await previewEntraContactReturn({
          tenantId: input.tenantId,
          clientId: input.clientId,
          priorLink: returnTransition.priorLink,
          user,
          fieldSyncConfig: input.fieldSyncConfig,
        });
        counters.increment('linked');
        if (returnPreview.willReactivate || returnPreview.fieldsWouldChange) {
          counters.increment('updated');
        }
        preview?.push(describeUser(user, 'link'));
        legacyPreviewCandidates.push({
          triggerKind: 'return',
          entraObjectId: user.entraObjectId,
          displayName: user.displayName ?? null,
          email: user.email ?? null,
          userPrincipalName: user.userPrincipalName ?? null,
          clientIds: siblingClientIds,
          contactNameIds: [returnTransition.priorLink.contactNameId],
        });
      } else {
        const applied = await applyEntraContactReturn({
          tenantId: input.tenantId,
          managedTenantId: input.managedTenantId,
          clientId: input.clientId,
          mappingId: input.mappingId ?? returnTransition.targetMappingId,
          expectedMappingRevision:
            input.expectedMappingRevision ?? returnTransition.targetMappingRevision,
          expectedSiblingMappings: input.expectedSiblingMappings,
          priorLink: returnTransition.priorLink,
          user,
          fieldSyncConfig: input.fieldSyncConfig,
          snapshotId: input.snapshotId,
          snapshotRevision: input.snapshotRevision,
          snapshotCollectedAt: input.snapshotCollectedAt,
          snapshotComplete: input.snapshotComplete,
          maxSnapshotAgeMs: input.maxSnapshotAgeMs,
          nowMs: input.nowMs,
          syncRunId: input.syncRunId ?? null,
          effectRegistry: input.effectRegistry,
        });
        counters.increment('linked');
        if (applied.reactivated || applied.fieldsUpdated) {
          counters.increment('updated');
        }
        if (
          !applied.preservedManualInactivity &&
          applied.linkStatus === 'active' &&
          input.portalEntitlement &&
          input.portalEntitlement.provisioningMode !== 'disabled'
        ) {
          const returnUserWithEntitlement = normalizeUserPortalEntitlementForInput(input, user);
          await reconcilePortalAccessForContact({
            input,
            userWithEntitlement: returnUserWithEntitlement,
            contactNameId: applied.contactNameId,
            stage: 'link',
            counters,
            issues: userIssues,
          });
        }
      }
    } catch (error) {
      if (input.throwOnStaleTransitionError && isEntraStaleTransitionError(error)) {
        throw error;
      }
      counters.increment('failed');
      const message = error instanceof Error ? error.message : String(error);
      userIssues.push({
        severity: 'failure',
        stage: 'link',
        entraObjectId: user.entraObjectId,
        userPrincipalName: user.userPrincipalName,
        displayName: user.displayName,
        contactNameId: returnTransition.priorLink.contactNameId,
        message,
      });
      logger.warn('Entra sync: return transition failed, continuing', {
        tenantId: input.tenantId,
        clientId: input.clientId,
        entraObjectId: user.entraObjectId,
        error: message,
      });
    }
  }

  // Dry-run classification of incoming and outgoing transfers (strictly zero writes).
  if (dryRun) {
    const normalizeTransferIdentityKey = (identity: {
      entraTenantId?: string | null;
      entraObjectId: string;
    }): string => {
      const tenantPart =
        typeof identity.entraTenantId === 'string' && identity.entraTenantId.trim().length > 0
          ? normalizeEntraId(identity.entraTenantId) ?? identity.entraTenantId.trim().toLowerCase()
          : '';
      const objectPart =
        normalizeEntraId(identity.entraObjectId) ?? identity.entraObjectId.trim().toLowerCase();
      return `${tenantPart}:${objectPart}`;
    };

    const dryRunDirectoryClientIdSet = new Set(
      (input.dryRunDirectoryClientIds || [])
        .map((id) => (typeof id === 'string' ? id.trim() : ''))
        .filter((id) => id.length > 0)
    );
    const destinationIncludedInDirectoryDryRun = (toClientId: string): boolean =>
      toClientId !== input.clientId && dryRunDirectoryClientIdSet.has(toClientId);

    const uniqueIncomingTransfers: EntraSyncTransferTransition[] = [];
    const seenIncomingKeys = new Set<string>();
    for (const incoming of input.transfersIn || []) {
      const incomingKey = normalizeTransferIdentityKey(incoming.identity);
      if (seenIncomingKeys.has(incomingKey)) {
        continue;
      }
      seenIncomingKeys.add(incomingKey);
      uniqueIncomingTransfers.push(incoming);
    }

    const evaluatedIncoming: Array<{
      incoming: EntraSyncTransferTransition;
      destPreview: Awaited<ReturnType<typeof previewEntraContactTransferDestination>>;
    }> = [];
    const incomingSourceContactsByClient = new Map<string, string[]>();
    for (const incoming of uniqueIncomingTransfers) {
      const destPreview = await previewEntraContactTransferDestination({
        tenantId: input.tenantId,
        toClientId: input.clientId,
        user: incoming.user,
        actualLinkId: incoming.fromLinkId,
      });
      evaluatedIncoming.push({ incoming, destPreview });
      if (
        !destPreview.blocked &&
        destPreview.bucket !== 'needs_decision' &&
        incoming.fromClientId &&
        incoming.fromContactNameId
      ) {
        const list = incomingSourceContactsByClient.get(incoming.fromClientId);
        if (list) {
          list.push(incoming.fromContactNameId);
        } else {
          incomingSourceContactsByClient.set(incoming.fromClientId, [incoming.fromContactNameId]);
        }
      }
    }

    const incomingSourceSeatsByClient = new Map<
      string,
      Map<string, LiveCoManagedSeatAssignmentForContact[]>
    >();
    for (const [fromClientId, fromContactNameIds] of incomingSourceContactsByClient.entries()) {
      incomingSourceSeatsByClient.set(
        fromClientId,
        await previewLiveCoManagedSeatAssignmentsForContacts(
          input.tenantId,
          fromClientId,
          fromContactNameIds
        )
      );
    }

    for (const { incoming, destPreview } of evaluatedIncoming) {
      if (destPreview.blocked) {
        counters.increment('failed');
        userIssues.push({
          severity: 'failure',
          stage: 'link',
          entraObjectId: incoming.user.entraObjectId,
          userPrincipalName: incoming.user.userPrincipalName,
          displayName: incoming.user.displayName,
          contactNameId: null,
          message: destPreview.message,
        });
        warnings.push(
          `Transfer blocked (${destPreview.blockedCode}) for ${incoming.user.entraObjectId}: ${destPreview.message}`
        );
        preview?.push(describeUser(incoming.user, 'no_change'));
        continue;
      }

      if (destPreview.bucket === 'create') {
        counters.increment('created');
      } else if (destPreview.bucket === 'needs_decision') {
        counters.increment('ambiguous');
      } else {
        counters.increment('linked');
        if (destPreview.willReactivate) {
          counters.increment('updated');
        }
      }

      let seatActions: EntraCoManagedSeatConsequenceAction[] = [];
      if (destPreview.bucket !== 'needs_decision') {
        const transferContactNameIds = [incoming.fromContactNameId];
        if (
          destPreview.bucket === 'link' &&
          destPreview.destinationContactNameId &&
          destPreview.destinationContactNameId !== incoming.fromContactNameId
        ) {
          transferContactNameIds.push(destPreview.destinationContactNameId);
        }
        legacyPreviewCandidates.push({
          triggerKind: 'transfer',
          entraObjectId: incoming.user.entraObjectId,
          displayName: incoming.user.displayName ?? null,
          email: incoming.user.email ?? null,
          userPrincipalName: incoming.user.userPrincipalName ?? null,
          clientIds: [incoming.fromClientId, incoming.toClientId],
          contactNameIds: transferContactNameIds,
        });
        const sourceSeatMap = incomingSourceSeatsByClient.get(incoming.fromClientId);
        if (sourceSeatMap) {
          const seatAssignments = collectAssignmentsForContactIds(sourceSeatMap, [
            incoming.fromContactNameId,
          ]);
          if (seatAssignments.length > 0) {
            seatActions = recordCoManagedConsequences({
              assignments: seatAssignments,
              transitionKind: 'transfer',
              reason: 'transferred_out',
              entraObjectId: incoming.user.entraObjectId,
              displayName: incoming.user.displayName ?? null,
              email: incoming.user.email ?? null,
              userPrincipalName: incoming.user.userPrincipalName ?? null,
            });
          }
        }
      }

      const previewEntry = describeUser(incoming.user, destPreview.bucket);
      preview?.push(
        seatActions.length > 0
          ? { ...previewEntry, coManagedSeatConsequences: seatActions }
          : previewEntry
      );
    }

    const outgoingTransfersForClient = (input.transfersOut || []).filter(
      (outgoing) => outgoing.fromClientId === input.clientId
    );
    const uniqueOutgoingTransfers: EntraSyncTransferTransition[] = [];
    const outgoingByKey = new Map<string, EntraSyncTransferTransition>();
    for (const outgoing of outgoingTransfersForClient) {
      const key = normalizeTransferIdentityKey(outgoing.identity);
      if (!outgoingByKey.has(key)) {
        outgoingByKey.set(key, outgoing);
        uniqueOutgoingTransfers.push(outgoing);
      }
    }

    const emittedOutgoingKeys = new Set<string>();
    const nonAmbiguousOutgoing: Array<{
      outgoing: EntraSyncTransferTransition;
      destPreview: Awaited<ReturnType<typeof previewEntraContactTransferDestination>>;
    }> = [];
    for (const outgoing of uniqueOutgoingTransfers) {
      const outgoingKey = normalizeTransferIdentityKey(outgoing.identity);
      const destPreview = await previewEntraContactTransferDestination({
        tenantId: input.tenantId,
        toClientId: outgoing.toClientId,
        user: outgoing.user,
        actualLinkId: outgoing.fromLinkId,
      });
      if (destPreview.blocked) {
        emittedOutgoingKeys.add(outgoingKey);
        if (!destinationIncludedInDirectoryDryRun(outgoing.toClientId)) {
          counters.increment('failed');
        }
        userIssues.push({
          severity: 'failure',
          stage: 'link',
          entraObjectId: outgoing.user.entraObjectId,
          userPrincipalName: outgoing.user.userPrincipalName,
          displayName: outgoing.user.displayName,
          contactNameId: null,
          message: destPreview.message,
        });
        warnings.push(
          `Transfer blocked (${destPreview.blockedCode}) for ${outgoing.user.entraObjectId}: ${destPreview.message}`
        );
        preview?.push(describeUser(outgoing.user, 'no_change'));
        continue;
      }
      if (destPreview.bucket === 'needs_decision') {
        emittedOutgoingKeys.add(outgoingKey);
        if (!destinationIncludedInDirectoryDryRun(outgoing.toClientId)) {
          counters.increment('ambiguous');
        }
        preview?.push(describeUser(outgoing.user, 'needs_decision'));
        continue;
      }
      nonAmbiguousOutgoing.push({ outgoing, destPreview });
    }

    for (const { outgoing, destPreview } of nonAmbiguousOutgoing) {
      const transferContactNameIds = [outgoing.fromContactNameId];
      if (
        destPreview.bucket === 'link' &&
        destPreview.destinationContactNameId &&
        destPreview.destinationContactNameId !== outgoing.fromContactNameId
      ) {
        transferContactNameIds.push(destPreview.destinationContactNameId);
      }
      legacyPreviewCandidates.push({
        triggerKind: 'transfer',
        entraObjectId: outgoing.user.entraObjectId,
        displayName: outgoing.user.displayName ?? null,
        email: outgoing.user.email ?? null,
        userPrincipalName: outgoing.user.userPrincipalName ?? null,
        clientIds: [outgoing.fromClientId, outgoing.toClientId],
        contactNameIds: transferContactNameIds,
      });
    }

    const outgoingSeatAssignmentsByContact =
      nonAmbiguousOutgoing.length > 0
        ? await previewLiveCoManagedSeatAssignmentsForContacts(
            input.tenantId,
            input.clientId,
            nonAmbiguousOutgoing.map(({ outgoing }) => outgoing.fromContactNameId)
          )
        : new Map<string, LiveCoManagedSeatAssignmentForContact[]>();

    const deactivatingOutgoing = nonAmbiguousOutgoing
      .filter(({ outgoing }) => outgoing.deactivateSourceContact && outgoing.priorOwner.isActive)
      .map(({ outgoing }) => outgoing);
    if (deactivatingOutgoing.length > 0) {
      const linkedOutgoing = await selectLinkedEntraIdentities(
        input.tenantId,
        input.clientId,
        deactivatingOutgoing.map((t) => ({
          entraTenantId: t.identity.entraTenantId,
          entraObjectId: t.identity.entraObjectId,
          displayName: t.user.displayName,
          email: t.user.email,
          userPrincipalName: t.user.userPrincipalName,
        }))
      );
      for (const entry of linkedOutgoing) {
        const entryKey = normalizeTransferIdentityKey(entry.identity);
        if (emittedOutgoingKeys.has(entryKey)) {
          continue;
        }
        emittedOutgoingKeys.add(entryKey);
        for (let index = 0; index < entry.linkedContactCount; index += 1) {
          counters.increment('inactivated');
        }
        const matchingOutgoing = outgoingByKey.get(entryKey);
        const contactIds =
          entry.contactNameIds && entry.contactNameIds.length > 0
            ? entry.contactNameIds
            : matchingOutgoing
              ? [matchingOutgoing.fromContactNameId]
              : [];
        const seatAssignments = collectAssignmentsForContactIds(
          outgoingSeatAssignmentsByContact,
          contactIds
        );
        const seatActions = recordCoManagedConsequences({
          assignments: seatAssignments,
          transitionKind: 'transfer',
          reason: 'transferred_out',
          entraObjectId: entry.identity.entraObjectId,
          displayName: entry.identity.displayName ?? null,
          email: entry.identity.email ?? null,
          userPrincipalName: entry.identity.userPrincipalName ?? null,
        });
        preview?.push({
          bucket: 'mark_inactive',
          reason: 'transferred_out',
          entraObjectId: entry.identity.entraObjectId,
          displayName: entry.identity.displayName ?? null,
          email: entry.identity.email ?? null,
          userPrincipalName: entry.identity.userPrincipalName ?? null,
          ...(seatActions.length > 0 ? { coManagedSeatConsequences: seatActions } : {}),
        });
      }
    }

    // Any remaining non-ambiguous outgoing transfer not emitted as `mark_inactive`
    // above (including `deactivateSourceContact: false`, inactive prior links, or
    // any identity skipped by `selectLinkedEntraIdentities` that real transfer
    // reconciliation will still transfer) still ends source-client co-managed
    // authority (F036, F037).
    for (const { outgoing } of nonAmbiguousOutgoing) {
      const outgoingKey = normalizeTransferIdentityKey(outgoing.identity);
      if (emittedOutgoingKeys.has(outgoingKey)) {
        continue;
      }
      emittedOutgoingKeys.add(outgoingKey);
      const seatAssignments = collectAssignmentsForContactIds(
        outgoingSeatAssignmentsByContact,
        [outgoing.fromContactNameId]
      );
      if (seatAssignments.length === 0) {
        continue;
      }
      const seatActions = recordCoManagedConsequences({
        assignments: seatAssignments,
        transitionKind: 'transfer',
        reason: 'transferred_out',
        entraObjectId: outgoing.user.entraObjectId,
        displayName: outgoing.user.displayName ?? null,
        email: outgoing.user.email ?? null,
        userPrincipalName: outgoing.user.userPrincipalName ?? null,
      });
      preview?.push({
        bucket: 'no_change',
        reason: 'transferred_out',
        entraObjectId: outgoing.user.entraObjectId,
        displayName: outgoing.user.displayName ?? null,
        email: outgoing.user.email ?? null,
        userPrincipalName: outgoing.user.userPrincipalName ?? null,
        coManagedSeatConsequences: seatActions,
      });
    }
  }

  // Held overlapping-ownership conflicts: never mutate links, contacts, or portal
  // access. Counted consistently across dry-run and real runs; real-run queue
  // persistence/deduplication happens once per directory outside this per-client loop.
  for (const conflict of input.heldConflicts || []) {
    counters.increment('ambiguous');
    preview?.push({
      bucket: 'needs_decision',
      reason: 'ownership_conflict',
      entraObjectId: conflict.entraObjectId,
      displayName: conflict.displayName ?? null,
      email: conflict.email ?? null,
      userPrincipalName: conflict.userPrincipalName ?? null,
    });
    if (dryRun) {
      const conflictClientIds = Array.from(
        new Set([
          ...(conflict.competingClientIds ?? []),
          ...(conflict.priorClientId ? [conflict.priorClientId] : [input.clientId]),
        ])
      ).filter((id) => id.trim().length > 0);
      legacyPreviewCandidates.push({
        triggerKind: 'overlap',
        entraObjectId: conflict.entraObjectId,
        displayName: conflict.displayName ?? null,
        email: conflict.email ?? null,
        userPrincipalName: conflict.userPrincipalName ?? null,
        clientIds: conflictClientIds,
        ...(conflict.priorContactNameId ? { contactNameIds: [conflict.priorContactNameId] } : {}),
      });
    }
  }

  // Deferred incomplete-fact identities: zero link changes, zero inferred
  // departures, zero provisioning, and zero queue mutations.
  if ((input.deferredIdentities?.length ?? 0) > 0) {
    warnings.push(
      `${input.deferredIdentities!.length} Entra identity decision(s) were deferred due to incomplete directory facts.`
    );
  }

  // The inactivation rule is a field-sync rule like any other: an operator who
  // turned it off must not have contacts deactivated behind their back.
  const inactivationEnabled = isInactivationEnabled(input.fieldSyncConfig);

  const buildLegacyInactivationOptions = (
    phase: 'disabled' | 'deleted' | 'excluded',
    identities: readonly EntraDisabledIdentityInput[]
  ): EntraLegacyInactivationOptions => {
    const byIdentity = new Map<string, EntraDisabledIdentityInput>();
    for (const item of identities) {
      byIdentity.set(`${item.entraTenantId}:${item.entraObjectId}`, item);
      const normKey = `${normalizeEntraId(item.entraTenantId) ?? item.entraTenantId.trim().toLowerCase()}:${normalizeEntraId(item.entraObjectId) ?? item.entraObjectId.trim().toLowerCase()}`;
      byIdentity.set(normKey, item);
    }
    const resolveIdentitySource = (identity: {
      entraTenantId: string;
      entraObjectId: string;
    }): EntraDisabledIdentityInput | undefined => {
      const exactKey = `${identity.entraTenantId}:${identity.entraObjectId}`;
      const normKey = `${normalizeEntraId(identity.entraTenantId) ?? identity.entraTenantId.trim().toLowerCase()}:${normalizeEntraId(identity.entraObjectId) ?? identity.entraObjectId.trim().toLowerCase()}`;
      return byIdentity.get(exactKey) ?? byIdentity.get(normKey);
    };
    return {
      managedTenantId: input.managedTenantId,
      ...(input.mappingId !== undefined ? { mappingId: input.mappingId } : {}),
      ...(input.expectedMappingRevision !== undefined
        ? { expectedMappingRevision: input.expectedMappingRevision }
        : {}),
      ...(input.expectedSiblingMappings !== undefined
        ? { expectedSiblingMappings: input.expectedSiblingMappings }
        : {}),
      ...(input.effectRegistry !== undefined ? { effectRegistry: input.effectRegistry } : {}),
      ...(input.syncRunId !== undefined ? { syncRunId: input.syncRunId } : {}),
      onPendingReconciliation: (issue) => {
        const source = resolveIdentitySource(issue.identity);
        counters.increment('failed');
        userIssues.push({
          severity: 'failure',
          stage: 'link',
          entraObjectId: issue.identity.entraObjectId,
          userPrincipalName: source?.userPrincipalName ?? null,
          displayName: source?.displayName ?? null,
          contactNameId: null,
          message: issue.message,
        });
        logger.warn(
          `Entra sync: legacy ${phase} inactivation skipped pending reconciliation identity, continuing`,
          {
            tenantId: input.tenantId,
            clientId: input.clientId,
            phase,
            entraObjectId: issue.identity.entraObjectId,
            code: issue.code,
            error: issue.message,
          }
        );
      },
      onIdentityError: ({ identity, error }) => {
        if (input.throwOnStaleTransitionError && isEntraStaleTransitionError(error)) {
          throw error;
        }
        const source = resolveIdentitySource(identity);
        const message = error instanceof Error ? error.message : String(error);
        counters.increment('failed');
        userIssues.push({
          severity: 'failure',
          stage: 'link',
          entraObjectId: identity.entraObjectId,
          userPrincipalName: source?.userPrincipalName ?? null,
          displayName: source?.displayName ?? null,
          contactNameId: null,
          message,
        });
        logger.warn(`Entra sync: legacy ${phase} inactivation failed, continuing`, {
          tenantId: input.tenantId,
          clientId: input.clientId,
          phase,
          entraObjectId: identity.entraObjectId,
          error: message,
        });
      },
    };
  };

  const recordLegacyInactivationError = (
    phase: 'disabled' | 'deleted' | 'excluded',
    identities: readonly EntraDisabledIdentityInput[],
    error: unknown
  ): void => {
    counters.increment('failed');
    const message = error instanceof Error ? error.message : String(error);
    const rawErrorObjectId =
      error &&
      typeof error === 'object' &&
      'details' in error &&
      error.details &&
      typeof (error.details as Record<string, unknown>).entraObjectId === 'string'
        ? String((error.details as Record<string, unknown>).entraObjectId).trim()
        : '';
    const errorObjectId = rawErrorObjectId.length > 0 ? rawErrorObjectId : null;
    const normalizedErrorObjectId = errorObjectId
      ? (normalizeEntraId(errorObjectId) ?? errorObjectId.toLowerCase())
      : null;
    const matchedSource = errorObjectId
      ? identities.find(
          (item) =>
            item.entraObjectId === errorObjectId ||
            (normalizeEntraId(item.entraObjectId) ?? item.entraObjectId.trim().toLowerCase()) ===
              normalizedErrorObjectId
        )
      : identities.length === 1
        ? identities[0]
        : undefined;
    userIssues.push({
      severity: 'failure',
      stage: 'link',
      entraObjectId: errorObjectId ?? matchedSource?.entraObjectId ?? 'unknown',
      userPrincipalName: matchedSource?.userPrincipalName ?? null,
      displayName: matchedSource?.displayName ?? null,
      contactNameId: null,
      message,
    });
    logger.warn(`Entra sync: legacy ${phase} inactivation failed, continuing`, {
      tenantId: input.tenantId,
      clientId: input.clientId,
      phase,
      entraObjectId: errorObjectId ?? matchedSource?.entraObjectId ?? null,
      error: message,
    });
  };

  const appendUnlinkedDepartureLegacyCandidates = async (
    refs: ReadonlyArray<EntraIdentityRef & { mailboxKind?: string | null }>,
    linkedEntries: ReadonlyArray<{ identity: EntraIdentityRef }>,
    options?: { excludeSharedMailboxes?: boolean }
  ): Promise<void> => {
    const linkedKeys = new Set(
      linkedEntries.map(
        (entry) =>
          normalizeEntraId(entry.identity.entraObjectId) ??
          entry.identity.entraObjectId.trim().toLowerCase()
      )
    );
    const unlinkedRefs = refs.filter((ref) => {
      const key = normalizeEntraId(ref.entraObjectId) ?? ref.entraObjectId.trim().toLowerCase();
      if (linkedKeys.has(key)) {
        return false;
      }
      if (options?.excludeSharedMailboxes && ref.mailboxKind === 'shared') {
        return false;
      }
      return true;
    });
    if (unlinkedRefs.length === 0) {
      return;
    }
    // Match live disableHandler/contactLifecycleTransitions foreign-owner checks:
    // skip any identity that already has a canonical entra_contact_links row
    // owned by a sibling client in the same Alga tenant.
    const nonForeignUnlinked = await excludeForeignOwnedEntraIdentities(
      input.tenantId,
      input.clientId,
      unlinkedRefs
    );
    if (nonForeignUnlinked.length === 0) {
      return;
    }
    const eligibleUnlinked = await excludeSharedMailboxEntraIdentities(
      input.tenantId,
      input.clientId,
      nonForeignUnlinked
    );
    for (const ref of eligibleUnlinked) {
      legacyPreviewCandidates.push({
        triggerKind: 'departure',
        entraObjectId: ref.entraObjectId,
        displayName: ref.displayName ?? null,
        email: ref.email ?? null,
        userPrincipalName: ref.userPrincipalName ?? null,
        clientIds: [input.clientId],
        contactNameIds: [],
      });
    }
  };

  if (input.departureTransitions !== undefined) {
    if (inactivationEnabled && input.departureTransitions.length > 0) {
      if (dryRun) {
        const departureByObjectKey = new Map<string, EntraSyncDepartureTransition>();
        for (const transition of input.departureTransitions) {
          const key =
            normalizeEntraId(transition.identity.entraObjectId) ??
            transition.identity.entraObjectId.trim().toLowerCase();
          departureByObjectKey.set(key, transition);
        }
        const disabledRefs = input.departureTransitions
          .filter((t) => t.departureReason === 'disabled')
          .map((t) => ({
            entraTenantId: t.identity.entraTenantId,
            entraObjectId: t.identity.entraObjectId,
            displayName: t.user.displayName,
            email: t.user.email,
            userPrincipalName: t.user.userPrincipalName,
            mailboxKind: t.user.mailboxKind,
          }));
        const deletedRefs = input.departureTransitions
          .filter((t) => t.departureReason === 'deleted')
          .map((t) => ({
            entraTenantId: t.identity.entraTenantId,
            entraObjectId: t.identity.entraObjectId,
            displayName: t.user.displayName,
            email: t.user.email,
            userPrincipalName: t.user.userPrincipalName,
            mailboxKind: t.user.mailboxKind,
          }));
        for (const [refs, reason] of [
          [disabledRefs, 'disabled_upstream'] as const,
          [deletedRefs, 'deleted_upstream'] as const,
        ]) {
          if (refs.length === 0) continue;
          const linked = await selectLinkedEntraIdentities(input.tenantId, input.clientId, refs);
          const contactIdsByEntry = linked.map((entry) => {
            if (entry.contactNameIds && entry.contactNameIds.length > 0) {
              return entry.contactNameIds;
            }
            const key =
              normalizeEntraId(entry.identity.entraObjectId) ??
              entry.identity.entraObjectId.trim().toLowerCase();
            const matched = departureByObjectKey.get(key);
            return matched?.priorOwner?.contactNameId ? [matched.priorOwner.contactNameId] : [];
          });
          const allContactIds = contactIdsByEntry.flat();
          const seatAssignmentsByContact =
            allContactIds.length > 0
              ? await previewLiveCoManagedSeatAssignmentsForContacts(
                  input.tenantId,
                  input.clientId,
                  allContactIds
                )
              : new Map<string, LiveCoManagedSeatAssignmentForContact[]>();
          for (let entryIndex = 0; entryIndex < linked.length; entryIndex += 1) {
            const entry = linked[entryIndex];
            for (let index = 0; index < entry.linkedContactCount; index += 1) {
              counters.increment('inactivated');
            }
            const seatAssignments = collectAssignmentsForContactIds(
              seatAssignmentsByContact,
              contactIdsByEntry[entryIndex]
            );
            const seatActions = recordCoManagedConsequences({
              assignments: seatAssignments,
              transitionKind: 'departure',
              reason,
              entraObjectId: entry.identity.entraObjectId,
              displayName: entry.identity.displayName ?? null,
              email: entry.identity.email ?? null,
              userPrincipalName: entry.identity.userPrincipalName ?? null,
            });
            preview?.push({
              bucket: 'mark_inactive',
              reason,
              entraObjectId: entry.identity.entraObjectId,
              displayName: entry.identity.displayName ?? null,
              email: entry.identity.email ?? null,
              userPrincipalName: entry.identity.userPrincipalName ?? null,
              ...(seatActions.length > 0 ? { coManagedSeatConsequences: seatActions } : {}),
            });
            legacyPreviewCandidates.push({
              triggerKind: 'departure',
              entraObjectId: entry.identity.entraObjectId,
              displayName: entry.identity.displayName ?? null,
              email: entry.identity.email ?? null,
              userPrincipalName: entry.identity.userPrincipalName ?? null,
              clientIds: [input.clientId],
              contactNameIds: contactIdsByEntry[entryIndex],
            });
          }
          await appendUnlinkedDepartureLegacyCandidates(refs, linked, {
            excludeSharedMailboxes: reason === 'disabled_upstream',
          });
        }
      } else {
        for (const departureTransition of input.departureTransitions) {
          try {
            const outcome = await applyEntraContactDeparture({
              tenantId: input.tenantId,
              managedTenantId: input.managedTenantId,
              clientId: input.clientId,
              transition: departureTransition,
              expectedSiblingMappings: input.expectedSiblingMappings,
              markInactiveWhenDisabled: inactivationEnabled,
              snapshotId: input.snapshotId,
              snapshotRevision: input.snapshotRevision,
              snapshotCollectedAt: input.snapshotCollectedAt,
              snapshotComplete: input.snapshotComplete,
              maxSnapshotAgeMs: input.maxSnapshotAgeMs,
              nowMs: input.nowMs,
              syncRunId: input.syncRunId ?? null,
              effectRegistry: input.effectRegistry,
            });
            if (outcome.deactivated) {
              counters.increment('inactivated');
            }
          } catch (error) {
            if (input.throwOnStaleTransitionError && isEntraStaleTransitionError(error)) {
              throw error;
            }
            counters.increment('failed');
            const message = error instanceof Error ? error.message : String(error);
            userIssues.push({
              severity: 'failure',
              stage: 'link',
              entraObjectId: departureTransition.user.entraObjectId,
              userPrincipalName: departureTransition.user.userPrincipalName,
              displayName: departureTransition.user.displayName,
              contactNameId: departureTransition.priorOwner?.contactNameId ?? null,
              message,
            });
            logger.warn('Entra sync: departure transition failed, continuing', {
              tenantId: input.tenantId,
              clientId: input.clientId,
              entraObjectId: departureTransition.user.entraObjectId,
              error: message,
            });
          }
        }
      }
    }
  } else {
    const disabledIdentities = inactivationEnabled ? input.disabledIdentities || [] : [];
    if (disabledIdentities.length > 0) {
      if (dryRun) {
        // Only identities with a contact behind them: a disabled account that was
        // never synced here has nothing to mark, and listing it would promise a
        // change the run cannot make.
        const linked = await selectLinkedEntraIdentities(input.tenantId, input.clientId, disabledIdentities);
        const allContactIds = linked.flatMap((entry) => entry.contactNameIds ?? []);
        const seatAssignmentsByContact =
          allContactIds.length > 0
            ? await previewLiveCoManagedSeatAssignmentsForContacts(
                input.tenantId,
                input.clientId,
                allContactIds
              )
            : new Map<string, LiveCoManagedSeatAssignmentForContact[]>();
        for (const entry of linked) {
          for (let index = 0; index < entry.linkedContactCount; index += 1) {
            counters.increment('inactivated');
          }
          const seatAssignments = collectAssignmentsForContactIds(
            seatAssignmentsByContact,
            entry.contactNameIds ?? []
          );
          const seatActions = recordCoManagedConsequences({
            assignments: seatAssignments,
            transitionKind: 'departure',
            reason: 'disabled_upstream',
            entraObjectId: entry.identity.entraObjectId,
            displayName: entry.identity.displayName ?? null,
            email: entry.identity.email ?? null,
            userPrincipalName: entry.identity.userPrincipalName ?? null,
          });
          preview?.push({
            bucket: 'mark_inactive',
            reason: 'disabled_upstream',
            entraObjectId: entry.identity.entraObjectId,
            displayName: entry.identity.displayName ?? null,
            email: entry.identity.email ?? null,
            userPrincipalName: entry.identity.userPrincipalName ?? null,
            ...(seatActions.length > 0 ? { coManagedSeatConsequences: seatActions } : {}),
          });
          legacyPreviewCandidates.push({
            triggerKind: 'departure',
            entraObjectId: entry.identity.entraObjectId,
            displayName: entry.identity.displayName ?? null,
            email: entry.identity.email ?? null,
            userPrincipalName: entry.identity.userPrincipalName ?? null,
            clientIds: [input.clientId],
            contactNameIds: entry.contactNameIds ?? [],
          });
        }
        await appendUnlinkedDepartureLegacyCandidates(disabledIdentities, linked, {
          excludeSharedMailboxes: true,
        });
      } else {
        try {
          const inactivated = await markDisabledEntraUsersInactive(
            input.tenantId,
            input.clientId,
            disabledIdentities.map((identity) => ({
              entraTenantId: identity.entraTenantId,
              entraObjectId: identity.entraObjectId,
              ...(identity.email !== undefined ? { email: identity.email } : {}),
              ...(identity.userPrincipalName !== undefined
                ? { userPrincipalName: identity.userPrincipalName }
                : {}),
              ...(identity.displayName !== undefined ? { displayName: identity.displayName } : {}),
            })),
            buildLegacyInactivationOptions('disabled', disabledIdentities)
          );
          for (let index = 0; index < inactivated; index += 1) {
            counters.increment('inactivated');
          }
        } catch (error) {
          if (input.throwOnStaleTransitionError && isEntraStaleTransitionError(error)) {
            throw error;
          }
          recordLegacyInactivationError('disabled', disabledIdentities, error);
        }
      }
    }

    const deletedIdentities = inactivationEnabled ? input.deletedIdentities || [] : [];
    if (deletedIdentities.length > 0) {
      if (dryRun) {
        const linked = await selectLinkedEntraIdentities(input.tenantId, input.clientId, deletedIdentities);
        const allContactIds = linked.flatMap((entry) => entry.contactNameIds ?? []);
        const seatAssignmentsByContact =
          allContactIds.length > 0
            ? await previewLiveCoManagedSeatAssignmentsForContacts(
                input.tenantId,
                input.clientId,
                allContactIds
              )
            : new Map<string, LiveCoManagedSeatAssignmentForContact[]>();
        for (const entry of linked) {
          for (let index = 0; index < entry.linkedContactCount; index += 1) {
            counters.increment('inactivated');
          }
          const seatAssignments = collectAssignmentsForContactIds(
            seatAssignmentsByContact,
            entry.contactNameIds ?? []
          );
          const seatActions = recordCoManagedConsequences({
            assignments: seatAssignments,
            transitionKind: 'departure',
            reason: 'deleted_upstream',
            entraObjectId: entry.identity.entraObjectId,
            displayName: entry.identity.displayName ?? null,
            email: entry.identity.email ?? null,
            userPrincipalName: entry.identity.userPrincipalName ?? null,
          });
          preview?.push({
            bucket: 'mark_inactive',
            reason: 'deleted_upstream',
            entraObjectId: entry.identity.entraObjectId,
            displayName: entry.identity.displayName ?? null,
            email: entry.identity.email ?? null,
            userPrincipalName: entry.identity.userPrincipalName ?? null,
            ...(seatActions.length > 0 ? { coManagedSeatConsequences: seatActions } : {}),
          });
          legacyPreviewCandidates.push({
            triggerKind: 'departure',
            entraObjectId: entry.identity.entraObjectId,
            displayName: entry.identity.displayName ?? null,
            email: entry.identity.email ?? null,
            userPrincipalName: entry.identity.userPrincipalName ?? null,
            clientIds: [input.clientId],
            contactNameIds: entry.contactNameIds ?? [],
          });
        }
        await appendUnlinkedDepartureLegacyCandidates(deletedIdentities, linked);
      } else {
        try {
          const inactivated = await markDeletedEntraUsersInactive(
            input.tenantId,
            input.clientId,
            deletedIdentities.map((identity) => ({
              entraTenantId: identity.entraTenantId,
              entraObjectId: identity.entraObjectId,
              ...(identity.email !== undefined ? { email: identity.email } : {}),
              ...(identity.userPrincipalName !== undefined
                ? { userPrincipalName: identity.userPrincipalName }
                : {}),
              ...(identity.displayName !== undefined ? { displayName: identity.displayName } : {}),
            })),
            buildLegacyInactivationOptions('deleted', deletedIdentities)
          );
          for (let index = 0; index < inactivated; index += 1) {
            counters.increment('inactivated');
          }
        } catch (error) {
          if (input.throwOnStaleTransitionError && isEntraStaleTransitionError(error)) {
            throw error;
          }
          recordLegacyInactivationError('deleted', deletedIdentities, error);
        }
      }
    }
  }

  if (input.exclusionTransitions !== undefined) {
    const eligibleExclusions = input.exclusionTransitions.filter((t) =>
      isExclusionReasonDeactivatable(t.unassignedReason, t.exclusionReason)
    );
    const deactivatableTransitions = eligibleExclusions.filter(
      (t) => t.deactivateExcludedContacts && t.priorMappingDeactivatePolicy
    );
    const retainedTransitions = eligibleExclusions.filter(
      (t) => !t.deactivateExcludedContacts && !t.priorMappingDeactivatePolicy
    );

    if (deactivatableTransitions.length > 0) {
      const refs = deactivatableTransitions.map((t) => ({
        entraTenantId: t.identity.entraTenantId,
        entraObjectId: t.identity.entraObjectId,
        displayName: t.user.displayName,
        email: t.user.email,
        userPrincipalName: t.user.userPrincipalName,
        reason: t.exclusionReason,
      }));
      const linked = await selectDeactivatableExcludedEntraIdentities(
        input.tenantId,
        input.clientId,
        refs
      );
      const linkedCount = linked.reduce((total, entry) => total + entry.linkedContactCount, 0);
      const everyUserExcluded =
        input.directoryEligibleUserCount !== undefined
          ? (input.enabledSourceUserCount ?? 0) > 0 && input.directoryEligibleUserCount === 0
          : (input.enabledSourceUserCount ?? 0) > 0 && input.users.length === 0;
      if (everyUserExcluded && linkedCount > 0) {
        warnings.push(
          'Excluded contacts were left active because the filter excludes every enabled user and linked contacts exist.'
        );
      } else if (dryRun) {
        const exclusionByObjectKey = new Map<string, EntraSyncExclusionTransition>();
        for (const transition of deactivatableTransitions) {
          const key =
            normalizeEntraId(transition.identity.entraObjectId) ??
            transition.identity.entraObjectId.trim().toLowerCase();
          exclusionByObjectKey.set(key, transition);
        }
        const contactIdsByEntry = linked.map((entry) => {
          if (entry.contactNameIds && entry.contactNameIds.length > 0) {
            return entry.contactNameIds;
          }
          const key =
            normalizeEntraId(entry.identity.entraObjectId) ??
            entry.identity.entraObjectId.trim().toLowerCase();
          const matched = exclusionByObjectKey.get(key);
          return matched?.priorOwner?.contactNameId ? [matched.priorOwner.contactNameId] : [];
        });
        const allContactIds = contactIdsByEntry.flat();
        const seatAssignmentsByContact =
          allContactIds.length > 0
            ? await previewLiveCoManagedSeatAssignmentsForContacts(
                input.tenantId,
                input.clientId,
                allContactIds
              )
            : new Map<string, LiveCoManagedSeatAssignmentForContact[]>();
        for (let entryIndex = 0; entryIndex < linked.length; entryIndex += 1) {
          const entry = linked[entryIndex];
          for (let index = 0; index < entry.linkedContactCount; index += 1) {
            counters.increment('inactivated');
          }
          excludedContactsOutOfScope += entry.linkedContactCount;
          const seatAssignments = collectAssignmentsForContactIds(
            seatAssignmentsByContact,
            contactIdsByEntry[entryIndex]
          );
          const seatActions = recordCoManagedConsequences({
            assignments: seatAssignments,
            transitionKind: 'exclusion',
            reason: 'excluded_by_filter',
            entraObjectId: entry.identity.entraObjectId,
            displayName: entry.identity.displayName ?? null,
            email: entry.identity.email ?? null,
            userPrincipalName: entry.identity.userPrincipalName ?? null,
          });
          preview?.push({
            bucket: 'mark_inactive',
            reason: 'excluded_by_filter',
            entraObjectId: entry.identity.entraObjectId,
            displayName: entry.identity.displayName ?? null,
            email: entry.identity.email ?? null,
            userPrincipalName: entry.identity.userPrincipalName ?? null,
            ...(seatActions.length > 0 ? { coManagedSeatConsequences: seatActions } : {}),
          });
          legacyPreviewCandidates.push({
            triggerKind: 'exclusion',
            entraObjectId: entry.identity.entraObjectId,
            displayName: entry.identity.displayName ?? null,
            email: entry.identity.email ?? null,
            userPrincipalName: entry.identity.userPrincipalName ?? null,
            clientIds: [input.clientId],
            contactNameIds: contactIdsByEntry[entryIndex],
          });
        }
      } else {
        for (const transition of deactivatableTransitions) {
          try {
            const outcome = await applyEntraContactExclusion({
              tenantId: input.tenantId,
              managedTenantId: input.managedTenantId,
              transition,
              expectedSiblingMappings: input.expectedSiblingMappings,
              snapshotId: input.snapshotId,
              snapshotRevision: input.snapshotRevision,
              snapshotCollectedAt: input.snapshotCollectedAt,
              snapshotComplete: input.snapshotComplete,
              maxSnapshotAgeMs: input.maxSnapshotAgeMs,
              nowMs: input.nowMs,
              syncRunId: input.syncRunId ?? null,
              effectRegistry: input.effectRegistry,
            });
            if (outcome.deactivated) {
              counters.increment('inactivated');
              excludedContactsOutOfScope += 1;
            }
          } catch (error) {
            if (input.throwOnStaleTransitionError && isEntraStaleTransitionError(error)) {
              throw error;
            }
            counters.increment('failed');
            const message = error instanceof Error ? error.message : String(error);
            userIssues.push({
              severity: 'failure',
              stage: 'link',
              entraObjectId: transition.user.entraObjectId,
              userPrincipalName: transition.user.userPrincipalName,
              displayName: transition.user.displayName,
              contactNameId: transition.priorOwner?.contactNameId ?? null,
              message,
            });
            logger.warn('Entra sync: exclusion transition failed, continuing', {
              tenantId: input.tenantId,
              clientId: input.clientId,
              entraObjectId: transition.user.entraObjectId,
              error: message,
            });
          }
        }
      }
    }

    if (retainedTransitions.length > 0) {
      let retainedSurfacedCount = 0;
      if (dryRun) {
        retainedSurfacedCount = retainedTransitions.length;
        excludedContactsOutOfScope += retainedSurfacedCount;
      } else {
        for (const transition of retainedTransitions) {
          try {
            const outcome = await applyEntraContactExclusion({
              tenantId: input.tenantId,
              managedTenantId: input.managedTenantId,
              transition,
              expectedSiblingMappings: input.expectedSiblingMappings,
              snapshotId: input.snapshotId,
              snapshotRevision: input.snapshotRevision,
              snapshotCollectedAt: input.snapshotCollectedAt,
              snapshotComplete: input.snapshotComplete,
              maxSnapshotAgeMs: input.maxSnapshotAgeMs,
              nowMs: input.nowMs,
              syncRunId: input.syncRunId ?? null,
              effectRegistry: input.effectRegistry,
            });
            if (outcome.discrepancySurfaced) {
              retainedSurfacedCount += 1;
              excludedContactsOutOfScope += 1;
            }
          } catch (error) {
            if (input.throwOnStaleTransitionError && isEntraStaleTransitionError(error)) {
              throw error;
            }
            counters.increment('failed');
            const message = error instanceof Error ? error.message : String(error);
            userIssues.push({
              severity: 'failure',
              stage: 'link',
              entraObjectId: transition.user.entraObjectId,
              userPrincipalName: transition.user.userPrincipalName,
              displayName: transition.user.displayName,
              contactNameId: transition.priorOwner?.contactNameId ?? null,
              message,
            });
            logger.warn('Entra sync: retained exclusion transition failed, continuing', {
              tenantId: input.tenantId,
              clientId: input.clientId,
              entraObjectId: transition.user.entraObjectId,
              error: message,
            });
          }
        }
      }
      if (retainedSurfacedCount > 0) {
        warnings.push(
          `${retainedSurfacedCount} excluded Entra contact(s) were retained active per mapping policy and surfaced for review.`
        );
      }
    }
  } else {
    const allowedExcludedIdentities = input.deactivateExcludedContacts
      ? (input.excludedIdentities || []).filter(
          (item) =>
            item.reason === 'no_matching_rule' ||
            DEACTIVATABLE_EXCLUSION_REASONS.includes(
              item.reason as (typeof DEACTIVATABLE_EXCLUSION_REASONS)[number]
            )
        )
      : [];
    if (allowedExcludedIdentities.length > 0) {
      const linked = await selectDeactivatableExcludedEntraIdentities(
        input.tenantId,
        input.clientId,
        allowedExcludedIdentities
      );
      const linkedCount = linked.reduce((total, entry) => total + entry.linkedContactCount, 0);
      const everyUserExcluded =
        input.directoryEligibleUserCount !== undefined
          ? (input.enabledSourceUserCount ?? 0) > 0 && input.directoryEligibleUserCount === 0
          : (input.enabledSourceUserCount ?? 0) > 0 && input.users.length === 0;
      if (everyUserExcluded && linkedCount > 0) {
        warnings.push('Excluded contacts were left active because the filter excludes every enabled user and linked contacts exist.');
      } else if (dryRun) {
        const allContactIds = linked.flatMap((entry) => entry.contactNameIds ?? []);
        const seatAssignmentsByContact =
          allContactIds.length > 0
            ? await previewLiveCoManagedSeatAssignmentsForContacts(
                input.tenantId,
                input.clientId,
                allContactIds
              )
            : new Map<string, LiveCoManagedSeatAssignmentForContact[]>();
        for (const entry of linked) {
          for (let index = 0; index < entry.linkedContactCount; index += 1) counters.increment('inactivated');
          excludedContactsOutOfScope += entry.linkedContactCount;
          const seatAssignments = collectAssignmentsForContactIds(
            seatAssignmentsByContact,
            entry.contactNameIds ?? []
          );
          const seatActions = recordCoManagedConsequences({
            assignments: seatAssignments,
            transitionKind: 'exclusion',
            reason: 'excluded_by_filter',
            entraObjectId: entry.identity.entraObjectId,
            displayName: entry.identity.displayName ?? null,
            email: entry.identity.email ?? null,
            userPrincipalName: entry.identity.userPrincipalName ?? null,
          });
          preview?.push({
            bucket: 'mark_inactive',
            reason: 'excluded_by_filter',
            entraObjectId: entry.identity.entraObjectId,
            displayName: entry.identity.displayName ?? null,
            email: entry.identity.email ?? null,
            userPrincipalName: entry.identity.userPrincipalName ?? null,
            ...(seatActions.length > 0 ? { coManagedSeatConsequences: seatActions } : {}),
          });
          legacyPreviewCandidates.push({
            triggerKind: 'exclusion',
            entraObjectId: entry.identity.entraObjectId,
            displayName: entry.identity.displayName ?? null,
            email: entry.identity.email ?? null,
            userPrincipalName: entry.identity.userPrincipalName ?? null,
            clientIds: [input.clientId],
            contactNameIds: entry.contactNameIds ?? [],
          });
        }
      } else {
        try {
          const inactivated = await markExcludedEntraUsersInactive(
            input.tenantId,
            input.clientId,
            allowedExcludedIdentities,
            buildLegacyInactivationOptions('excluded', allowedExcludedIdentities)
          );
          for (let index = 0; index < inactivated; index += 1) counters.increment('inactivated');
          excludedContactsOutOfScope += inactivated;
        } catch (error) {
          if (input.throwOnStaleTransitionError && isEntraStaleTransitionError(error)) {
            throw error;
          }
          recordLegacyInactivationError('excluded', allowedExcludedIdentities, error);
        }
      }
    }
  }

  const legacyCoManagedSeatReviews = dryRun
    ? legacyPreviewCandidates.length > 0
      ? await previewSuspectLegacyCoManagedSeatReviewsForCandidates(
          input.tenantId,
          legacyPreviewCandidates
        )
      : createEmptyEntraLegacyCoManagedSeatReviewSummary()
    : undefined;

  return {
    dryRun,
    counters: counters.toJSON(),
    userIssues,
    ...(warnings.length ? { warnings } : {}),
    ...(preview ? { preview } : {}),
    ...(dryRun
      ? {
          coManagedSeatConsequences: summarizeEntraCoManagedSeatConsequences(coManagedConsequences),
          legacyCoManagedSeatReviews,
        }
      : {}),
    excludedContactsOutOfScope,
  };
}
