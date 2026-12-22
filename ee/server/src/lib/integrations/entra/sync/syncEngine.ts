import type { EntraSyncUser } from './types';
import { DEACTIVATABLE_EXCLUSION_REASONS } from './userFilterPipeline';
import { EntraSyncResultAggregator } from './syncResultAggregator';
import { findContactMatchesByEmail } from './contactMatcher';
import { shouldReactivateInactiveMatch } from './inactiveMatchPolicy';
import {
  createContactForEntraUser,
  linkExistingMatchedContact,
  previewLinkedContactChange,
  previewUnmatchedEntraUser,
  queueAmbiguousContactMatch,
  reactivateExcludedEntraContact,
  reactivateDisabledSharedMailboxContact,
} from './contactReconciler';
import {
  evaluateClientPortalProvisioningEligibility,
  handleEligibleClientPortalProvisioning,
  handleIneligibleClientPortalLifecycle,
} from './clientPortalProvisioning';
import { publishWorkflowManagedPortalProvisioningEvent } from './workflowManagedProvisioning';
import {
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
  /** The email already belongs to a contact at another client: queued for an operator, not linked. */
  | 'conflict'
  | 'no_change'
  | 'mark_inactive';

export interface EntraSyncPreviewIdentity {
  bucket: EntraSyncPreviewBucket;
  reason?: 'excluded_by_filter' | 'disabled_upstream';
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

export interface ExecuteEntraSyncInput {
  tenantId: string;
  clientId: string;
  managedTenantId: string | null;
  users: EntraSyncUser[];
  portalEntitlement?: {
    provisioningMode: 'disabled' | 'built_in' | 'workflow_managed';
    groupId: string | null;
    membershipMode: 'transitive';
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
  excludedIdentities?: EntraExcludedIdentityInput[];
  deactivateExcludedContacts?: boolean;
  enabledSourceUserCount?: number;
  entraTenantId?: string;
}

export interface ExecuteEntraSyncResult {
  dryRun: boolean;
  counters: {
    created: number;
    linked: number;
    updated: number;
    ambiguous: number;
    /** Skipped because the email is owned by a contact at another client (queued for review). */
    conflict: number;
    /** Skipped because an operator already dismissed the identity's review item; not waiting for review. */
    dismissed: number;
    inactivated: number;
    skipped: number;
  };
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

/**
 * An identity whose review item an operator already dismissed is not waiting for anyone.
 * It is still skipped, but counting it as ambiguous/conflict would keep telling operators
 * to review something that is no longer in the queue.
 */
function reviewQueueCounter(
  reason: 'ambiguous' | 'conflict',
  dismissed: boolean
): 'ambiguous' | 'conflict' | 'dismissed' {
  return dismissed ? 'dismissed' : reason;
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

export async function executeEntraSync(
  input: ExecuteEntraSyncInput
): Promise<ExecuteEntraSyncResult> {
  const dryRun = Boolean(input.dryRun);
  const counters = new EntraSyncResultAggregator();
  const preview: EntraSyncPreviewIdentity[] | undefined = dryRun ? [] : undefined;
  const warnings: string[] = [];
  let excludedContactsOutOfScope = 0;

  for (const user of input.users) {
    const userWithEntitlement: EntraSyncUser = input.portalEntitlement
      ? {
          ...user,
          clientPortalEntitlement: {
            groupId: input.portalEntitlement.groupId,
            membershipMode: input.portalEntitlement.membershipMode,
            isMember: user.clientPortalEntitlement?.isMember ?? null,
          },
        }
      : user;
    const candidates = await findContactMatchesByEmail(input.tenantId, input.clientId, userWithEntitlement);

    if (candidates.length > 1) {
      if (dryRun) {
        counters.increment('ambiguous');
        preview?.push(describeUser(user, 'needs_decision'));
      } else {
        const queued = await queueAmbiguousContactMatch(
          input.tenantId,
          input.clientId,
          input.managedTenantId,
          userWithEntitlement,
          candidates
        );
        counters.increment(reviewQueueCounter('ambiguous', queued.dismissed));
      }
      continue;
    }

    if (candidates.length === 1) {
      counters.increment('linked');
      if (dryRun) {
        // The preview answers "would this change anything?" with the same rule
        // the real run applies, so the counts match on unchanged data.
        const outcome = await previewLinkedContactChange(
          input.tenantId,
          candidates[0],
          user,
          input.fieldSyncConfig
        );
        const wouldReactivateExcluded = await reactivateExcludedEntraContact(input.tenantId, candidates[0].contactNameId, true);
        const wouldRecoverSharedMailbox = userWithEntitlement.mailboxKind === 'shared'
          && await reactivateDisabledSharedMailboxContact(input.tenantId, candidates[0].contactNameId, true);
        const wouldReactivateInactive = shouldReactivateInactiveMatch(candidates[0].isInactive, userWithEntitlement);
        const wouldRecover = wouldReactivateExcluded || wouldRecoverSharedMailbox || wouldReactivateInactive;
        if (outcome.fieldsWouldChange || wouldRecover) counters.increment('updated');
        preview?.push(
          describeUser(
            user,
            outcome.alreadyLinked && !outcome.fieldsWouldChange && !wouldRecover ? 'no_change' : 'link'
          )
        );
      } else {
        const linkedContact = await linkExistingMatchedContact(
          input.tenantId,
          input.clientId,
          candidates[0],
          userWithEntitlement,
          input.fieldSyncConfig
        );
        // `updated` counts contacts whose values the field-sync rules actually
        // changed. A link that overwrote nothing is a link and nothing more.
        const reactivatedExcluded = await reactivateExcludedEntraContact(input.tenantId, linkedContact.contactNameId, false);
        if (linkedContact.fieldsUpdated || linkedContact.recovered || reactivatedExcluded) counters.increment('updated');
        const eligibility = evaluateClientPortalProvisioningEligibility(
          userWithEntitlement,
          input.portalEntitlement
        );
        // A shared mailbox is never eligible for portal provisioning, including
        // workflow-managed provisioning and existing-contact lifecycle actions.
        if (userWithEntitlement.mailboxKind !== 'shared' && eligibility.eligible) {
          const provisioning = await handleEligibleClientPortalProvisioning(
            {
              tenantId: input.tenantId,
              clientId: input.clientId,
              managedTenantId: input.managedTenantId,
              contactNameId: linkedContact.contactNameId,
              defaultRoleName: input.portalEntitlement?.defaultRoleName || 'User',
            },
            userWithEntitlement
          );
          if (provisioning.outcome === 'skipped_conflict') {
            counters.increment('skipped');
          }
        } else if (userWithEntitlement.mailboxKind !== 'shared' && eligibility.reason === 'workflow_managed') {
          await publishWorkflowManagedPortalProvisioningEvent(
            {
              tenantId: input.tenantId,
              clientId: input.clientId,
              managedTenantId: input.managedTenantId,
              contactNameId: linkedContact.contactNameId,
              defaultRoleName: input.portalEntitlement?.defaultRoleName || 'User',
              syncRunId: input.syncRunId,
              workflowTarget: input.portalEntitlement?.workflowTarget,
              workflowConfig: input.portalEntitlement?.workflowConfig || null,
            },
            userWithEntitlement
          );
        } else if (userWithEntitlement.mailboxKind !== 'shared') {
          const lifecycle = await handleIneligibleClientPortalLifecycle(
            {
              tenantId: input.tenantId,
              clientId: input.clientId,
              managedTenantId: input.managedTenantId,
              contactNameId: linkedContact.contactNameId,
              defaultRoleName: input.portalEntitlement?.defaultRoleName || 'User',
            },
            userWithEntitlement,
            eligibility,
            {
              deactivateOnEntitlementRemoval:
                input.portalEntitlement?.deactivateOnEntitlementRemoval,
            }
          );
          if (lifecycle.outcome === 'deactivated') {
            counters.increment('inactivated');
          }
        }
      }
      continue;
    }

    if (dryRun) {
      // The same decision the real run applies, read-only, so the preview never promises
      // a create the run would refuse, or a change to a contact the run will not touch.
      const decision = await previewUnmatchedEntraUser(input.tenantId, input.clientId, userWithEntitlement);
      if (decision.kind === 'conflict') {
        counters.increment('conflict');
        preview?.push(describeUser(user, 'conflict'));
      } else if (decision.kind === 'linked_identity' && decision.outsideSyncedClient) {
        counters.increment('linked');
        preview?.push(describeUser(user, 'no_change'));
      } else if (decision.kind === 'linked_identity' || decision.kind === 'same_client_owner') {
        counters.increment('linked');
        preview?.push(describeUser(user, 'link'));
      } else {
        counters.increment('created');
        preview?.push(describeUser(user, 'create'));
      }
    } else {
      const createdContact = await createContactForEntraUser(
        input.tenantId,
        input.clientId,
        userWithEntitlement,
        input.managedTenantId
      );
      if (createdContact.action === 'conflict') {
        // Queued for an operator (or already dismissed by one). Counted so the run report
        // shows the skip, then on to the next user.
        counters.increment(reviewQueueCounter('conflict', createdContact.dismissed));
        continue;
      }
      counters.increment(createdContact.action === 'linked' ? 'linked' : 'created');
      if (createdContact.outsideSyncedClient) {
        // Linked to a contact at another client (an operator's "link anyway"). This client's
        // sync accounts for the identity but never changes that contact or its portal access.
        continue;
      }
      const reactivatedExcluded = createdContact.action === 'linked'
        && await reactivateExcludedEntraContact(input.tenantId, createdContact.contactNameId, false);
      if (createdContact.action === 'linked' && (createdContact.recovered || reactivatedExcluded)) counters.increment('updated');
      const eligibility = evaluateClientPortalProvisioningEligibility(
        userWithEntitlement,
        input.portalEntitlement
      );
      if (userWithEntitlement.mailboxKind !== 'shared' && eligibility.eligible) {
        const provisioning = await handleEligibleClientPortalProvisioning(
          {
            tenantId: input.tenantId,
            clientId: input.clientId,
            managedTenantId: input.managedTenantId,
            contactNameId: createdContact.contactNameId,
            defaultRoleName: input.portalEntitlement?.defaultRoleName || 'User',
          },
          userWithEntitlement
        );
        if (provisioning.outcome === 'skipped_conflict') {
          counters.increment('skipped');
        }
      } else if (userWithEntitlement.mailboxKind !== 'shared' && eligibility.reason === 'workflow_managed') {
        await publishWorkflowManagedPortalProvisioningEvent(
          {
            tenantId: input.tenantId,
            clientId: input.clientId,
            managedTenantId: input.managedTenantId,
            contactNameId: createdContact.contactNameId,
            defaultRoleName: input.portalEntitlement?.defaultRoleName || 'User',
            syncRunId: input.syncRunId,
            workflowTarget: input.portalEntitlement?.workflowTarget,
            workflowConfig: input.portalEntitlement?.workflowConfig || null,
          },
          userWithEntitlement
        );
      } else if (userWithEntitlement.mailboxKind !== 'shared') {
        const lifecycle = await handleIneligibleClientPortalLifecycle(
          {
            tenantId: input.tenantId,
            clientId: input.clientId,
            managedTenantId: input.managedTenantId,
            contactNameId: createdContact.contactNameId,
            defaultRoleName: input.portalEntitlement?.defaultRoleName || 'User',
          },
          userWithEntitlement,
          eligibility,
          {
            deactivateOnEntitlementRemoval:
              input.portalEntitlement?.deactivateOnEntitlementRemoval,
          }
        );
        if (lifecycle.outcome === 'deactivated') {
          counters.increment('inactivated');
        }
      }
    }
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
      const linked = await selectLinkedEntraIdentities(input.tenantId, disabledIdentities, input.clientId);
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
        disabledIdentities.map((identity) => ({
          entraTenantId: identity.entraTenantId,
          entraObjectId: identity.entraObjectId,
        })),
        input.clientId
      );
      for (let index = 0; index < inactivated; index += 1) {
        counters.increment('inactivated');
      }
    }
  }

  const allowedExcludedIdentities = input.deactivateExcludedContacts
    ? (input.excludedIdentities || []).filter((item) => DEACTIVATABLE_EXCLUSION_REASONS.includes(item.reason as typeof DEACTIVATABLE_EXCLUSION_REASONS[number]))
    : [];
  if (allowedExcludedIdentities.length > 0) {
    const linked = await selectDeactivatableExcludedEntraIdentities(input.tenantId, allowedExcludedIdentities, input.clientId);
    const linkedCount = linked.reduce((total, entry) => total + entry.linkedContactCount, 0);
    const everyUserExcluded = (input.enabledSourceUserCount ?? 0) > 0 && input.users.length === 0;
    if (everyUserExcluded && linkedCount > 0) {
      warnings.push('Excluded contacts were left active because the filter excludes every enabled user and linked contacts exist.');
    } else if (dryRun) {
      for (const entry of linked) {
        for (let index = 0; index < entry.linkedContactCount; index += 1) counters.increment('inactivated');
        excludedContactsOutOfScope += entry.linkedContactCount;
        preview?.push({ bucket: 'mark_inactive', reason: 'excluded_by_filter', entraObjectId: entry.identity.entraObjectId, displayName: entry.identity.displayName ?? null, email: entry.identity.email ?? null, userPrincipalName: entry.identity.userPrincipalName ?? null });
      }
    } else {
      const inactivated = await markExcludedEntraUsersInactive(input.tenantId, allowedExcludedIdentities, input.clientId);
      for (let index = 0; index < inactivated; index += 1) counters.increment('inactivated');
      excludedContactsOutOfScope = inactivated;
    }
  }

  return {
    dryRun,
    counters: counters.toJSON(),
    ...(warnings.length ? { warnings } : {}),
    ...(preview ? { preview } : {}),
    excludedContactsOutOfScope,
  };
}
