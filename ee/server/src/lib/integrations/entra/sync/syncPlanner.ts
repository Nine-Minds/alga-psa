import { createTenantKnex, runWithTenant } from '@/lib/db';
import { tenantDb } from '@alga-psa/db';
import type { Knex } from 'knex';
import type { EntraMappingPartitionCriteria } from '../../../../interfaces/entra.interfaces';
import {
  decodeEntraMappingPartitionCriteria,
  toNullableBooleanValue,
} from '../entraRowMappers';
import {
  compareCanonical,
  normalizeEntraId,
  resolveDirectorySnapshotOwnership,
  type EntraDirectoryIdentityKey,
  type EntraFilterExclusionReason,
  type EntraIndeterminateMapping,
  type EntraOwnershipDeferralReason,
  type EntraOwnershipMatch,
  type EntraPartitionCriteria,
  type EntraSiblingMappingRule,
} from '../ownership';
import { toResolverPartitionCriteria } from '../projection/projectLicenseHolders';
import type { EntraProviderAdapter } from '../providers/types';
import {
  ENTRA_OWNERSHIP_CONFLICT_REASON,
  reconcileEntraOwnershipConflictQueueWithDb,
  type ReconcileEntraOwnershipConflictQueueResult,
} from '../reconciliationQueueService';
import {
  collectNormalizedIdentityEmails,
  recordSuspectLegacyCoManagedSeatReviewsInTrx,
} from './legacyCoManagedSeatReview';
import type {
  EntraCollectDirectorySnapshotInput,
  EntraDirectorySnapshot,
  EntraDirectorySnapshotUser,
  EntraSnapshotIncompleteReason,
} from '../snapshot/types';
import {
  normalizeWorkspaceProvisioningMode,
  resolveEffectiveDefaultRoleName,
  resolveMappingClientPortalPolicy,
  type ClientPortalEntitlementMembershipMode,
  type ClientPortalProvisioningMode,
  type ClientPortalProvisioningModeOverride,
} from './clientPortalEntitlementResolution';
import type { EntraSyncUser } from './types';
import {
  buildExpectedSiblingMappings,
  type EntraExpectedSiblingMapping,
} from './transitionCommitGuards';
import {
  EMPTY_ENTRA_USER_FILTER_CONFIG,
  mergeEntraUserFilterConfig,
  parseEntraUserFilterConfig,
  parseEntraUserFilterOverride,
  type EntraUserFilterConfig,
} from './userFilterConfig';
import {
  DEACTIVATABLE_EXCLUSION_REASONS,
  type EntraUserFilterOptions,
} from './userFilterPipeline';

const SHARED_MAILBOX_UNAVAILABLE_WARNING =
  'Shared mailbox detection is unavailable for this connection; no users were classified as shared mailboxes.';

export interface EntraSyncPlannedMapping {
  readonly mappingId: string;
  readonly managedTenantId: string;
  readonly entraTenantId: string;
  readonly clientId: string;
  readonly clientName?: string | null;
  readonly revision: number;
  readonly partitionCriteria: EntraMappingPartitionCriteria | null;
  readonly resolverPartitionCriteria: EntraPartitionCriteria | null;
  /**
   * Per-mapping override stored on `entra_client_tenant_mappings.deactivate_excluded_contacts`.
   * `null` inherits the effective directory/tenant filter setting; explicit `false` overrides `true`.
   */
  readonly deactivateExcludedContactsOverride: boolean | null;
  readonly effectiveDeactivateExcludedContacts: boolean;
  readonly displayName?: string | null;
  readonly primaryDomain?: string | null;
  readonly clientPortalEntraProvisioningMode?: ClientPortalProvisioningMode;
  readonly clientPortalEntraProvisioningModeOverride?: ClientPortalProvisioningModeOverride;
  readonly clientPortalEntitlementGroupId?: string | null;
  readonly clientPortalEntitlementMembershipMode?: ClientPortalEntitlementMembershipMode;
  readonly clientPortalDefaultRoleName?: string | null;
  readonly clientPortalDefaultRoleNameOverride?: string | null;
  readonly clientPortalWorkflowTarget?: string | null;
  readonly clientPortalWorkflowConfig?: Record<string, unknown> | null;
}

export interface EntraPriorCanonicalLink {
  readonly linkId: string;
  readonly contactNameId: string;
  readonly clientId: string;
  readonly entraTenantId: string;
  readonly entraObjectId: string;
  readonly isActive: boolean;
  readonly linkStatus: string;
}

export interface EntraSyncJoinTransition {
  readonly kind: 'join';
  readonly identity: EntraDirectoryIdentityKey;
  readonly targetClientId: string;
  readonly targetMappingId: string;
  readonly owner: EntraOwnershipMatch;
  readonly priorOwner: null;
  readonly user: EntraSyncUser;
}

export interface EntraSyncTransferTransition {
  readonly kind: 'transfer';
  readonly identity: EntraDirectoryIdentityKey;
  readonly fromClientId: string;
  readonly fromContactNameId: string;
  readonly fromLinkId: string;
  readonly fromMappingId: string | null;
  readonly fromMappingRevision: number | null;
  readonly deactivateSourceContact: boolean;
  readonly toClientId: string;
  readonly toMappingId: string;
  readonly toMappingRevision: number;
  readonly targetClientId: string;
  readonly targetMappingId: string;
  readonly owner: EntraOwnershipMatch;
  readonly priorOwner: EntraPriorCanonicalLink;
  readonly user: EntraSyncUser;
}

export interface EntraSyncReturnTransition {
  readonly kind: 'return';
  readonly identity: EntraDirectoryIdentityKey;
  readonly targetClientId: string;
  readonly targetMappingId: string;
  readonly targetMappingRevision: number;
  readonly owner: EntraOwnershipMatch;
  readonly priorLink: EntraPriorCanonicalLink;
  readonly user: EntraSyncUser;
}

export interface EntraSyncSameOwnerTransition {
  readonly kind: 'same_owner';
  readonly identity: EntraDirectoryIdentityKey;
  readonly targetClientId: string;
  readonly targetMappingId: string;
  readonly owner: EntraOwnershipMatch;
  readonly priorOwner: EntraPriorCanonicalLink;
  readonly user: EntraSyncUser;
}

export interface EntraSyncExclusionTransition {
  readonly kind: 'exclusion';
  readonly identity: EntraDirectoryIdentityKey;
  readonly targetClientId: string;
  readonly targetMappingId: string | null;
  readonly targetMappingRevision: number | null;
  readonly priorOwner: EntraPriorCanonicalLink;
  readonly unassignedReason: 'excluded' | 'no_matching_rule';
  readonly exclusionReason: EntraFilterExclusionReason | 'no_matching_rule';
  /** Prior mapping's effective `deactivateExcludedContacts` policy (inherited or explicit). */
  readonly priorMappingDeactivatePolicy: boolean;
  /** Effective prior-mapping deactivation policy combined with reason eligibility. */
  readonly deactivateExcludedContacts: boolean;
  readonly user: EntraSyncUser;
}

export interface EntraSyncUnassignedTransition {
  readonly kind: 'unassigned';
  readonly identity: EntraDirectoryIdentityKey;
  readonly targetClientId: null;
  readonly unassignedReason: 'excluded' | 'no_matching_rule';
  readonly exclusionReason: EntraFilterExclusionReason | 'no_matching_rule';
  readonly user: EntraSyncUser;
}

export interface EntraSyncDepartureTransition {
  readonly kind: 'departure';
  readonly identity: EntraDirectoryIdentityKey;
  readonly departureReason: 'disabled' | 'deleted';
  readonly targetClientId: string | null;
  readonly targetMappingId: string | null;
  readonly targetMappingRevision: number | null;
  readonly priorOwner: EntraPriorCanonicalLink | null;
  readonly user: EntraSyncUser;
}

export interface EntraSyncHeldConflictTransition {
  readonly kind: 'held';
  readonly holdReason: 'ownership_conflict';
  readonly identity: EntraDirectoryIdentityKey;
  readonly competingOwners: readonly EntraOwnershipMatch[];
  readonly priorOwner: EntraPriorCanonicalLink | null;
  readonly affectedClientIds: readonly string[];
  readonly user: EntraSyncUser;
}

export interface EntraSyncHeldDeferredTransition {
  readonly kind: 'held';
  readonly holdReason: 'incomplete_facts';
  readonly identity: EntraDirectoryIdentityKey;
  readonly deferralReason: EntraOwnershipDeferralReason;
  readonly deferralReasons: readonly EntraOwnershipDeferralReason[];
  readonly missingFacts: readonly string[];
  readonly freshReadRequired: boolean;
  readonly matchedOwners: readonly EntraOwnershipMatch[];
  readonly indeterminateMappings: readonly EntraIndeterminateMapping[];
  readonly priorOwner: EntraPriorCanonicalLink | null;
  readonly affectedClientIds: readonly string[];
  readonly user: EntraSyncUser | null;
}

export type EntraSyncHeldTransition =
  | EntraSyncHeldConflictTransition
  | EntraSyncHeldDeferredTransition;

export type EntraSyncIdentityTransition =
  | EntraSyncJoinTransition
  | EntraSyncTransferTransition
  | EntraSyncReturnTransition
  | EntraSyncSameOwnerTransition
  | EntraSyncExclusionTransition
  | EntraSyncUnassignedTransition
  | EntraSyncDepartureTransition
  | EntraSyncHeldTransition;

export interface EntraSyncIdentityRefSummary {
  entraTenantId: string;
  entraObjectId: string;
  displayName?: string | null;
  email?: string | null;
  userPrincipalName?: string | null;
}

export interface EntraSyncExcludedIdentitySummary extends EntraSyncIdentityRefSummary {
  reason: string;
}

export interface EntraSyncHeldConflictSummary extends EntraSyncIdentityRefSummary {
  competingClientIds: readonly string[];
  competingMappingIds: readonly string[];
  priorClientId: string | null;
  priorContactNameId?: string | null;
}

export interface EntraSyncDeferredIdentitySummary {
  entraTenantId: string;
  entraObjectId: string;
  reason: EntraOwnershipDeferralReason;
  reasons: readonly EntraOwnershipDeferralReason[];
  missingFacts: readonly string[];
}

export interface EntraClientSyncPlanSlice {
  readonly mapping: EntraSyncPlannedMapping;
  readonly transitions: readonly EntraSyncIdentityTransition[];
  readonly users: EntraSyncUser[];
  readonly returnTransitions: readonly EntraSyncReturnTransition[];
  readonly exclusionTransitions: readonly EntraSyncExclusionTransition[];
  readonly departureTransitions: readonly EntraSyncDepartureTransition[];
  readonly transfersOut: readonly EntraSyncTransferTransition[];
  readonly transfersIn: readonly EntraSyncTransferTransition[];
  readonly disabledIdentities: EntraSyncIdentityRefSummary[];
  readonly deletedIdentities: EntraSyncIdentityRefSummary[];
  readonly excludedIdentities: EntraSyncExcludedIdentitySummary[];
  readonly heldConflicts: EntraSyncHeldConflictSummary[];
  readonly deferredIdentities: EntraSyncDeferredIdentitySummary[];
  readonly deactivateExcludedContacts: boolean;
  readonly departedUsers: EntraSyncUser[];
  readonly warnings: readonly string[];
}

export interface EntraResolvedConflictCandidate {
  readonly entraObjectId: string;
  readonly outcome: 'owned' | 'unassigned' | 'departed';
}

export interface EntraDirectorySyncPlan {
  readonly tenantId: string;
  readonly managedTenantId: string;
  readonly entraTenantId: string;
  readonly snapshotId: string;
  readonly snapshotRevision: string;
  readonly snapshotCollectedAt: string;
  readonly snapshotComplete: boolean;
  readonly snapshotIncompleteReasons: readonly EntraSnapshotIncompleteReason[];
  readonly sharedMailboxDetectionKnown: boolean;
  readonly effectiveFilterConfig: EntraUserFilterConfig;
  readonly mappings: readonly EntraSyncPlannedMapping[];
  readonly expectedSiblingMappings: readonly EntraExpectedSiblingMapping[];
  readonly transitions: readonly EntraSyncIdentityTransition[];
  readonly transferTransitions: readonly EntraSyncTransferTransition[];
  readonly returnTransitions: readonly EntraSyncReturnTransition[];
  readonly conflictTransitions: readonly EntraSyncHeldConflictTransition[];
  readonly deferredTransitions: readonly EntraSyncHeldDeferredTransition[];
  /**
   * Identities with a complete non-conflict decision (`owned`, `unassigned`, or `departed`)
   * eligible to auto-clear any prior open ownership-conflict queue item on real runs.
   * Never includes `conflict` or `deferred` identities.
   */
  readonly resolvedNonConflictIdentities: readonly EntraResolvedConflictCandidate[];
  readonly excludedByReason: Record<string, number>;
  readonly unknownFieldCounts: {
    readonly userType: number;
    readonly assignedLicenseCount: number;
  };
  readonly enabledSourceUserCount: number;
  readonly directoryEligibleUserCount: number;
  readonly warnings: readonly string[];
  readonly clientSlices: readonly EntraClientSyncPlanSlice[];
  readonly clientSlicesById: Readonly<Record<string, EntraClientSyncPlanSlice>>;
  readonly snapshot: EntraDirectorySnapshot;
}

export interface LoadedManagedDirectorySyncContext {
  readonly tenantId: string;
  readonly managedTenantId: string;
  readonly entraTenantId: string;
  readonly displayName: string | null;
  readonly primaryDomain: string | null;
  readonly mappings: readonly EntraSyncPlannedMapping[];
  readonly effectiveFilterConfig: EntraUserFilterConfig;
  readonly fieldSyncConfig: Record<string, unknown>;
  readonly deactivateOnEntitlementRemoval: boolean;
  readonly priorLinks: readonly EntraPriorCanonicalLink[];
  readonly openConflictObjectIds: readonly string[];
}

export interface PlanDirectorySyncTransitionsInput {
  readonly tenantId: string;
  readonly managedTenantId: string;
  readonly entraTenantId: string;
  readonly snapshot: EntraDirectorySnapshot;
  readonly mappings: readonly EntraSyncPlannedMapping[];
  readonly effectiveFilterConfig: EntraUserFilterConfig;
  readonly priorLinks: readonly EntraPriorCanonicalLink[];
  readonly openConflictObjectIds?: readonly string[];
}

export interface PlanManagedDirectorySyncInput {
  readonly tenantId: string;
  readonly managedTenantId?: string | null;
  readonly clientId?: string | null;
  readonly adapter?: EntraProviderAdapter;
  readonly snapshot?: EntraDirectorySnapshot;
  readonly snapshotOptions?: Omit<
    EntraCollectDirectorySnapshotInput,
    | 'tenant'
    | 'managedTenantId'
    | 'entraTenantId'
    | 'siblingMappings'
    | 'includeGroupIds'
    | 'excludeGroupIds'
  >;
  readonly userFilterConfigOverride?: EntraUserFilterConfig | null;
}

export interface PlannedManagedDirectorySyncResult {
  readonly context: LoadedManagedDirectorySyncContext;
  readonly plan: EntraDirectorySyncPlan;
}

function parseObject(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw === 'string' && raw.trim().length > 0) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return {};
    }
  }
  return {};
}

function readTenantSsoSettings(rawSettings: unknown): {
  defaultProvisioningMode: ClientPortalProvisioningMode;
  defaultRoleName: string;
  deactivateOnEntitlementRemoval: boolean;
} {
  const settings = parseObject(rawSettings);
  const sso = parseObject(settings.sso);
  return {
    defaultProvisioningMode: normalizeWorkspaceProvisioningMode(
      sso.clientPortalEntraProvisioningMode
    ),
    defaultRoleName: resolveEffectiveDefaultRoleName(null, sso.clientPortalDefaultRoleName),
    deactivateOnEntitlementRemoval:
      sso.deactivateEntraManagedPortalUsersOnEntitlementRemoval === undefined
        ? true
        : Boolean(sso.deactivateEntraManagedPortalUsersOnEntitlementRemoval),
  };
}

function toResolverFilterOptions(
  config: EntraUserFilterConfig,
  sharedMailboxDetectionKnown: boolean
): EntraUserFilterOptions {
  return {
    customExclusionPatterns: [...config.exclusionPatterns],
    memberUsersOnly: config.memberUsersOnly,
    licensedUsersOnly: config.licensedUsersOnly,
    includeGroupIds: [...config.includeGroupIds],
    excludeGroupIds: [...config.excludeGroupIds],
    deactivateExcludedContacts: config.deactivateExcludedContacts,
    importSharedMailboxes: config.importSharedMailboxes,
    mailboxDetectionWarning: sharedMailboxDetectionKnown
      ? undefined
      : SHARED_MAILBOX_UNAVAILABLE_WARNING,
  };
}

function buildKnownSharedMailboxIdSet(snapshot: EntraDirectorySnapshot): ReadonlySet<string> {
  const ids = new Set<string>();
  if (snapshot.sharedMailboxes.status === 'known') {
    for (const rawId of snapshot.sharedMailboxes.mailboxObjectIds) {
      const key = normalizeEntraId(rawId);
      if (key) {
        ids.add(key);
      }
    }
  }
  return ids;
}

function toEffectiveSyncUser(
  user: EntraDirectorySnapshotUser,
  knownSharedMailboxIds: ReadonlySet<string>
): EntraSyncUser {
  const key = normalizeEntraId(user.entraObjectId);
  const isShared =
    user.mailboxKind === 'shared' || (key !== null && knownSharedMailboxIds.has(key));
  return {
    entraTenantId: user.entraTenantId,
    entraObjectId: user.entraObjectId,
    userPrincipalName: user.userPrincipalName,
    email: user.email,
    displayName: user.displayName,
    givenName: user.givenName,
    surname: user.surname,
    accountEnabled: user.accountEnabled,
    userType: user.userType,
    assignedLicenseCount: user.assignedLicenseCount,
    mailboxKind: isShared ? 'shared' : (user.mailboxKind ?? null),
    jobTitle: user.jobTitle,
    mobilePhone: user.mobilePhone,
    businessPhones: [...user.businessPhones],
    ...(user.clientPortalEntitlement
      ? { clientPortalEntitlement: { ...user.clientPortalEntitlement } }
      : {}),
    raw: user.raw,
  };
}

function toIdentityRefSummary(user: EntraSyncUser): EntraSyncIdentityRefSummary {
  return {
    entraTenantId: user.entraTenantId,
    entraObjectId: user.entraObjectId,
    displayName: user.displayName,
    email: user.email,
    userPrincipalName: user.userPrincipalName,
  };
}

function isReasonDeactivatable(
  unassignedReason: 'excluded' | 'no_matching_rule',
  exclusionReason: EntraFilterExclusionReason | 'no_matching_rule'
): boolean {
  if (unassignedReason === 'no_matching_rule') {
    return true;
  }
  return DEACTIVATABLE_EXCLUSION_REASONS.includes(
    exclusionReason as (typeof DEACTIVATABLE_EXCLUSION_REASONS)[number]
  );
}

/**
 * Pure, deterministic directory sync planner (F021, F029).
 *
 * Calls `resolveDirectorySnapshotOwnership(...)` exactly once for the whole directory
 * against all active sibling mappings, compares decisions against prior canonical links
 * from `entra_contact_links`, produces typed identity transitions (`join`, `same_owner`,
 * `exclusion`, `departure`, `held` conflict/deferred, `unassigned`), and slices the
 * single directory plan per client.
 */
export function planDirectorySyncTransitions(
  input: PlanDirectorySyncTransitionsInput
): EntraDirectorySyncPlan {
  const sortedMappings = [...input.mappings].sort((a, b) => {
    const clientDiff = compareCanonical(a.clientId, b.clientId);
    return clientDiff !== 0 ? clientDiff : compareCanonical(a.mappingId, b.mappingId);
  });

  const mappingByClientId = new Map<string, EntraSyncPlannedMapping>();
  const resolverMappings: EntraSiblingMappingRule[] = [];
  for (const mapping of sortedMappings) {
    mappingByClientId.set(mapping.clientId, mapping);
    resolverMappings.push({
      mappingId: mapping.mappingId,
      clientId: mapping.clientId,
      partitionCriteria: mapping.resolverPartitionCriteria,
    });
  }

  const priorLinkByObjectKey = new Map<string, EntraPriorCanonicalLink>();
  const activePriorOwnerByObjectKey = new Map<string, EntraPriorCanonicalLink>();
  const knownIdentityIds = new Set<string>();

  for (const link of input.priorLinks) {
    const objectKey = normalizeEntraId(link.entraObjectId);
    if (!objectKey) {
      continue;
    }
    const existing = priorLinkByObjectKey.get(objectKey);
    if (!existing || (!existing.isActive && link.isActive)) {
      priorLinkByObjectKey.set(objectKey, link);
    }
    if (link.isActive && link.clientId) {
      activePriorOwnerByObjectKey.set(objectKey, link);
      knownIdentityIds.add(link.entraObjectId);
    }
  }

  for (const openConflictId of input.openConflictObjectIds ?? []) {
    const trimmed = typeof openConflictId === 'string' ? openConflictId.trim() : '';
    if (trimmed) {
      knownIdentityIds.add(trimmed);
    }
  }

  const sharedMailboxDetectionKnown = input.snapshot.sharedMailboxes.status === 'known';
  const filterOptions = toResolverFilterOptions(
    input.effectiveFilterConfig,
    sharedMailboxDetectionKnown
  );

  const resolution = resolveDirectorySnapshotOwnership({
    snapshot: input.snapshot,
    mappings: resolverMappings,
    filterOptions,
    knownIdentityIds,
  });

  const knownSharedMailboxIds = buildKnownSharedMailboxIdSet(input.snapshot);
  const snapshotUserByObjectKey = new Map<string, EntraDirectorySnapshotUser>();
  let enabledSourceUserCount = 0;

  for (const user of input.snapshot.users.items) {
    const key = normalizeEntraId(user.entraObjectId);
    if (key && !snapshotUserByObjectKey.has(key)) {
      snapshotUserByObjectKey.set(key, user);
    }
    const isShared =
      user.mailboxKind === 'shared' || (key !== null && knownSharedMailboxIds.has(key));
    if (user.directoryStatus !== 'deleted' && user.accountEnabled && !isShared) {
      enabledSourceUserCount += 1;
    }
  }

  const isSingleLegacyUnpartitionedMapping =
    sortedMappings.length === 1 && sortedMappings[0].resolverPartitionCriteria === null;
  const allClientIds = sortedMappings.map((m) => m.clientId);

  const transitions: EntraSyncIdentityTransition[] = [];
  const transferTransitions: EntraSyncTransferTransition[] = [];
  const returnTransitions: EntraSyncReturnTransition[] = [];
  const conflictTransitions: EntraSyncHeldConflictTransition[] = [];
  const deferredTransitions: EntraSyncHeldDeferredTransition[] = [];
  const resolvedNonConflictIdentities: EntraResolvedConflictCandidate[] = [];
  const excludedByReason: Record<string, number> = {};
  let directoryEligibleUserCount = 0;

  interface MutableClientSlice {
    mapping: EntraSyncPlannedMapping;
    transitions: EntraSyncIdentityTransition[];
    users: EntraSyncUser[];
    returnTransitions: EntraSyncReturnTransition[];
    exclusionTransitions: EntraSyncExclusionTransition[];
    departureTransitions: EntraSyncDepartureTransition[];
    transfersOut: EntraSyncTransferTransition[];
    transfersIn: EntraSyncTransferTransition[];
    disabledIdentities: EntraSyncIdentityRefSummary[];
    deletedIdentities: EntraSyncIdentityRefSummary[];
    excludedIdentities: EntraSyncExcludedIdentitySummary[];
    heldConflicts: EntraSyncHeldConflictSummary[];
    deferredIdentities: EntraSyncDeferredIdentitySummary[];
    departedUsers: EntraSyncUser[];
  }

  const sliceByClientId = new Map<string, MutableClientSlice>();
  for (const mapping of sortedMappings) {
    sliceByClientId.set(mapping.clientId, {
      mapping,
      transitions: [],
      users: [],
      returnTransitions: [],
      exclusionTransitions: [],
      departureTransitions: [],
      transfersOut: [],
      transfersIn: [],
      disabledIdentities: [],
      deletedIdentities: [],
      excludedIdentities: [],
      heldConflicts: [],
      deferredIdentities: [],
      departedUsers: [],
    });
  }

  for (let index = 0; index < resolution.decisions.length; index += 1) {
    const decision = resolution.decisions[index];
    const objectKey = normalizeEntraId(decision.identity.entraObjectId);
    const snapshotUser =
      index < input.snapshot.users.items.length
        ? input.snapshot.users.items[index]
        : (objectKey ? snapshotUserByObjectKey.get(objectKey) ?? null : null);
    const syncUser = snapshotUser
      ? toEffectiveSyncUser(snapshotUser, knownSharedMailboxIds)
      : null;
    const priorLink = objectKey ? priorLinkByObjectKey.get(objectKey) ?? null : null;
    const activePriorOwner = objectKey ? activePriorOwnerByObjectKey.get(objectKey) ?? null : null;

    if (decision.outcome === 'owned') {
      directoryEligibleUserCount += 1;
      resolvedNonConflictIdentities.push({
        entraObjectId: decision.identity.entraObjectId,
        outcome: 'owned',
      });

      if (!syncUser) {
        continue;
      }

      const slice = sliceByClientId.get(decision.owner.clientId);
      const targetMapping = mappingByClientId.get(decision.owner.clientId) ?? null;

      if (activePriorOwner !== null && activePriorOwner.clientId === decision.owner.clientId) {
        const transition: EntraSyncSameOwnerTransition = {
          kind: 'same_owner',
          identity: decision.identity,
          targetClientId: decision.owner.clientId,
          targetMappingId: decision.owner.mappingId,
          owner: decision.owner,
          priorOwner: activePriorOwner,
          user: syncUser,
        };
        transitions.push(transition);
        if (slice) {
          slice.transitions.push(transition);
          slice.users.push(syncUser);
        }
        continue;
      }

      if (activePriorOwner !== null && activePriorOwner.clientId !== decision.owner.clientId) {
        const sourceMapping = mappingByClientId.get(activePriorOwner.clientId) ?? null;
        const deactivateSourceContact = sourceMapping
          ? sourceMapping.effectiveDeactivateExcludedContacts
          : input.effectiveFilterConfig.deactivateExcludedContacts;
        const transition: EntraSyncTransferTransition = {
          kind: 'transfer',
          identity: decision.identity,
          fromClientId: activePriorOwner.clientId,
          fromContactNameId: activePriorOwner.contactNameId,
          fromLinkId: activePriorOwner.linkId,
          fromMappingId: sourceMapping?.mappingId ?? null,
          fromMappingRevision: sourceMapping?.revision ?? null,
          deactivateSourceContact,
          toClientId: decision.owner.clientId,
          toMappingId: decision.owner.mappingId,
          toMappingRevision: targetMapping?.revision ?? 1,
          targetClientId: decision.owner.clientId,
          targetMappingId: decision.owner.mappingId,
          owner: decision.owner,
          priorOwner: activePriorOwner,
          user: syncUser,
        };
        transitions.push(transition);
        transferTransitions.push(transition);

        const sourceSlice = sliceByClientId.get(activePriorOwner.clientId);
        if (sourceSlice) {
          sourceSlice.transitions.push(transition);
          sourceSlice.transfersOut.push(transition);
        }
        if (slice) {
          slice.transitions.push(transition);
          slice.transfersIn.push(transition);
        }
        continue;
      }

      if (priorLink !== null && !priorLink.isActive && priorLink.clientId === decision.owner.clientId) {
        const transition: EntraSyncReturnTransition = {
          kind: 'return',
          identity: decision.identity,
          targetClientId: decision.owner.clientId,
          targetMappingId: decision.owner.mappingId,
          targetMappingRevision: targetMapping?.revision ?? 1,
          owner: decision.owner,
          priorLink,
          user: syncUser,
        };
        transitions.push(transition);
        returnTransitions.push(transition);
        if (slice) {
          slice.transitions.push(transition);
          slice.returnTransitions.push(transition);
        }
        continue;
      }

      if (priorLink !== null && !priorLink.isActive && priorLink.clientId !== decision.owner.clientId) {
        const sourceMapping = mappingByClientId.get(priorLink.clientId) ?? null;
        const transition: EntraSyncTransferTransition = {
          kind: 'transfer',
          identity: decision.identity,
          fromClientId: priorLink.clientId,
          fromContactNameId: priorLink.contactNameId,
          fromLinkId: priorLink.linkId,
          fromMappingId: sourceMapping?.mappingId ?? null,
          fromMappingRevision: sourceMapping?.revision ?? null,
          deactivateSourceContact: false,
          toClientId: decision.owner.clientId,
          toMappingId: decision.owner.mappingId,
          toMappingRevision: targetMapping?.revision ?? 1,
          targetClientId: decision.owner.clientId,
          targetMappingId: decision.owner.mappingId,
          owner: decision.owner,
          priorOwner: priorLink,
          user: syncUser,
        };
        transitions.push(transition);
        transferTransitions.push(transition);

        const sourceSlice = sliceByClientId.get(priorLink.clientId);
        if (sourceSlice) {
          sourceSlice.transitions.push(transition);
          sourceSlice.transfersOut.push(transition);
        }
        if (slice) {
          slice.transitions.push(transition);
          slice.transfersIn.push(transition);
        }
        continue;
      }

      const transition: EntraSyncJoinTransition = {
        kind: 'join',
        identity: decision.identity,
        targetClientId: decision.owner.clientId,
        targetMappingId: decision.owner.mappingId,
        owner: decision.owner,
        priorOwner: null,
        user: syncUser,
      };
      transitions.push(transition);
      if (slice) {
        slice.transitions.push(transition);
        slice.users.push(syncUser);
      }
      continue;
    }

    if (decision.outcome === 'unassigned') {
      resolvedNonConflictIdentities.push({
        entraObjectId: decision.identity.entraObjectId,
        outcome: 'unassigned',
      });

      const reasonKey =
        decision.reason === 'excluded' ? decision.exclusionReason : 'no_matching_rule';
      excludedByReason[reasonKey] = (excludedByReason[reasonKey] || 0) + 1;
      if (decision.reason === 'no_matching_rule') {
        directoryEligibleUserCount += 1;
      }

      if (!syncUser) {
        continue;
      }

      if (activePriorOwner) {
        const priorMapping = mappingByClientId.get(activePriorOwner.clientId) ?? null;
        const effectiveDeactivate = priorMapping
          ? priorMapping.effectiveDeactivateExcludedContacts
          : false;
        const deactivateExcludedContacts =
          effectiveDeactivate && isReasonDeactivatable(decision.reason, reasonKey);

        const transition: EntraSyncExclusionTransition = {
          kind: 'exclusion',
          identity: decision.identity,
          targetClientId: activePriorOwner.clientId,
          targetMappingId: priorMapping?.mappingId ?? null,
          targetMappingRevision: priorMapping?.revision ?? null,
          priorOwner: activePriorOwner,
          unassignedReason: decision.reason,
          exclusionReason: reasonKey,
          priorMappingDeactivatePolicy: effectiveDeactivate,
          deactivateExcludedContacts,
          user: syncUser,
        };
        transitions.push(transition);

        const slice = sliceByClientId.get(activePriorOwner.clientId);
        if (slice) {
          slice.transitions.push(transition);
          slice.exclusionTransitions.push(transition);
          if (deactivateExcludedContacts) {
            slice.excludedIdentities.push({
              ...toIdentityRefSummary(syncUser),
              reason: reasonKey,
            });
          }
        }
      } else {
        const transition: EntraSyncUnassignedTransition = {
          kind: 'unassigned',
          identity: decision.identity,
          targetClientId: null,
          unassignedReason: decision.reason,
          exclusionReason: reasonKey,
          user: syncUser,
        };
        transitions.push(transition);

        // Legacy single-client parity: if a direct caller/test passes excluded users
        // without pre-populating priorLinks, forward deactivatable exclusions to the
        // sole unpartitioned client where executeEntraSync still checks DB active links.
        if (
          isSingleLegacyUnpartitionedMapping &&
          sortedMappings[0].effectiveDeactivateExcludedContacts &&
          isReasonDeactivatable(decision.reason, reasonKey)
        ) {
          const soleSlice = sliceByClientId.get(sortedMappings[0].clientId);
          soleSlice?.excludedIdentities.push({
            ...toIdentityRefSummary(syncUser),
            reason: reasonKey,
          });
        }
      }
      continue;
    }

    if (decision.outcome === 'departed') {
      resolvedNonConflictIdentities.push({
        entraObjectId: decision.identity.entraObjectId,
        outcome: 'departed',
      });

      const excludedKey =
        decision.reason === 'disabled' ? 'account_disabled' : 'account_deleted';
      excludedByReason[excludedKey] = (excludedByReason[excludedKey] || 0) + 1;

      if (!syncUser) {
        continue;
      }

      const targetClientId =
        priorLink?.clientId ??
        (isSingleLegacyUnpartitionedMapping && decision.reason === 'disabled'
          ? sortedMappings[0].clientId
          : null);
      const targetMapping = targetClientId ? mappingByClientId.get(targetClientId) ?? null : null;

      const transition: EntraSyncDepartureTransition = {
        kind: 'departure',
        identity: decision.identity,
        departureReason: decision.reason,
        targetClientId,
        targetMappingId: targetMapping?.mappingId ?? null,
        targetMappingRevision: targetMapping?.revision ?? null,
        priorOwner: priorLink,
        user: syncUser,
      };
      transitions.push(transition);

      if (targetClientId) {
        const slice = sliceByClientId.get(targetClientId);
        if (slice) {
          slice.transitions.push(transition);
          slice.departureTransitions.push(transition);
          const summary = toIdentityRefSummary(syncUser);
          if (decision.reason === 'disabled') {
            slice.disabledIdentities.push(summary);
          } else {
            slice.deletedIdentities.push(summary);
          }
          slice.departedUsers.push(syncUser);
        }
      }
      continue;
    }

    if (decision.outcome === 'conflict') {
      directoryEligibleUserCount += 1;
      if (!syncUser) {
        continue;
      }

      const affectedSet = new Set<string>();
      for (const owner of decision.competingOwners) {
        affectedSet.add(owner.clientId);
      }
      if (activePriorOwner) {
        affectedSet.add(activePriorOwner.clientId);
      }
      const affectedClientIds = [...affectedSet].sort(compareCanonical);

      const transition: EntraSyncHeldConflictTransition = {
        kind: 'held',
        holdReason: 'ownership_conflict',
        identity: decision.identity,
        competingOwners: decision.competingOwners,
        priorOwner: activePriorOwner,
        affectedClientIds,
        user: syncUser,
      };
      transitions.push(transition);
      conflictTransitions.push(transition);

      const conflictSummary: EntraSyncHeldConflictSummary = {
        ...toIdentityRefSummary(syncUser),
        competingClientIds: decision.competingOwners.map((owner) => owner.clientId),
        competingMappingIds: decision.competingOwners.map((owner) => owner.mappingId),
        priorClientId: activePriorOwner?.clientId ?? null,
        priorContactNameId: activePriorOwner?.contactNameId ?? null,
      };

      for (const clientId of affectedClientIds) {
        const slice = sliceByClientId.get(clientId);
        if (slice) {
          slice.transitions.push(transition);
          slice.heldConflicts.push(conflictSummary);
        }
      }
      continue;
    }

    // decision.outcome === 'deferred'
    const affectedSet = new Set<string>();
    if (decision.indeterminateMappings.length === 0) {
      for (const clientId of allClientIds) {
        affectedSet.add(clientId);
      }
    } else {
      for (const indeterminate of decision.indeterminateMappings) {
        affectedSet.add(indeterminate.clientId);
      }
      for (const matched of decision.matchedOwners) {
        affectedSet.add(matched.clientId);
      }
    }
    if (activePriorOwner) {
      affectedSet.add(activePriorOwner.clientId);
    }
    const affectedClientIds = [...affectedSet].sort(compareCanonical);

    const transition: EntraSyncHeldDeferredTransition = {
      kind: 'held',
      holdReason: 'incomplete_facts',
      identity: decision.identity,
      deferralReason: decision.reason,
      deferralReasons: decision.reasons,
      missingFacts: decision.missingFacts,
      freshReadRequired: decision.freshReadRequired,
      matchedOwners: decision.matchedOwners,
      indeterminateMappings: decision.indeterminateMappings,
      priorOwner: activePriorOwner,
      affectedClientIds,
      user: syncUser,
    };
    transitions.push(transition);
    deferredTransitions.push(transition);

    const deferredSummary: EntraSyncDeferredIdentitySummary = {
      entraTenantId: decision.identity.entraTenantId,
      entraObjectId: decision.identity.entraObjectId,
      reason: decision.reason,
      reasons: decision.reasons,
      missingFacts: decision.missingFacts,
    };

    for (const clientId of affectedClientIds) {
      const slice = sliceByClientId.get(clientId);
      if (slice) {
        slice.transitions.push(transition);
        slice.deferredIdentities.push(deferredSummary);
      }
    }
  }

  const warnings: string[] = [...resolution.warnings];
  if (!input.snapshot.complete || input.snapshot.users.status !== 'complete') {
    const reasonsText =
      input.snapshot.incompleteReasons.length > 0
        ? ` (${input.snapshot.incompleteReasons.join(', ')})`
        : '';
    warnings.push(
      `Directory snapshot was incomplete${reasonsText}; affected identity decisions were deferred with no inferred departures.`
    );
  }

  const clientSlices: EntraClientSyncPlanSlice[] = [];
  const clientSlicesById: Record<string, EntraClientSyncPlanSlice> = {};

  for (const mapping of sortedMappings) {
    const mutable = sliceByClientId.get(mapping.clientId)!;
    const sliceWarnings = [...warnings];
    const slice: EntraClientSyncPlanSlice = {
      mapping: mutable.mapping,
      transitions: mutable.transitions,
      users: mutable.users,
      returnTransitions: mutable.returnTransitions,
      exclusionTransitions: mutable.exclusionTransitions,
      departureTransitions: mutable.departureTransitions,
      transfersOut: mutable.transfersOut,
      transfersIn: mutable.transfersIn,
      disabledIdentities: mutable.disabledIdentities,
      deletedIdentities: mutable.deletedIdentities,
      excludedIdentities: mutable.excludedIdentities,
      heldConflicts: mutable.heldConflicts,
      deferredIdentities: mutable.deferredIdentities,
      deactivateExcludedContacts: mutable.mapping.effectiveDeactivateExcludedContacts,
      departedUsers: mutable.departedUsers,
      warnings: sliceWarnings,
    };
    clientSlices.push(slice);
    clientSlicesById[mapping.clientId] = slice;
  }

  return {
    tenantId: input.tenantId,
    managedTenantId: input.managedTenantId,
    entraTenantId: input.entraTenantId,
    snapshotId: resolution.snapshotId,
    snapshotRevision: resolution.snapshotRevision,
    snapshotCollectedAt: input.snapshot.collectedAt,
    snapshotComplete: resolution.snapshotComplete && input.snapshot.users.status === 'complete',
    snapshotIncompleteReasons: resolution.snapshotIncompleteReasons,
    sharedMailboxDetectionKnown,
    effectiveFilterConfig: input.effectiveFilterConfig,
    mappings: sortedMappings,
    expectedSiblingMappings: buildExpectedSiblingMappings(sortedMappings),
    transitions,
    transferTransitions,
    returnTransitions,
    conflictTransitions,
    deferredTransitions,
    resolvedNonConflictIdentities,
    excludedByReason,
    unknownFieldCounts: resolution.unknownFieldCounts,
    enabledSourceUserCount,
    directoryEligibleUserCount,
    warnings,
    clientSlices,
    clientSlicesById,
    snapshot: input.snapshot,
  };
}

/**
 * Loads all active confirmed sibling mappings, effective directory filter policy,
 * field-sync/SSO settings, prior canonical contact links, and open ownership-conflict
 * queue items for one managed directory. Strictly read-only.
 */
export async function loadManagedDirectorySyncContextWithDb(
  knex: Knex,
  params: {
    tenantId: string;
    managedTenantId?: string | null;
    clientId?: string | null;
    userFilterConfigOverride?: EntraUserFilterConfig | null;
  }
): Promise<LoadedManagedDirectorySyncContext | null> {
  const db = tenantDb(knex, params.tenantId);

  let managedTenantId =
    typeof params.managedTenantId === 'string' ? params.managedTenantId.trim() : '';
  const requestedClientId =
    typeof params.clientId === 'string' ? params.clientId.trim() : '';

  if (!managedTenantId && requestedClientId) {
    const scopeQuery = db
      .table('entra_client_tenant_mappings as m')
      .where({
        'm.client_id': requestedClientId,
        'm.is_active': true,
        'm.mapping_state': 'mapped',
      })
      .select({
        managed_tenant_id: 'm.managed_tenant_id',
      });
    db.tenantJoin(
      scopeQuery,
      'entra_managed_tenants as t',
      'm.managed_tenant_id',
      't.managed_tenant_id'
    );
    const scopeRow = await scopeQuery.first();
    if (!scopeRow?.managed_tenant_id) {
      return null;
    }
    managedTenantId = String(scopeRow.managed_tenant_id);
  }

  if (!managedTenantId) {
    return null;
  }

  const mappingsQuery = db
    .table('entra_client_tenant_mappings as m')
    .where({
      'm.managed_tenant_id': managedTenantId,
      'm.is_active': true,
      'm.mapping_state': 'mapped',
    })
    .select({
      mapping_id: 'm.mapping_id',
      managed_tenant_id: 'm.managed_tenant_id',
      client_id: 'm.client_id',
      revision: 'm.revision',
      partition_criteria: 'm.partition_criteria',
      deactivate_excluded_contacts: 'm.deactivate_excluded_contacts',
      entra_tenant_id: 't.entra_tenant_id',
      display_name: 't.display_name',
      primary_domain: 't.primary_domain',
      client_portal_entra_provisioning_mode: 'm.client_portal_entra_provisioning_mode',
      client_portal_entitlement_group_id: 'm.client_portal_entitlement_group_id',
      client_portal_entitlement_membership_mode: 'm.client_portal_entitlement_membership_mode',
      client_portal_default_role_name: 'm.client_portal_default_role_name',
      client_portal_workflow_target: 'm.client_portal_workflow_target',
      client_portal_workflow_config: 'm.client_portal_workflow_config',
    });
  if (typeof mappingsQuery.whereNotNull === 'function') {
    mappingsQuery.whereNotNull('m.client_id');
  }
  if (typeof mappingsQuery.orderBy === 'function') {
    mappingsQuery.orderBy('m.client_id', 'asc').orderBy('m.mapping_id', 'asc');
  }
  db.tenantJoin(
    mappingsQuery,
    'entra_managed_tenants as t',
    'm.managed_tenant_id',
    't.managed_tenant_id'
  );
  if (typeof (mappingsQuery as { leftJoin?: unknown }).leftJoin === 'function') {
    mappingsQuery.select({ client_name: 'c.client_name' });
    db.tenantJoin(mappingsQuery, 'clients as c', 'c.client_id', 'm.client_id', {
      type: 'left',
      rootTenantColumn: 'm.tenant',
    });
  }

  const [rawMappingRows, settingsRow, overrideRow, tenantSettingsRow] = await Promise.all([
    mappingsQuery,
    db.table('entra_sync_settings').first(['field_sync_config', 'user_filter_config']),
    Promise.resolve(
      db
        .table('entra_managed_tenant_user_filters')
        .where({ managed_tenant_id: managedTenantId })
        .first(['filter_config'])
    ).catch((error: { code?: string }) => {
      if (error?.code === '42P01') {
        return undefined;
      }
      throw error;
    }),
    Promise.resolve(db.table('tenant_settings').first(['settings'])).catch(() => undefined),
  ]);

  const mappingRows = (Array.isArray(rawMappingRows) ? rawMappingRows : []).filter(
    (row: Record<string, unknown>) =>
      Boolean(row?.managed_tenant_id && row?.client_id && row?.entra_tenant_id)
  ) as Array<Record<string, unknown>>;

  if (mappingRows.length === 0) {
    return null;
  }

  if (
    requestedClientId &&
    !mappingRows.some((row) => String(row.client_id) === requestedClientId)
  ) {
    return null;
  }

  const entraTenantId = String(mappingRows[0].entra_tenant_id);
  const displayName =
    mappingRows[0].display_name != null ? String(mappingRows[0].display_name) : null;
  const primaryDomain =
    mappingRows[0].primary_domain != null ? String(mappingRows[0].primary_domain) : null;

  const defaults = parseEntraUserFilterConfig(
    (settingsRow as { user_filter_config?: unknown } | undefined)?.user_filter_config
  );
  const override = overrideRow
    ? parseEntraUserFilterOverride((overrideRow as { filter_config?: unknown }).filter_config)
    : null;
  const effectiveFilterConfig =
    params.userFilterConfigOverride ??
    mergeEntraUserFilterConfig(defaults || EMPTY_ENTRA_USER_FILTER_CONFIG, override);

  const rawFieldSync = (settingsRow as { field_sync_config?: unknown } | undefined)
    ?.field_sync_config;
  const fieldSyncConfig =
    rawFieldSync && typeof rawFieldSync === 'object' && !Array.isArray(rawFieldSync)
      ? (rawFieldSync as Record<string, unknown>)
      : {};

  const ssoDefaults = readTenantSsoSettings(
    (tenantSettingsRow as { settings?: unknown } | undefined)?.settings
  );

  const mappings: EntraSyncPlannedMapping[] = mappingRows.map((row) => {
    const partitionCriteria = decodeEntraMappingPartitionCriteria(row.partition_criteria);
    const deactivateExcludedContactsOverride = toNullableBooleanValue(
      row.deactivate_excluded_contacts,
      'deactivate_excluded_contacts'
    );
    const parsedRevision = Number(row.revision ?? 1);
    const revision = Number.isInteger(parsedRevision) && parsedRevision >= 1 ? parsedRevision : 1;
    const portalPolicy = resolveMappingClientPortalPolicy(
      {
        provisioningModeOverride: row.client_portal_entra_provisioning_mode,
        entitlementGroupId: row.client_portal_entitlement_group_id,
        entitlementMembershipMode: row.client_portal_entitlement_membership_mode,
        defaultRoleNameOverride: row.client_portal_default_role_name,
        workflowTarget: row.client_portal_workflow_target,
        workflowConfig: row.client_portal_workflow_config,
      },
      {
        defaultProvisioningMode: ssoDefaults.defaultProvisioningMode,
        defaultRoleName: ssoDefaults.defaultRoleName,
      }
    );

    return {
      mappingId: row.mapping_id ? String(row.mapping_id) : `legacy-${String(row.client_id)}`,
      managedTenantId,
      entraTenantId,
      clientId: String(row.client_id),
      clientName: row.client_name != null && String(row.client_name).trim().length > 0 ? String(row.client_name) : null,
      revision,
      partitionCriteria,
      resolverPartitionCriteria: toResolverPartitionCriteria(partitionCriteria),
      deactivateExcludedContactsOverride,
      effectiveDeactivateExcludedContacts:
        deactivateExcludedContactsOverride !== null
          ? deactivateExcludedContactsOverride
          : effectiveFilterConfig.deactivateExcludedContacts,
      displayName,
      primaryDomain,
      clientPortalEntraProvisioningMode: portalPolicy.provisioningMode,
      clientPortalEntraProvisioningModeOverride: portalPolicy.provisioningModeOverride,
      clientPortalEntitlementGroupId: portalPolicy.entitlementGroupId,
      clientPortalEntitlementMembershipMode: portalPolicy.entitlementMembershipMode,
      clientPortalDefaultRoleName: portalPolicy.defaultRoleName,
      clientPortalDefaultRoleNameOverride: portalPolicy.defaultRoleNameOverride,
      clientPortalWorkflowTarget: portalPolicy.workflowTarget,
      clientPortalWorkflowConfig: portalPolicy.workflowConfig,
    };
  });

  const priorLinkRows = (await db
    .table('entra_contact_links')
    .where({ entra_tenant_id: entraTenantId })
    .select([
      'link_id',
      'contact_name_id',
      'client_id',
      'entra_tenant_id',
      'entra_object_id',
      'is_active',
      'link_status',
    ])) as Array<Record<string, unknown>>;

  const priorLinks: EntraPriorCanonicalLink[] = priorLinkRows
    .filter((row) => Boolean(row?.entra_object_id && row?.client_id))
    .map((row) => ({
      linkId: String(row.link_id),
      contactNameId: String(row.contact_name_id),
      clientId: String(row.client_id),
      entraTenantId: String(row.entra_tenant_id),
      entraObjectId: String(row.entra_object_id),
      isActive: Boolean(row.is_active),
      linkStatus: String(row.link_status ?? (row.is_active ? 'active' : 'inactive')),
    }));

  const normalizedEntraTenantId = normalizeEntraId(entraTenantId);
  const openConflictQuery = db.table('entra_contact_reconciliation_queue').where({
    managed_tenant_id: managedTenantId,
    status: 'open',
  });
  if (typeof openConflictQuery.whereNull === 'function') {
    openConflictQuery.whereNull('client_id');
  }
  const openConflictRows = (await Promise.resolve(
    openConflictQuery.select(['entra_tenant_id', 'entra_object_id', 'payload'])
  ).catch(() => [])) as Array<{
    entra_tenant_id?: unknown;
    entra_object_id?: unknown;
    payload?: unknown;
  }>;

  const openConflictObjectIds = openConflictRows
    .filter((row) => {
      if (parseObject(row.payload).reason !== ENTRA_OWNERSHIP_CONFLICT_REASON) {
        return false;
      }
      if (row.entra_tenant_id === undefined || row.entra_tenant_id === null) {
        return true;
      }
      return normalizeEntraId(String(row.entra_tenant_id)) === normalizedEntraTenantId;
    })
    .map((row) =>
      normalizeEntraId(typeof row.entra_object_id === 'string' ? row.entra_object_id : null)
    )
    .filter((id): id is string => id !== null);

  return {
    tenantId: params.tenantId,
    managedTenantId,
    entraTenantId,
    displayName,
    primaryDomain,
    mappings,
    effectiveFilterConfig,
    fieldSyncConfig,
    deactivateOnEntitlementRemoval: ssoDefaults.deactivateOnEntitlementRemoval,
    priorLinks,
    openConflictObjectIds,
  };
}

/**
 * Loads the managed directory context, collects ONE coherent directory snapshot
 * across all active sibling mappings and eligibility filters (or uses a caller-provided
 * snapshot), and runs the single ownership decision + transition planner.
 */
export async function planManagedDirectorySyncWithDb(
  knex: Knex,
  input: PlanManagedDirectorySyncInput
): Promise<PlannedManagedDirectorySyncResult | null> {
  const context = await loadManagedDirectorySyncContextWithDb(knex, {
    tenantId: input.tenantId,
    managedTenantId: input.managedTenantId,
    clientId: input.clientId,
    userFilterConfigOverride: input.userFilterConfigOverride,
  });

  if (!context) {
    return null;
  }

  let snapshot = input.snapshot;
  if (!snapshot) {
    if (!input.adapter) {
      throw new Error(
        'planManagedDirectorySyncWithDb requires either a pre-collected snapshot or an EntraProviderAdapter.'
      );
    }

    const siblingMappings: EntraSiblingMappingRule[] = context.mappings.map((mapping) => ({
      mappingId: mapping.mappingId,
      clientId: mapping.clientId,
      partitionCriteria: mapping.resolverPartitionCriteria,
    }));

    snapshot = await input.adapter.collectDirectorySnapshot({
      includeGroupCatalog: false,
      includeSharedMailboxes: true,
      ...input.snapshotOptions,
      tenant: context.tenantId,
      managedTenantId: context.managedTenantId,
      entraTenantId: context.entraTenantId,
      siblingMappings,
      includeGroupIds: context.effectiveFilterConfig.includeGroupIds,
      excludeGroupIds: context.effectiveFilterConfig.excludeGroupIds,
    });
  }

  const plan = planDirectorySyncTransitions({
    tenantId: context.tenantId,
    managedTenantId: context.managedTenantId,
    entraTenantId: context.entraTenantId,
    snapshot,
    mappings: context.mappings,
    effectiveFilterConfig: context.effectiveFilterConfig,
    priorLinks: context.priorLinks,
    openConflictObjectIds: context.openConflictObjectIds,
  });

  return { context, plan };
}

export async function planManagedDirectorySync(
  input: PlanManagedDirectorySyncInput
): Promise<PlannedManagedDirectorySyncResult | null> {
  return runWithTenant(input.tenantId, async () => {
    const { knex } = await createTenantKnex();
    return planManagedDirectorySyncWithDb(knex, input);
  });
}

/**
 * Persists/deduplicates ownership conflicts and clears resolved conflicts for a
 * planned directory run. Strictly a no-op when `dryRun: true`.
 */
export async function reconcilePlannedDirectoryConflictsWithDb(
  knex: Knex,
  plan: EntraDirectorySyncPlan,
  options?: { dryRun?: boolean }
): Promise<ReconcileEntraOwnershipConflictQueueResult> {
  if (options?.dryRun) {
    return { inserted: 0, updated: 0, resolved: 0, queueItemIds: [] };
  }

  const groupDisplayNames: Record<string, string> = {};
  for (const group of plan.snapshot?.groups?.groups ?? []) {
    const normalizedId = normalizeEntraId(group.id);
    const displayName =
      typeof group.displayName === 'string' && group.displayName.trim().length > 0
        ? group.displayName.trim()
        : null;
    if (normalizedId && displayName) {
      groupDisplayNames[normalizedId] = displayName;
    }
  }
  const hasGroupDisplayNames = Object.keys(groupDisplayNames).length > 0;

  const queueResult = await reconcileEntraOwnershipConflictQueueWithDb(knex, {
    tenantId: plan.tenantId,
    managedTenantId: plan.managedTenantId,
    entraTenantId: plan.entraTenantId,
    conflicts: plan.conflictTransitions.map((transition) => ({
      entraObjectId: transition.identity.entraObjectId,
      userPrincipalName: transition.user.userPrincipalName,
      displayName: transition.user.displayName,
      email: transition.user.email,
      competingOwners: transition.competingOwners.map((owner) => ({
        mappingId: owner.mappingId,
        clientId: owner.clientId,
        matchedCriteria: owner.matchedCriteria,
      })),
      priorOwner: transition.priorOwner
        ? {
            linkId: transition.priorOwner.linkId,
            clientId: transition.priorOwner.clientId,
            contactNameId: transition.priorOwner.contactNameId,
            isActive: transition.priorOwner.isActive,
          }
        : null,
      ...(hasGroupDisplayNames ? { groupDisplayNames } : {}),
    })),
    resolvedIdentities: plan.resolvedNonConflictIdentities,
    snapshotId: plan.snapshotId,
    snapshotRevision: plan.snapshotRevision,
    dryRun: false,
  });

  // S12 (F038): For overlapping identities, detect suspect legacy co-managed seat
  // assignments (`contact_id IS NULL`) across the prior-owner client and all
  // competing clients without revoking, backfilling, or granting broader authority.
  if (plan.conflictTransitions.length > 0) {
    const db = tenantDb(knex, plan.tenantId);
    for (const conflict of plan.conflictTransitions) {
      const priorContactEmails: Array<string | null> = [];
      if (conflict.priorOwner?.contactNameId && conflict.priorOwner?.clientId) {
        const priorContact = (await db
          .table('contacts')
          .where({
            contact_name_id: conflict.priorOwner.contactNameId,
            client_id: conflict.priorOwner.clientId,
          })
          .first(['email', 'entra_user_principal_name'])) as
          | { email?: unknown; entra_user_principal_name?: unknown }
          | undefined;
        if (priorContact?.email) {
          priorContactEmails.push(String(priorContact.email));
        }
        if (priorContact?.entra_user_principal_name) {
          priorContactEmails.push(String(priorContact.entra_user_principal_name));
        }
      }

      await recordSuspectLegacyCoManagedSeatReviewsInTrx(knex, {
        tenantId: plan.tenantId,
        managedTenantId: plan.managedTenantId,
        entraTenantId: conflict.identity.entraTenantId,
        entraObjectId: conflict.identity.entraObjectId,
        triggerKind: 'overlap',
        clientIds: conflict.affectedClientIds,
        candidateEmails: collectNormalizedIdentityEmails({
          email: conflict.user.email,
          userPrincipalName: conflict.user.userPrincipalName,
          contactEmails: priorContactEmails,
        }),
        linkId: conflict.priorOwner?.linkId ?? null,
        sourceClientId: conflict.priorOwner?.clientId ?? null,
        sourceContactNameId: conflict.priorOwner?.contactNameId ?? null,
        entraDisplayName: conflict.user.displayName,
        entraEmail: conflict.user.email,
        entraUserPrincipalName: conflict.user.userPrincipalName,
        snapshotId: plan.snapshotId,
        snapshotRevision: plan.snapshotRevision,
        reason: 'ownership_conflict',
        competingClientIds: conflict.competingOwners.map((owner) => owner.clientId),
      });
    }
  }

  return queueResult;
}

export async function reconcilePlannedDirectoryConflicts(
  plan: EntraDirectorySyncPlan,
  options?: { dryRun?: boolean }
): Promise<ReconcileEntraOwnershipConflictQueueResult> {
  if (options?.dryRun) {
    return { inserted: 0, updated: 0, resolved: 0, queueItemIds: [] };
  }
  return runWithTenant(plan.tenantId, async () => {
    const { knex } = await createTenantKnex();
    return reconcilePlannedDirectoryConflictsWithDb(knex, plan, { dryRun: false });
  });
}

/**
 * Selects the target client's slice from a planned directory sync without
 * re-evaluating the ownership resolver.
 */
export function selectClientSyncPlanSlice(
  plan: EntraDirectorySyncPlan,
  clientId?: string | null
): EntraClientSyncPlanSlice | null {
  const requestedClientId = typeof clientId === 'string' ? clientId.trim() : '';
  if (requestedClientId) {
    return plan.clientSlicesById[requestedClientId] ?? null;
  }
  return plan.clientSlices[0] ?? null;
}
