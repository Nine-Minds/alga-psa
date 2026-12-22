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
import { normalizeEntraId } from '../ownership';
import {
  queueEntraPortalConflict,
  type EntraPortalConflictType,
} from '../reconciliationQueueService';
import {
  markDeletedEntraUsersInactive,
  markDisabledEntraUsersInactive,
  markExcludedEntraUsersInactive,
  selectDeactivatableExcludedEntraIdentities,
  selectLinkedEntraIdentities,
  type EntraIdentityRef,
} from './disableHandler';

/** What the sync would do to one identity, in the operator's terms. */
export type EntraSyncPreviewBucket =
  | 'create'
  | 'link'
  | 'needs_decision'
  | 'no_change'
  | 'mark_inactive';

export interface EntraSyncPreviewIdentity {
  bucket: EntraSyncPreviewBucket;
  reason?:
    | 'excluded_by_filter'
    | 'disabled_upstream'
    | 'deleted_upstream'
    | 'ownership_conflict';
  entraObjectId: string;
  displayName: string | null;
  email: string | null;
  userPrincipalName: string | null;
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
}

export interface ExecuteEntraSyncResult {
  dryRun: boolean;
  counters: EntraTenantSyncCounters;
  /** Per-user failures and field notices, in user order. */
  userIssues: EntraSyncUserIssue[];
  /** Per-identity classification. Only collected on a dry run. */
  preview?: EntraSyncPreviewIdentity[];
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
  }
): Promise<void> {
  const { dryRun, counters, preview, issues } = ctx;
  let userWithEntitlement: EntraSyncUser = user;
  if (input.portalEntitlement) {
    const normalizedInputGroupId = normalizeEntraId(input.portalEntitlement.groupId);
    const normalizedUserGroupId = normalizeEntraId(user.clientPortalEntitlement?.groupId ?? null);
    const inputMembershipMode = input.portalEntitlement.membershipMode;
    const userMembershipMode = user.clientPortalEntitlement?.membershipMode ?? 'transitive';
    const entitlementMatchesInput =
      normalizedInputGroupId !== null &&
      normalizedUserGroupId === normalizedInputGroupId &&
      userMembershipMode === inputMembershipMode;
    userWithEntitlement = {
      ...user,
      clientPortalEntitlement: {
        groupId: input.portalEntitlement.groupId,
        membershipMode: input.portalEntitlement.membershipMode,
        isMember: entitlementMatchesInput ? (user.clientPortalEntitlement?.isMember ?? null) : null,
      },
    };
  }
  ctx.progress.stage = 'match';
  const linkGuard: EntraContactLinkWriteGuard = {
    managedTenantId: input.managedTenantId,
    mappingId: input.mappingId,
    expectedMappingRevision: input.expectedMappingRevision,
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
        true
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
        false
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
    counters.increment('created');
    issues.push(...phoneNoticeIssues(user, 'create', null));
    preview?.push(describeUser(user, 'create'));
  } else {
    const createdContact = await createContactForEntraUser(
      input.tenantId,
      input.clientId,
      userWithEntitlement,
      input.fieldSyncConfig,
      linkGuard
    );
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
        false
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
  const warnings: string[] = [];
  const userIssues: EntraSyncUserIssue[] = [];
  let excludedContactsOutOfScope = 0;

  for (const user of input.users) {
    const progress: { stage: EntraSyncUserIssueStage; contactNameId: string | null } = {
      stage: 'match',
      contactNameId: null,
    };
    const issues: EntraSyncUserIssue[] = [];
    try {
      await syncOneEntraUser(input, user, { dryRun, counters, preview, progress, issues });
      userIssues.push(...issues);
    } catch (error) {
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
  const disabledIdentities = inactivationEnabled ? input.disabledIdentities || [] : [];
  if (disabledIdentities.length > 0) {
    if (dryRun) {
      // Only identities with a contact behind them: a disabled account that was
      // never synced here has nothing to mark, and listing it would promise a
      // change the run cannot make.
      const linked = await selectLinkedEntraIdentities(input.tenantId, input.clientId, disabledIdentities);
      for (const entry of linked) {
        for (let index = 0; index < entry.linkedContactCount; index += 1) {
          counters.increment('inactivated');
        }
        preview?.push({
          bucket: 'mark_inactive',
          reason: 'disabled_upstream',
          entraObjectId: entry.identity.entraObjectId,
          displayName: entry.identity.displayName ?? null,
          email: entry.identity.email ?? null,
          userPrincipalName: entry.identity.userPrincipalName ?? null,
        });
      }
    } else {
      const inactivated = await markDisabledEntraUsersInactive(
        input.tenantId,
        input.clientId,
        disabledIdentities.map((identity) => ({
          entraTenantId: identity.entraTenantId,
          entraObjectId: identity.entraObjectId,
        }))
      );
      for (let index = 0; index < inactivated; index += 1) {
        counters.increment('inactivated');
      }
    }
  }

  const deletedIdentities = inactivationEnabled ? input.deletedIdentities || [] : [];
  if (deletedIdentities.length > 0) {
    if (dryRun) {
      const linked = await selectLinkedEntraIdentities(input.tenantId, input.clientId, deletedIdentities);
      for (const entry of linked) {
        for (let index = 0; index < entry.linkedContactCount; index += 1) {
          counters.increment('inactivated');
        }
        preview?.push({
          bucket: 'mark_inactive',
          reason: 'deleted_upstream',
          entraObjectId: entry.identity.entraObjectId,
          displayName: entry.identity.displayName ?? null,
          email: entry.identity.email ?? null,
          userPrincipalName: entry.identity.userPrincipalName ?? null,
        });
      }
    } else {
      const inactivated = await markDeletedEntraUsersInactive(
        input.tenantId,
        input.clientId,
        deletedIdentities.map((identity) => ({
          entraTenantId: identity.entraTenantId,
          entraObjectId: identity.entraObjectId,
        }))
      );
      for (let index = 0; index < inactivated; index += 1) {
        counters.increment('inactivated');
      }
    }
  }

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
      for (const entry of linked) {
        for (let index = 0; index < entry.linkedContactCount; index += 1) counters.increment('inactivated');
        excludedContactsOutOfScope += entry.linkedContactCount;
        preview?.push({ bucket: 'mark_inactive', reason: 'excluded_by_filter', entraObjectId: entry.identity.entraObjectId, displayName: entry.identity.displayName ?? null, email: entry.identity.email ?? null, userPrincipalName: entry.identity.userPrincipalName ?? null });
      }
    } else {
      const inactivated = await markExcludedEntraUsersInactive(
        input.tenantId,
        input.clientId,
        allowedExcludedIdentities
      );
      for (let index = 0; index < inactivated; index += 1) counters.increment('inactivated');
      excludedContactsOutOfScope = inactivated;
    }
  }

  return {
    dryRun,
    counters: counters.toJSON(),
    userIssues,
    ...(warnings.length ? { warnings } : {}),
    ...(preview ? { preview } : {}),
    excludedContactsOutOfScope,
  };
}
