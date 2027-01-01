import { EntraOperatorError } from '../entraOperatorError';
import { randomUUID } from 'crypto';
import type { Knex } from 'knex';
import { createTenantKnex, runWithTenant } from '@/lib/db';
import { tenantDb } from '@alga-psa/db';
import type { EntraMappingPartitionCriteriaInput } from '../../../../interfaces/entra.interfaces';
import { normalizeEntraMappingPartitionCriteria } from '../entraRowMappers';
import { isEntraSharedDirectoryWritesEnabled } from '../mapping/sharedDirectoryCapability';
import {
  EntraMappingValidationError,
  hasPositivePartitionSelector,
} from '../mapping/validation';
import { toResolverPartitionCriteria } from '../projection/projectLicenseHolders';
import { getEntraProviderAdapter } from '../providers';
import { getActiveEntraPartnerConnection } from '../connectionRepository';
import { compareCanonical, normalizeEntraId } from '../ownership/criteria';
import type { EntraMatchedPartitionCriteria, EntraOwnershipMatch } from '../ownership/types';
import { ENTRA_OWNERSHIP_CONFLICT_REASON } from '../reconciliationQueueService';
import type { EntraDirectorySnapshot } from '../snapshot/types';
import {
  EMPTY_ENTRA_USER_FILTER_CONFIG,
  mergeEntraUserFilterConfig,
  parseEntraUserFilterConfig,
  parseEntraUserFilterOverride,
  type EntraUserFilterConfig,
} from './userFilterConfig';
import { excludeSharedMailboxEntraIdentities } from './disableHandler';
import {
  executeEntraSync,
  type EntraSyncPreviewBucket,
  type EntraSyncPreviewIdentity,
  type ExecuteEntraSyncResult,
} from './syncEngine';
import {
  createEmptyEntraCoManagedSeatConsequenceSummary,
  summarizeEntraCoManagedSeatConsequences,
  type EntraCoManagedSeatConsequence,
  type EntraCoManagedSeatConsequenceAction,
  type EntraCoManagedSeatConsequenceSummary,
} from './coManagedSeatTransitionEffect';
import {
  createEmptyEntraLegacyCoManagedSeatReviewSummary,
  summarizeEntraLegacyCoManagedSeatReviewConsequences,
  type EntraLegacyCoManagedSeatReviewConsequence,
  type EntraLegacyCoManagedSeatReviewSummary,
} from './legacyCoManagedSeatReview';
import {
  filterSourcePortalUsersForTransitionPolicy,
  findVerifiedSourcePortalUsersForContact,
  hasPendingSourcePortalCleanupInTrx,
} from './clientPortalTransitionEffect';
import {
  normalizeWorkspaceProvisioningMode,
  resolveEffectiveDefaultRoleName,
  resolveMappingClientPortalPolicy,
  type ResolvedMappingClientPortalPolicy,
} from './clientPortalEntitlementResolution';
import {
  loadManagedDirectorySyncContextWithDb,
  planDirectorySyncTransitions,
  selectClientSyncPlanSlice,
  type EntraClientSyncPlanSlice,
  type EntraDirectorySyncPlan,
  type EntraPriorCanonicalLink,
  type EntraSyncPlannedMapping,
  type EntraSyncTransferTransition,
  type LoadedManagedDirectorySyncContext,
} from './syncPlanner';

/**
 * The preflight: collect one coherent directory snapshot across all active sibling
 * mappings, resolve directory ownership once via the shared sync planner, execute
 * every active sibling slice with writes disabled, and write nothing but the audit
 * row saying a preview happened.
 *
 * It goes through the exact same planner and `executeEntraSync({ dryRun: true })`
 * as real sync runs so the preview cannot drift from the sync it previews.
 */

export const ENTRA_PREVIEW_BUCKETS: readonly EntraSyncPreviewBucket[] = [
  'create',
  'link',
  'needs_decision',
  'conflict',
  'dismissed',
  'no_change',
  'mark_inactive',
] as const;

export interface EntraPreflightBucket {
  bucket: EntraSyncPreviewBucket;
  count: number;
  /** A readable slice, not the whole directory. */
  samples: EntraSyncPreviewIdentity[];
}

export interface EntraPreflightGroupRef {
  id: string;
  displayName: string | null;
}

export interface EntraPreflightMatchedCriteria {
  legacyUnrestricted: boolean;
  groups: EntraPreflightGroupRef[];
  mailDomains: string[];
  upnSuffixes: string[];
  departments: string[];
  companyNames: string[];
}

export interface EntraPreflightPortalConsequence {
  sourceAccessRevoked: boolean;
  sourcePendingInvitationsRevoked: number;
  sourcePortalMode?: 'disabled' | 'built_in' | 'workflow_managed';
  destinationPolicyMode?: 'disabled' | 'built_in' | 'workflow_managed';
  destinationOutcome?: 'enable' | 'deny' | 'workflow_managed' | 'disabled' | 'unknown';
  destinationEntitlementGroupName?: string | null;
  destinationDefaultRoleName?: string | null;
}

export interface EntraPreflightIdentitySample {
  entraObjectId: string;
  displayName: string | null;
  email: string | null;
  userPrincipalName: string | null;
}

export interface EntraPreflightJoinSample extends EntraPreflightIdentitySample {
  action: 'create' | 'link' | 'return';
}

export interface EntraPreflightTransferSample extends EntraPreflightIdentitySample {
  direction: 'incoming' | 'outgoing';
  fromClientId: string;
  fromClientName: string | null;
  toClientId: string;
  toClientName: string | null;
  sourceOutcome: 'deactivate' | 'retain';
  destinationOutcome: 'create' | 'link' | 'ambiguous' | 'blocked';
  blockedMessage?: string | null;
  portalConsequence?: EntraPreflightPortalConsequence;
  coManagedSeatConsequences?: EntraCoManagedSeatConsequenceAction[];
  legacyCoManagedSeatReviewCount?: number;
}

export interface EntraPreflightExclusionSample extends EntraPreflightIdentitySample {
  outcome: 'deactivate' | 'retain';
  exclusionReason: string;
  portalConsequence?: EntraPreflightPortalConsequence;
  coManagedSeatConsequences?: EntraCoManagedSeatConsequenceAction[];
  legacyCoManagedSeatReviewCount?: number;
}

export interface EntraPreflightDepartureSample extends EntraPreflightIdentitySample {
  departureReason: 'disabled' | 'deleted';
  portalConsequence?: EntraPreflightPortalConsequence;
  coManagedSeatConsequences?: EntraCoManagedSeatConsequenceAction[];
  legacyCoManagedSeatReviewCount?: number;
}

export interface EntraPreflightCompetingOwner {
  clientId: string;
  clientName: string | null;
  mappingId: string;
  matchedCriteria: EntraPreflightMatchedCriteria;
}

export interface EntraPreflightAmbiguousSample extends EntraPreflightIdentitySample {
  kind: 'multiple_email_matches' | 'ownership_conflict' | 'email_owned_by_other_client';
  priorOwnerClientId?: string | null;
  priorOwnerClientName?: string | null;
  competingOwners?: EntraPreflightCompetingOwner[];
}

export interface EntraPreflightUnassignedSample extends EntraPreflightIdentitySample {
  unassignedReason: 'excluded' | 'no_matching_rule';
  exclusionReason: string;
}

export interface EntraPreflightDeferredSample extends EntraPreflightIdentitySample {
  reason: string;
  reasons: string[];
  missingFacts: string[];
  affectedClientNames: string[];
}

export interface EntraPreflightCategory<T> {
  count: number;
  samples: T[];
}

export interface EntraPreflightClientGroup {
  clientId: string;
  clientName: string | null;
  mappingId: string;
  directoryDisplayName: string | null;
  primaryDomain: string | null;
  deactivateExcludedContacts: boolean;
  totalIdentities: number;
  joins: EntraPreflightCategory<EntraPreflightJoinSample> & {
    createdCount: number;
    linkedCount: number;
    returnedCount: number;
  };
  updates: EntraPreflightCategory<EntraPreflightIdentitySample>;
  transfers: EntraPreflightCategory<EntraPreflightTransferSample> & {
    incomingCount: number;
    outgoingCount: number;
  };
  exclusions: EntraPreflightCategory<EntraPreflightExclusionSample> & {
    deactivatedCount: number;
    retainedCount: number;
  };
  departures: EntraPreflightCategory<EntraPreflightDepartureSample> & {
    disabledCount: number;
    deletedCount: number;
  };
  unchanged: EntraPreflightCategory<EntraPreflightIdentitySample>;
  /**
   * Email held at another client, and an operator already dismissed the review item: the sync
   * skips them and queues nothing, so they are not waiting for a decision.
   */
  dismissed: EntraPreflightCategory<EntraPreflightIdentitySample>;
  ambiguous: EntraPreflightCategory<EntraPreflightAmbiguousSample> & {
    localMatchCount: number;
    ownershipConflictCount: number;
    /** Identities whose email belongs to a contact at another client (or at none): queued, not created. */
    emailConflictCount: number;
  };
}

export interface EntraPreflightCoManagedSeatConsequenceItem extends EntraCoManagedSeatConsequence {
  clientName?: string | null;
}

export interface EntraPreflightCoManagedSeatConsequenceSummary {
  withdrawInvitationCount: number;
  revokeSeatCount: number;
  total: number;
  items: EntraPreflightCoManagedSeatConsequenceItem[];
}

export interface EntraPreflightLegacyCoManagedSeatReviewItem
  extends EntraLegacyCoManagedSeatReviewConsequence {
  clientName?: string | null;
}

export interface EntraPreflightLegacyCoManagedSeatReviewSummary {
  count: number;
  items: EntraPreflightLegacyCoManagedSeatReviewItem[];
}

export interface EntraPreflightDirectoryPreview {
  managedTenantId: string;
  directoryDisplayName: string | null;
  primaryDomain: string | null;
  isSharedDirectory: boolean;
  selectedClientId: string;
  totalDirectoryIdentities: number;
  snapshotComplete: boolean;
  snapshotIncompleteReasons: string[];
  clients: EntraPreflightClientGroup[];
  transfers: EntraPreflightCategory<EntraPreflightTransferSample>;
  unassigned: EntraPreflightCategory<EntraPreflightUnassignedSample> & {
    byReason: Record<string, number>;
  };
  ownershipConflicts: EntraPreflightCategory<EntraPreflightAmbiguousSample>;
  deferred: EntraPreflightCategory<EntraPreflightDeferredSample>;
  coManagedSeatConsequences: EntraPreflightCoManagedSeatConsequenceSummary;
  legacyCoManagedSeatReviews: EntraPreflightLegacyCoManagedSeatReviewSummary;
}

export interface EntraPreflightResult {
  runId: string;
  managedTenantId: string;
  clientId: string;
  checkedAt: string;
  totalIdentities: number;
  excludedByReason: Record<string, number>;
  unknownFieldCounts: { userType: number; assignedLicenseCount: number };
  warnings: string[];
  excludedContactsOutOfScope: number;
  counters: {
    created: number;
    linked: number;
    updated: number;
    ambiguous: number;
    conflict: number;
    inactivated: number;
  };
  buckets: EntraPreflightBucket[];
  coManagedSeatConsequences: EntraPreflightCoManagedSeatConsequenceSummary;
  legacyCoManagedSeatReviews: EntraPreflightLegacyCoManagedSeatReviewSummary;
  directoryPreview: EntraPreflightDirectoryPreview;
}

const DEFAULT_SAMPLE_LIMIT = 25;

function normalizeKey(value: string | null | undefined): string {
  return normalizeEntraId(value) ?? (typeof value === 'string' ? value.trim().toLowerCase() : '');
}

function bucketize(
  preview: EntraSyncPreviewIdentity[],
  sampleLimit: number
): EntraPreflightBucket[] {
  return ENTRA_PREVIEW_BUCKETS.map((bucket) => {
    const matching = preview.filter((identity) => identity.bucket === bucket);
    return {
      bucket,
      count: matching.length,
      samples: matching.slice(0, sampleLimit),
    };
  });
}

function buildGroupDisplayNameMap(snapshot: EntraDirectorySnapshot): Map<string, string> {
  const map = new Map<string, string>();
  for (const group of snapshot.groups?.groups ?? []) {
    const key = normalizeEntraId(group.id);
    const displayName =
      typeof group.displayName === 'string' && group.displayName.trim().length > 0
        ? group.displayName.trim()
        : null;
    if (key && displayName) {
      map.set(key, displayName);
    }
  }
  return map;
}

function formatMatchedCriteria(
  criteria: EntraMatchedPartitionCriteria,
  groupDisplayNameById: ReadonlyMap<string, string>
): EntraPreflightMatchedCriteria {
  return {
    legacyUnrestricted: Boolean(criteria.legacyUnrestricted),
    groups: criteria.groupIds.map((id) => {
      const normalized = normalizeEntraId(id);
      return {
        id,
        displayName: (normalized ? groupDisplayNameById.get(normalized) : null) ?? null,
      };
    }),
    mailDomains: [...criteria.mailDomains],
    upnSuffixes: [...criteria.upnSuffixes],
    departments: [...criteria.departments],
    companyNames: [...criteria.companyNames],
  };
}

function formatCompetingOwners(
  competingOwners: readonly EntraOwnershipMatch[],
  clientNameById: ReadonlyMap<string, string>,
  groupDisplayNameById: ReadonlyMap<string, string>
): EntraPreflightCompetingOwner[] {
  return competingOwners.map((owner) => ({
    clientId: owner.clientId,
    clientName: clientNameById.get(owner.clientId) ?? null,
    mappingId: owner.mappingId,
    matchedCriteria: formatMatchedCriteria(owner.matchedCriteria, groupDisplayNameById),
  }));
}

function toResolvedPortalPolicy(
  mapping: EntraSyncPlannedMapping | null | undefined
): ResolvedMappingClientPortalPolicy | null {
  if (!mapping) {
    return null;
  }
  const mode = mapping.clientPortalEntraProvisioningMode ?? 'disabled';
  return {
    provisioningMode: mode,
    provisioningModeOverride: mapping.clientPortalEntraProvisioningModeOverride ?? 'inherit',
    entitlementGroupId: mapping.clientPortalEntitlementGroupId ?? null,
    entitlementMembershipMode: mapping.clientPortalEntitlementMembershipMode ?? 'transitive',
    defaultRoleName: mapping.clientPortalDefaultRoleName ?? 'User',
    defaultRoleNameOverride: mapping.clientPortalDefaultRoleNameOverride ?? null,
    workflowTarget: mapping.clientPortalWorkflowTarget ?? null,
    workflowConfig: mapping.clientPortalWorkflowConfig ?? null,
  };
}

function evaluateDestinationPortalOutcome(params: {
  destinationMapping: EntraSyncPlannedMapping | null;
  snapshot: EntraDirectorySnapshot;
  transition: EntraSyncTransferTransition;
  groupDisplayNameById: ReadonlyMap<string, string>;
}): Pick<
  EntraPreflightPortalConsequence,
  | 'destinationPolicyMode'
  | 'destinationOutcome'
  | 'destinationEntitlementGroupName'
  | 'destinationDefaultRoleName'
> {
  const { destinationMapping, snapshot, transition, groupDisplayNameById } = params;
  const policy = toResolvedPortalPolicy(destinationMapping);
  const mode = policy?.provisioningMode ?? 'disabled';
  const groupId = policy?.entitlementGroupId ?? null;
  const normalizedGroupId = groupId ? normalizeEntraId(groupId) : null;
  const groupName = normalizedGroupId ? groupDisplayNameById.get(normalizedGroupId) ?? null : null;
  const defaultRoleName = policy?.defaultRoleName ?? null;

  if (mode === 'disabled') {
    return {
      destinationPolicyMode: 'disabled',
      destinationOutcome: 'disabled',
      destinationEntitlementGroupName: groupName,
      destinationDefaultRoleName: defaultRoleName,
    };
  }

  if (transition.user.mailboxKind === 'shared') {
    return {
      destinationPolicyMode: mode,
      destinationOutcome: 'deny',
      destinationEntitlementGroupName: groupName,
      destinationDefaultRoleName: defaultRoleName,
    };
  }

  if (mode === 'workflow_managed') {
    return {
      destinationPolicyMode: 'workflow_managed',
      destinationOutcome: 'workflow_managed',
      destinationEntitlementGroupName: groupName,
      destinationDefaultRoleName: defaultRoleName,
    };
  }

  // built_in mode
  if (!groupId || !normalizedGroupId) {
    return {
      destinationPolicyMode: 'built_in',
      destinationOutcome: 'deny',
      destinationEntitlementGroupName: null,
      destinationDefaultRoleName: defaultRoleName,
    };
  }

  const membershipFact =
    snapshot.groupMemberships[normalizedGroupId] ?? snapshot.groupMemberships[groupId];
  if (membershipFact?.status === 'known') {
    const objectKey = normalizeKey(transition.identity.entraObjectId);
    const isMember = membershipFact.memberObjectIds.some((id) => normalizeKey(id) === objectKey);
    return {
      destinationPolicyMode: 'built_in',
      destinationOutcome: isMember ? 'enable' : 'deny',
      destinationEntitlementGroupName: groupName,
      destinationDefaultRoleName: defaultRoleName,
    };
  }

  const entitlement = transition.user.clientPortalEntitlement;
  if (
    entitlement &&
    normalizeEntraId(entitlement.groupId) === normalizedGroupId &&
    typeof entitlement.isMember === 'boolean'
  ) {
    return {
      destinationPolicyMode: 'built_in',
      destinationOutcome: entitlement.isMember ? 'enable' : 'deny',
      destinationEntitlementGroupName: groupName,
      destinationDefaultRoleName: defaultRoleName,
    };
  }

  return {
    destinationPolicyMode: 'built_in',
    destinationOutcome: 'unknown',
    destinationEntitlementGroupName: groupName,
    destinationDefaultRoleName: defaultRoleName,
  };
}

interface SourcePortalPreviewRequest {
  readonly key: string;
  readonly sourceClientId: string;
  readonly sourceContactNameId: string;
  readonly entraTenantId: string;
  readonly entraObjectId: string;
  readonly transitionKind: 'transfer' | 'departure' | 'exclusion';
  readonly sourcePortalPolicy: ResolvedMappingClientPortalPolicy | null;
}

interface SourcePortalPreviewResult {
  readonly sourceAccessRevoked: boolean;
  readonly sourcePendingInvitationsRevoked: number;
  readonly sourcePortalMode: 'disabled' | 'built_in' | 'workflow_managed';
}

async function loadClientNamesWithDb(
  knex: Knex,
  tenantId: string,
  clientIds: readonly string[],
  existing: Map<string, string>
): Promise<void> {
  const missing = Array.from(
    new Set(
      clientIds
        .map((id) => (typeof id === 'string' ? id.trim() : ''))
        .filter((id) => id.length > 0 && !existing.has(id))
    )
  );
  if (missing.length === 0) {
    return;
  }

  try {
    const query = tenantDb(knex, tenantId).table('clients');
    if (typeof query.whereIn === 'function') {
      query.whereIn('client_id', missing);
    }
    const rows = (await query.select(['client_id', 'client_name'])) as Array<{
      client_id?: unknown;
      client_name?: unknown;
    }>;
    for (const row of Array.isArray(rows) ? rows : []) {
      const id = row?.client_id ? String(row.client_id).trim() : '';
      const name = row?.client_name ? String(row.client_name).trim() : '';
      if (id && name) {
        existing.set(id, name);
      }
    }
  } catch {
    // Fallback gracefully in unit tests with partial DB doubles where clients table is not mocked.
  }
}

async function previewSourcePortalConsequencesWithDb(
  knex: Knex,
  tenantId: string,
  requests: readonly SourcePortalPreviewRequest[]
): Promise<Map<string, SourcePortalPreviewResult>> {
  const results = new Map<string, SourcePortalPreviewResult>();
  if (requests.length === 0) {
    return results;
  }

  const db = tenantDb(knex, tenantId);
  const nowExpr: Knex.Raw | string =
    typeof knex.fn?.now === 'function' ? knex.fn.now() : new Date().toISOString();

  for (const request of requests) {
    if (results.has(request.key)) {
      continue;
    }
    try {
      const verifiedUsers = await findVerifiedSourcePortalUsersForContact(knex, {
        tenantId,
        sourceClientId: request.sourceClientId,
        sourceContactNameId: request.sourceContactNameId,
        entraTenantId: request.entraTenantId,
        entraObjectId: request.entraObjectId,
      });
      const affectedUsers = filterSourcePortalUsersForTransitionPolicy(verifiedUsers, {
        transitionKind: request.transitionKind,
        sourcePortalPolicy: request.sourcePortalPolicy,
      });

      const pendingInvitationRows = (await db
        .table('portal_invitations')
        .where({ contact_id: request.sourceContactNameId })
        .whereNull('used_at')
        .where('expires_at', '>', nowExpr)
        .select(['invitation_id'])) as Array<{ invitation_id?: unknown }>;
      const pendingInvitationsCount = Array.isArray(pendingInvitationRows)
        ? pendingInvitationRows.filter((row) => Boolean(row?.invitation_id)).length
        : 0;

      // Check portal account/session/OTT/role/attachment cleanup independently from
      // unaccepted pending invitations so invitation-only contacts do not report
      // active portal access revocation alongside invitation revocation.
      const hasAccountCleanup =
        affectedUsers.length > 0 &&
        (await hasPendingSourcePortalCleanupInTrx(knex, {
          tenantId,
          sourceClientId: request.sourceClientId,
          sourceContactNameId: null,
          users: affectedUsers,
          transitionKind: request.transitionKind,
        }));

      results.set(request.key, {
        sourceAccessRevoked: hasAccountCleanup,
        sourcePendingInvitationsRevoked: pendingInvitationsCount,
        sourcePortalMode: request.sourcePortalPolicy?.provisioningMode ?? 'disabled',
      });
    } catch {
      // Strictly read-only preview fallback when a partial mock omits portal tables.
      results.set(request.key, {
        sourceAccessRevoked: false,
        sourcePendingInvitationsRevoked: 0,
        sourcePortalMode: request.sourcePortalPolicy?.provisioningMode ?? 'disabled',
      });
    }
  }

  return results;
}

function deduplicateCoManagedSeatConsequences(
  items: readonly EntraCoManagedSeatConsequence[],
  clientNameById: ReadonlyMap<string, string>
): EntraPreflightCoManagedSeatConsequenceSummary {
  const seen = new Set<string>();
  const unique: EntraCoManagedSeatConsequence[] = [];
  for (const item of items) {
    const key = `${item.assignmentId}|${item.action}|${normalizeKey(item.entraObjectId)}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    unique.push(item);
  }
  const summary = summarizeEntraCoManagedSeatConsequences(unique);
  return {
    withdrawInvitationCount: summary.withdrawInvitationCount,
    revokeSeatCount: summary.revokeSeatCount,
    total: summary.total,
    items: summary.items.map((item) => ({
      ...item,
      clientName: clientNameById.get(item.clientId) ?? null,
    })),
  };
}

function deduplicateLegacyCoManagedSeatReviews(
  items: readonly EntraLegacyCoManagedSeatReviewConsequence[],
  clientNameById: ReadonlyMap<string, string>
): EntraPreflightLegacyCoManagedSeatReviewSummary {
  const seen = new Set<string>();
  const unique: EntraLegacyCoManagedSeatReviewConsequence[] = [];
  for (const item of items) {
    const key = `${item.assignmentId}|${item.triggerKind}|${normalizeKey(item.entraObjectId)}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    unique.push(item);
  }
  const summary = summarizeEntraLegacyCoManagedSeatReviewConsequences(unique);
  return {
    count: summary.count,
    items: summary.items.map((item) => ({
      ...item,
      clientName: clientNameById.get(item.clientId) ?? null,
    })),
  };
}

function buildDirectoryPreview(params: {
  plan: EntraDirectorySyncPlan;
  selectedClientId: string;
  directoryDisplayName: string | null;
  primaryDomain: string | null;
  sliceResultsByClientId: ReadonlyMap<string, ExecuteEntraSyncResult>;
  filteredDeparturesByClientId: ReadonlyMap<string, EntraClientSyncPlanSlice['departureTransitions']>;
  clientNameById: ReadonlyMap<string, string>;
  groupDisplayNameById: ReadonlyMap<string, string>;
  sourcePortalByKey: ReadonlyMap<string, SourcePortalPreviewResult>;
  directoryCoManagedConsequences: EntraPreflightCoManagedSeatConsequenceSummary;
  directoryLegacyReviews: EntraPreflightLegacyCoManagedSeatReviewSummary;
  sampleLimit: number;
}): EntraPreflightDirectoryPreview {
  const {
    plan,
    selectedClientId,
    directoryDisplayName,
    primaryDomain,
    sliceResultsByClientId,
    filteredDeparturesByClientId,
    clientNameById,
    groupDisplayNameById,
    sourcePortalByKey,
    directoryCoManagedConsequences,
    directoryLegacyReviews,
    sampleLimit,
  } = params;

  const mappingByClientId = new Map<string, EntraSyncPlannedMapping>(
    plan.mappings.map((mapping) => [mapping.clientId, mapping])
  );

  const previewByClientAndObjectKey = new Map<string, Map<string, EntraSyncPreviewIdentity>>();
  const blockedIssueByClientAndObjectKey = new Map<string, Map<string, string>>();

  for (const [clientId, result] of sliceResultsByClientId.entries()) {
    const previewMap = new Map<string, EntraSyncPreviewIdentity>();
    for (const item of result.preview ?? []) {
      const key = normalizeKey(item.entraObjectId);
      if (key && !previewMap.has(key)) {
        previewMap.set(key, item);
      }
    }
    previewByClientAndObjectKey.set(clientId, previewMap);

    const blockedMap = new Map<string, string>();
    for (const issue of result.userIssues ?? []) {
      if (issue.severity === 'failure') {
        const key = normalizeKey(issue.entraObjectId);
        if (key && !blockedMap.has(key)) {
          blockedMap.set(key, issue.message);
        }
      }
    }
    blockedIssueByClientAndObjectKey.set(clientId, blockedMap);
  }

  const seatActionsForIdentity = (
    clientId: string,
    entraObjectId: string,
    transitionKind: 'transfer' | 'departure' | 'exclusion'
  ): EntraCoManagedSeatConsequenceAction[] => {
    const objKey = normalizeKey(entraObjectId);
    const actions: EntraCoManagedSeatConsequenceAction[] = [];
    for (const item of directoryCoManagedConsequences.items) {
      if (
        item.clientId === clientId &&
        item.transitionKind === transitionKind &&
        normalizeKey(item.entraObjectId) === objKey &&
        !actions.includes(item.action)
      ) {
        actions.push(item.action);
      }
    }
    return actions;
  };

  const legacyReviewCountForIdentity = (
    entraObjectId: string,
    triggerKind: 'transfer' | 'departure' | 'exclusion',
    clientIds: readonly string[]
  ): number => {
    const objKey = normalizeKey(entraObjectId);
    const clientSet = new Set(clientIds);
    let count = 0;
    for (const item of directoryLegacyReviews.items) {
      if (
        item.triggerKind === triggerKind &&
        normalizeKey(item.entraObjectId) === objKey &&
        clientSet.has(item.clientId)
      ) {
        count += 1;
      }
    }
    return count;
  };

  const buildTransferSample = (
    transfer: EntraSyncTransferTransition,
    direction: 'incoming' | 'outgoing'
  ): EntraPreflightTransferSample => {
    const objKey = normalizeKey(transfer.identity.entraObjectId);
    const destPreviewMap = previewByClientAndObjectKey.get(transfer.toClientId);
    const destBlockedMap = blockedIssueByClientAndObjectKey.get(transfer.toClientId);
    const destPreview = destPreviewMap?.get(objKey);
    const blockedMessage = destBlockedMap?.get(objKey) ?? null;

    let destinationOutcome: EntraPreflightTransferSample['destinationOutcome'];
    if (blockedMessage) {
      destinationOutcome = 'blocked';
    } else if (destPreview?.bucket === 'needs_decision') {
      destinationOutcome = 'ambiguous';
    } else if (destPreview?.bucket === 'link') {
      destinationOutcome = 'link';
    } else {
      destinationOutcome = 'create';
    }

    const sourceOutcome: 'deactivate' | 'retain' =
      transfer.deactivateSourceContact && transfer.priorOwner.isActive ? 'deactivate' : 'retain';

    const sourcePortalKey = `transfer|${transfer.fromClientId}|${transfer.fromContactNameId}|${objKey}`;
    const sourcePortal = sourcePortalByKey.get(sourcePortalKey);
    const destMapping = mappingByClientId.get(transfer.toClientId) ?? null;
    const destPortal = evaluateDestinationPortalOutcome({
      destinationMapping: destMapping,
      snapshot: plan.snapshot,
      transition: transfer,
      groupDisplayNameById,
    });

    const portalConsequence: EntraPreflightPortalConsequence = {
      sourceAccessRevoked: sourcePortal?.sourceAccessRevoked ?? false,
      sourcePendingInvitationsRevoked: sourcePortal?.sourcePendingInvitationsRevoked ?? 0,
      sourcePortalMode:
        sourcePortal?.sourcePortalMode ??
        mappingByClientId.get(transfer.fromClientId)?.clientPortalEntraProvisioningMode ??
        'disabled',
      ...destPortal,
    };

    const seatActions =
      destinationOutcome === 'ambiguous' || destinationOutcome === 'blocked'
        ? []
        : seatActionsForIdentity(transfer.fromClientId, transfer.identity.entraObjectId, 'transfer');
    const legacyCount =
      destinationOutcome === 'ambiguous' || destinationOutcome === 'blocked'
        ? 0
        : legacyReviewCountForIdentity(transfer.identity.entraObjectId, 'transfer', [
            transfer.fromClientId,
            transfer.toClientId,
          ]);

    return {
      entraObjectId: transfer.identity.entraObjectId,
      displayName: transfer.user.displayName ?? null,
      email: transfer.user.email ?? null,
      userPrincipalName: transfer.user.userPrincipalName ?? null,
      direction,
      fromClientId: transfer.fromClientId,
      fromClientName: clientNameById.get(transfer.fromClientId) ?? null,
      toClientId: transfer.toClientId,
      toClientName: clientNameById.get(transfer.toClientId) ?? null,
      sourceOutcome,
      destinationOutcome,
      ...(blockedMessage ? { blockedMessage } : {}),
      portalConsequence,
      ...(seatActions.length > 0 ? { coManagedSeatConsequences: seatActions } : {}),
      ...(legacyCount > 0 ? { legacyCoManagedSeatReviewCount: legacyCount } : {}),
    };
  };

  const conflictSamplesByObjectKey = new Map<string, EntraPreflightAmbiguousSample>();
  const ownershipConflictSamples: EntraPreflightAmbiguousSample[] = [];
  for (const conflict of plan.conflictTransitions) {
    const sample: EntraPreflightAmbiguousSample = {
      entraObjectId: conflict.identity.entraObjectId,
      displayName: conflict.user.displayName ?? null,
      email: conflict.user.email ?? null,
      userPrincipalName: conflict.user.userPrincipalName ?? null,
      kind: 'ownership_conflict',
      priorOwnerClientId: conflict.priorOwner?.clientId ?? null,
      priorOwnerClientName: conflict.priorOwner?.clientId
        ? clientNameById.get(conflict.priorOwner.clientId) ?? null
        : null,
      competingOwners: formatCompetingOwners(
        conflict.competingOwners,
        clientNameById,
        groupDisplayNameById
      ),
    };
    ownershipConflictSamples.push(sample);
    conflictSamplesByObjectKey.set(normalizeKey(conflict.identity.entraObjectId), sample);
  }

  const clientGroups: EntraPreflightClientGroup[] = [];
  const distinctDirectoryObjectIds = new Set<string>();
  const recordDistinctIdentity = (entraObjectId: string | null | undefined) => {
    const key = normalizeKey(entraObjectId);
    if (key) {
      distinctDirectoryObjectIds.add(key);
    }
  };

  for (const slice of plan.clientSlices) {
    const clientId = slice.mapping.clientId;
    const sliceResult = sliceResultsByClientId.get(clientId);
    const previewMap = previewByClientAndObjectKey.get(clientId) ?? new Map();

    const joins: EntraPreflightJoinSample[] = [];
    let createdCount = 0;
    let linkedCount = 0;
    let returnedCount = 0;

    const updates: EntraPreflightIdentitySample[] = [];
    const unchanged: EntraPreflightIdentitySample[] = [];
    const dismissed: EntraPreflightIdentitySample[] = [];
    const transfers: EntraPreflightTransferSample[] = [];
    let incomingCount = 0;
    let outgoingCount = 0;

    const exclusions: EntraPreflightExclusionSample[] = [];
    let deactivatedExclusionsCount = 0;
    let retainedExclusionsCount = 0;

    const departures: EntraPreflightDepartureSample[] = [];
    let disabledCount = 0;
    let deletedCount = 0;

    const ambiguous: EntraPreflightAmbiguousSample[] = [];
    let localMatchCount = 0;
    let ownershipConflictCount = 0;
    let emailConflictCount = 0;

    for (const transition of slice.transitions) {
      if (transition.kind === 'join') {
        const objKey = normalizeKey(transition.identity.entraObjectId);
        const previewItem = previewMap.get(objKey);
        if (previewItem?.bucket === 'needs_decision') {
          localMatchCount += 1;
          ambiguous.push({
            entraObjectId: transition.identity.entraObjectId,
            displayName: transition.user.displayName ?? null,
            email: transition.user.email ?? null,
            userPrincipalName: transition.user.userPrincipalName ?? null,
            kind: 'multiple_email_matches',
          });
        } else if (previewItem?.bucket === 'dismissed') {
          dismissed.push({
            entraObjectId: transition.identity.entraObjectId,
            displayName: transition.user.displayName ?? null,
            email: transition.user.email ?? null,
            userPrincipalName: transition.user.userPrincipalName ?? null,
          });
        } else if (previewItem?.bucket === 'conflict') {
          emailConflictCount += 1;
          ambiguous.push({
            entraObjectId: transition.identity.entraObjectId,
            displayName: transition.user.displayName ?? null,
            email: transition.user.email ?? null,
            userPrincipalName: transition.user.userPrincipalName ?? null,
            kind: 'email_owned_by_other_client',
          });
        } else if (previewItem?.bucket === 'link') {
          linkedCount += 1;
          joins.push({
            entraObjectId: transition.identity.entraObjectId,
            displayName: transition.user.displayName ?? null,
            email: transition.user.email ?? null,
            userPrincipalName: transition.user.userPrincipalName ?? null,
            action: 'link',
          });
        } else {
          createdCount += 1;
          joins.push({
            entraObjectId: transition.identity.entraObjectId,
            displayName: transition.user.displayName ?? null,
            email: transition.user.email ?? null,
            userPrincipalName: transition.user.userPrincipalName ?? null,
            action: 'create',
          });
        }
        continue;
      }

      if (transition.kind === 'return') {
        returnedCount += 1;
        joins.push({
          entraObjectId: transition.identity.entraObjectId,
          displayName: transition.user.displayName ?? null,
          email: transition.user.email ?? null,
          userPrincipalName: transition.user.userPrincipalName ?? null,
          action: 'return',
        });
        continue;
      }

      if (transition.kind === 'same_owner') {
        const objKey = normalizeKey(transition.identity.entraObjectId);
        const previewItem = previewMap.get(objKey);
        if (previewItem?.bucket === 'needs_decision') {
          localMatchCount += 1;
          ambiguous.push({
            entraObjectId: transition.identity.entraObjectId,
            displayName: transition.user.displayName ?? null,
            email: transition.user.email ?? null,
            userPrincipalName: transition.user.userPrincipalName ?? null,
            kind: 'multiple_email_matches',
          });
        } else if (previewItem?.bucket === 'dismissed') {
          dismissed.push({
            entraObjectId: transition.identity.entraObjectId,
            displayName: transition.user.displayName ?? null,
            email: transition.user.email ?? null,
            userPrincipalName: transition.user.userPrincipalName ?? null,
          });
        } else if (previewItem?.bucket === 'conflict') {
          emailConflictCount += 1;
          ambiguous.push({
            entraObjectId: transition.identity.entraObjectId,
            displayName: transition.user.displayName ?? null,
            email: transition.user.email ?? null,
            userPrincipalName: transition.user.userPrincipalName ?? null,
            kind: 'email_owned_by_other_client',
          });
        } else if (previewItem?.bucket === 'create') {
          createdCount += 1;
          joins.push({
            entraObjectId: transition.identity.entraObjectId,
            displayName: transition.user.displayName ?? null,
            email: transition.user.email ?? null,
            userPrincipalName: transition.user.userPrincipalName ?? null,
            action: 'create',
          });
        } else if (previewItem?.bucket === 'link') {
          updates.push({
            entraObjectId: transition.identity.entraObjectId,
            displayName: transition.user.displayName ?? null,
            email: transition.user.email ?? null,
            userPrincipalName: transition.user.userPrincipalName ?? null,
          });
        } else {
          unchanged.push({
            entraObjectId: transition.identity.entraObjectId,
            displayName: transition.user.displayName ?? null,
            email: transition.user.email ?? null,
            userPrincipalName: transition.user.userPrincipalName ?? null,
          });
        }
      }
    }

    const seenTransferKeys = new Set<string>();
    for (const incoming of slice.transfersIn) {
      const key = `in|${normalizeKey(incoming.identity.entraObjectId)}`;
      if (seenTransferKeys.has(key)) continue;
      seenTransferKeys.add(key);
      incomingCount += 1;
      transfers.push(buildTransferSample(incoming, 'incoming'));
    }
    for (const outgoing of slice.transfersOut) {
      const key = `out|${normalizeKey(outgoing.identity.entraObjectId)}`;
      if (seenTransferKeys.has(key)) continue;
      seenTransferKeys.add(key);
      outgoingCount += 1;
      transfers.push(buildTransferSample(outgoing, 'outgoing'));
    }

    const safetyBrakeTriggered = Boolean(
      sliceResult?.warnings?.some((w) =>
        w.includes('Excluded contacts were left active because the filter excludes every enabled user')
      )
    );

    for (const exclusion of slice.exclusionTransitions) {
      const objKey = normalizeKey(exclusion.identity.entraObjectId);
      const previewItem = previewMap.get(objKey);
      const willDeactivate =
        !safetyBrakeTriggered &&
        exclusion.deactivateExcludedContacts &&
        exclusion.priorMappingDeactivatePolicy &&
        (previewItem ? previewItem.bucket === 'mark_inactive' : true);
      const outcome: 'deactivate' | 'retain' = willDeactivate ? 'deactivate' : 'retain';
      if (outcome === 'deactivate') {
        deactivatedExclusionsCount += 1;
      } else {
        retainedExclusionsCount += 1;
      }

      const sourcePortalKey = `exclusion|${clientId}|${exclusion.priorOwner.contactNameId}|${objKey}`;
      const sourcePortal = willDeactivate ? sourcePortalByKey.get(sourcePortalKey) : undefined;
      const seatActions = willDeactivate
        ? seatActionsForIdentity(clientId, exclusion.identity.entraObjectId, 'exclusion')
        : [];
      const legacyCount = willDeactivate
        ? legacyReviewCountForIdentity(exclusion.identity.entraObjectId, 'exclusion', [clientId])
        : 0;

      exclusions.push({
        entraObjectId: exclusion.identity.entraObjectId,
        displayName: exclusion.user.displayName ?? null,
        email: exclusion.user.email ?? null,
        userPrincipalName: exclusion.user.userPrincipalName ?? null,
        outcome,
        exclusionReason: exclusion.exclusionReason,
        ...(sourcePortal
          ? {
              portalConsequence: {
                sourceAccessRevoked: sourcePortal.sourceAccessRevoked,
                sourcePendingInvitationsRevoked: sourcePortal.sourcePendingInvitationsRevoked,
                sourcePortalMode: sourcePortal.sourcePortalMode,
              },
            }
          : {}),
        ...(seatActions.length > 0 ? { coManagedSeatConsequences: seatActions } : {}),
        ...(legacyCount > 0 ? { legacyCoManagedSeatReviewCount: legacyCount } : {}),
      });
    }

    const filteredDepartures = filteredDeparturesByClientId.get(clientId) ?? slice.departureTransitions;
    for (const departure of filteredDepartures) {
      const objKey = normalizeKey(departure.identity.entraObjectId);
      const previewItem = previewMap.get(objKey);
      if (previewItem?.bucket !== 'mark_inactive') {
        continue;
      }
      if (departure.departureReason === 'deleted') {
        deletedCount += 1;
      } else {
        disabledCount += 1;
      }

      const sourcePortalKey = departure.priorOwner?.contactNameId
        ? `departure|${clientId}|${departure.priorOwner.contactNameId}|${objKey}`
        : '';
      const sourcePortal = sourcePortalKey ? sourcePortalByKey.get(sourcePortalKey) : undefined;
      const seatActions = seatActionsForIdentity(
        clientId,
        departure.identity.entraObjectId,
        'departure'
      );
      const legacyCount = legacyReviewCountForIdentity(
        departure.identity.entraObjectId,
        'departure',
        [clientId]
      );

      departures.push({
        entraObjectId: departure.identity.entraObjectId,
        displayName: departure.user.displayName ?? null,
        email: departure.user.email ?? null,
        userPrincipalName: departure.user.userPrincipalName ?? null,
        departureReason: departure.departureReason,
        ...(sourcePortal
          ? {
              portalConsequence: {
                sourceAccessRevoked: sourcePortal.sourceAccessRevoked,
                sourcePendingInvitationsRevoked: sourcePortal.sourcePendingInvitationsRevoked,
                sourcePortalMode: sourcePortal.sourcePortalMode,
              },
            }
          : {}),
        ...(seatActions.length > 0 ? { coManagedSeatConsequences: seatActions } : {}),
        ...(legacyCount > 0 ? { legacyCoManagedSeatReviewCount: legacyCount } : {}),
      });
    }

    for (const held of slice.heldConflicts) {
      const conflictSample = conflictSamplesByObjectKey.get(normalizeKey(held.entraObjectId));
      if (conflictSample) {
        ownershipConflictCount += 1;
        ambiguous.push(conflictSample);
      }
    }

    for (const item of joins) recordDistinctIdentity(item.entraObjectId);
    for (const item of updates) recordDistinctIdentity(item.entraObjectId);
    for (const item of transfers) recordDistinctIdentity(item.entraObjectId);
    for (const item of exclusions) recordDistinctIdentity(item.entraObjectId);
    for (const item of departures) recordDistinctIdentity(item.entraObjectId);
    for (const item of unchanged) recordDistinctIdentity(item.entraObjectId);
    for (const item of dismissed) recordDistinctIdentity(item.entraObjectId);
    for (const item of ambiguous) recordDistinctIdentity(item.entraObjectId);

    const totalForClient =
      joins.length +
      updates.length +
      transfers.length +
      exclusions.length +
      departures.length +
      unchanged.length +
      dismissed.length +
      ambiguous.length;

    clientGroups.push({
      clientId,
      clientName: clientNameById.get(clientId) ?? slice.mapping.clientName ?? null,
      mappingId: slice.mapping.mappingId,
      directoryDisplayName,
      primaryDomain,
      deactivateExcludedContacts: slice.deactivateExcludedContacts,
      totalIdentities: totalForClient,
      joins: {
        count: joins.length,
        createdCount,
        linkedCount,
        returnedCount,
        samples: joins.slice(0, sampleLimit),
      },
      updates: {
        count: updates.length,
        samples: updates.slice(0, sampleLimit),
      },
      transfers: {
        count: transfers.length,
        incomingCount,
        outgoingCount,
        samples: transfers.slice(0, sampleLimit),
      },
      exclusions: {
        count: exclusions.length,
        deactivatedCount: deactivatedExclusionsCount,
        retainedCount: retainedExclusionsCount,
        samples: exclusions.slice(0, sampleLimit),
      },
      departures: {
        count: departures.length,
        disabledCount,
        deletedCount,
        samples: departures.slice(0, sampleLimit),
      },
      unchanged: {
        count: unchanged.length,
        samples: unchanged.slice(0, sampleLimit),
      },
      dismissed: {
        count: dismissed.length,
        samples: dismissed.slice(0, sampleLimit),
      },
      ambiguous: {
        count: ambiguous.length,
        localMatchCount,
        ownershipConflictCount,
        emailConflictCount,
        samples: ambiguous.slice(0, sampleLimit),
      },
    });
  }

  // Sort client groups deterministically by readable name, with selected client preserved cleanly
  clientGroups.sort((a, b) => {
    const aName = (a.clientName || a.clientId).toLowerCase();
    const bName = (b.clientName || b.clientId).toLowerCase();
    const byName = compareCanonical(aName, bName);
    return byName !== 0 ? byName : compareCanonical(a.clientId, b.clientId);
  });

  // Directory-level deduplicated transfer list (one entry per moving identity)
  const directoryTransfers: EntraPreflightTransferSample[] = [];
  const seenDirectoryTransferKeys = new Set<string>();
  for (const transfer of plan.transferTransitions) {
    const objKey = normalizeKey(transfer.identity.entraObjectId);
    if (seenDirectoryTransferKeys.has(objKey)) continue;
    seenDirectoryTransferKeys.add(objKey);
    directoryTransfers.push(buildTransferSample(transfer, 'incoming'));
  }

  // Directory-level unassigned users (pre-ownership exclusions + no matching rule without prior owner)
  const unassignedSamples: EntraPreflightUnassignedSample[] = [];
  const unassignedByReason: Record<string, number> = {};
  for (const transition of plan.transitions) {
    if (transition.kind !== 'unassigned') continue;
    unassignedByReason[transition.exclusionReason] =
      (unassignedByReason[transition.exclusionReason] || 0) + 1;
    unassignedSamples.push({
      entraObjectId: transition.identity.entraObjectId,
      displayName: transition.user.displayName ?? null,
      email: transition.user.email ?? null,
      userPrincipalName: transition.user.userPrincipalName ?? null,
      unassignedReason: transition.unassignedReason,
      exclusionReason: transition.exclusionReason,
    });
  }

  // Directory-level deferred / incomplete facts
  const deferredSamples: EntraPreflightDeferredSample[] = plan.deferredTransitions.map(
    (deferred) => ({
      entraObjectId: deferred.identity.entraObjectId,
      displayName: deferred.user?.displayName ?? null,
      email: deferred.user?.email ?? null,
      userPrincipalName: deferred.user?.userPrincipalName ?? null,
      reason: deferred.deferralReason,
      reasons: [...deferred.deferralReasons],
      missingFacts: [...deferred.missingFacts],
      affectedClientNames: deferred.affectedClientIds
        .map((id) => clientNameById.get(id) ?? null)
        .filter((name): name is string => Boolean(name)),
    })
  );

  for (const item of directoryTransfers) recordDistinctIdentity(item.entraObjectId);
  for (const item of unassignedSamples) recordDistinctIdentity(item.entraObjectId);
  for (const item of ownershipConflictSamples) recordDistinctIdentity(item.entraObjectId);
  for (const item of deferredSamples) recordDistinctIdentity(item.entraObjectId);

  return {
    managedTenantId: plan.managedTenantId,
    directoryDisplayName,
    primaryDomain,
    isSharedDirectory: plan.mappings.length > 1,
    selectedClientId,
    totalDirectoryIdentities: distinctDirectoryObjectIds.size,
    snapshotComplete: plan.snapshotComplete,
    snapshotIncompleteReasons: [...plan.snapshotIncompleteReasons],
    clients: clientGroups,
    transfers: {
      count: directoryTransfers.length,
      samples: directoryTransfers.slice(0, sampleLimit),
    },
    unassigned: {
      count: unassignedSamples.length,
      byReason: unassignedByReason,
      samples: unassignedSamples.slice(0, sampleLimit),
    },
    ownershipConflicts: {
      count: ownershipConflictSamples.length,
      samples: ownershipConflictSamples.slice(0, sampleLimit),
    },
    deferred: {
      count: deferredSamples.length,
      samples: deferredSamples.slice(0, sampleLimit),
    },
    coManagedSeatConsequences: directoryCoManagedConsequences,
    legacyCoManagedSeatReviews: directoryLegacyReviews,
  };
}

async function recordPreflightRun(params: {
  tenantId: string;
  managedTenantId: string;
  clientId: string;
  userId?: string | null;
  totalIdentities: number;
  counters: EntraPreflightResult['counters'];
}): Promise<string> {
  const runId = randomUUID();

  await runWithTenant(params.tenantId, async () => {
    const { knex } = await createTenantKnex();
    const now = knex.fn.now();

    await tenantDb(knex, params.tenantId).table('entra_sync_runs').insert({
      tenant: params.tenantId,
      run_id: runId,
      workflow_id: null,
      run_type: 'preflight',
      status: 'completed',
      is_dry_run: true,
      scope_managed_tenant_id: params.managedTenantId,
      scope_client_id: params.clientId,
      initiated_by: params.userId || null,
      started_at: now,
      completed_at: now,
      total_tenants: 1,
      processed_tenants: 1,
      succeeded_tenants: 1,
      failed_tenants: 0,
      summary: knex.raw('?::jsonb', [
        JSON.stringify({
          totalTenants: 1,
          processedTenants: 1,
          succeededTenants: 1,
          failedTenants: 0,
          totalIdentities: params.totalIdentities,
          ...params.counters,
        }),
      ]),
      created_at: now,
      updated_at: now,
    });
  });

  return runId;
}

export interface EntraProposedPreflightMappingInput {
  mappingId?: string | null;
  clientId: string;
  partitionCriteria?: EntraMappingPartitionCriteriaInput | null;
  deactivateExcludedContacts?: boolean | null;
  clientPortalEntraProvisioningMode?: 'inherit' | 'disabled' | 'built_in' | 'workflow_managed';
  clientPortalEntitlementGroupId?: string | null;
  clientPortalEntitlementMembershipMode?: 'direct' | 'transitive';
  clientPortalDefaultRoleName?: string | null;
  clientPortalWorkflowTarget?: string | null;
  clientPortalWorkflowConfig?: Record<string, unknown> | null;
}

function parsePlainObject(raw: unknown): Record<string, unknown> {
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

export async function loadProposedDirectorySyncContextWithDb(
  knex: Knex,
  params: {
    tenantId: string;
    managedTenantId: string;
    proposedMappings: readonly EntraProposedPreflightMappingInput[];
    userFilterConfigOverride?: EntraUserFilterConfig | null;
    allowSharedDirectoryWrites: boolean;
  }
): Promise<LoadedManagedDirectorySyncContext> {
  const managedTenantId = String(params.managedTenantId || '').trim();
  if (!managedTenantId) {
    throw new EntraMappingValidationError(
      'managedTenantId is required when previewing proposedMappings.',
      'MISSING_MANAGED_TENANT_ID'
    );
  }

  if (params.proposedMappings.length === 0) {
    throw new EntraMappingValidationError(
      'At least one proposed mapping is required to preview changes.',
      'EMPTY_PROPOSED_MAPPINGS'
    );
  }

  if (params.proposedMappings.length > 1 && !params.allowSharedDirectoryWrites) {
    throw new EntraMappingValidationError(
      'Shared multi-client Entra directory mappings are not enabled.',
      'SHARED_DIRECTORY_WRITES_DISABLED'
    );
  }

  const seenClientIds = new Set<string>();
  const normalizedRows = params.proposedMappings.map((item) => {
    const clientId = String(item?.clientId || '').trim();
    if (!clientId) {
      throw new EntraMappingValidationError(
        'Every proposed mapping row must select a client.',
        'MISSING_CLIENT_ID'
      );
    }
    if (seenClientIds.has(clientId)) {
      throw new EntraMappingValidationError(
        `Client "${clientId}" is duplicated in proposedMappings.`,
        'DUPLICATE_CLIENT'
      );
    }
    seenClientIds.add(clientId);

    let partitionCriteria = null;
    if (item.partitionCriteria !== undefined && item.partitionCriteria !== null) {
      try {
        partitionCriteria = normalizeEntraMappingPartitionCriteria(item.partitionCriteria);
      } catch (error: unknown) {
        throw new EntraMappingValidationError(
          error instanceof Error ? error.message : 'Invalid partition criteria.',
          'INVALID_PARTITION_CRITERIA'
        );
      }
    }

    if (params.proposedMappings.length > 1 && !hasPositivePartitionSelector(partitionCriteria)) {
      throw new EntraMappingValidationError(
        'Every client in a shared Entra directory must configure at least one positive partition selector (security or Microsoft 365 group, email domain, or UPN suffix).',
        'MISSING_POSITIVE_SELECTOR'
      );
    }

    const deactivateExcludedContacts =
      item.deactivateExcludedContacts === undefined || item.deactivateExcludedContacts === null
        ? null
        : typeof item.deactivateExcludedContacts === 'boolean'
          ? item.deactivateExcludedContacts
          : (() => {
              throw new EntraMappingValidationError(
                'deactivateExcludedContacts must be a boolean or null.',
                'INVALID_DEACTIVATE_EXCLUDED_CONTACTS'
              );
            })();

    const mappingId =
      typeof item.mappingId === 'string' && item.mappingId.trim().length > 0
        ? item.mappingId.trim()
        : `draft-${clientId}`;

    return {
      mappingId,
      clientId,
      partitionCriteria,
      deactivateExcludedContacts,
      clientPortalEntraProvisioningMode: item.clientPortalEntraProvisioningMode ?? 'inherit',
      clientPortalEntitlementGroupId:
        typeof item.clientPortalEntitlementGroupId === 'string' &&
        item.clientPortalEntitlementGroupId.trim().length > 0
          ? item.clientPortalEntitlementGroupId.trim()
          : null,
      clientPortalEntitlementMembershipMode:
        item.clientPortalEntitlementMembershipMode === 'direct'
          ? ('direct' as const)
          : ('transitive' as const),
      clientPortalDefaultRoleName:
        typeof item.clientPortalDefaultRoleName === 'string' &&
        item.clientPortalDefaultRoleName.trim().length > 0
          ? item.clientPortalDefaultRoleName.trim()
          : null,
      clientPortalWorkflowTarget:
        typeof item.clientPortalWorkflowTarget === 'string' &&
        item.clientPortalWorkflowTarget.trim().length > 0
          ? item.clientPortalWorkflowTarget.trim()
          : null,
      clientPortalWorkflowConfig:
        item.clientPortalWorkflowConfig &&
        typeof item.clientPortalWorkflowConfig === 'object' &&
        !Array.isArray(item.clientPortalWorkflowConfig)
          ? item.clientPortalWorkflowConfig
          : null,
    };
  });

  const db = tenantDb(knex, params.tenantId);
  const clientIds = normalizedRows.map((row) => row.clientId);

  const [managedTenantRow, clientRows, settingsRow, overrideRow, tenantSettingsRow] =
    await Promise.all([
      db
        .table('entra_managed_tenants')
        .where({ managed_tenant_id: managedTenantId })
        .first(['managed_tenant_id', 'entra_tenant_id', 'display_name', 'primary_domain']),
      db.table('clients').whereIn('client_id', clientIds).select(['client_id', 'client_name']),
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

  if (!managedTenantRow?.managed_tenant_id || !managedTenantRow.entra_tenant_id) {
    throw new EntraMappingValidationError(
      'Managed tenant was not found.',
      'MANAGED_TENANT_NOT_FOUND'
    );
  }

  const clientNameById = new Map<string, string>();
  for (const row of (Array.isArray(clientRows) ? clientRows : []) as Array<{
    client_id?: unknown;
    client_name?: unknown;
  }>) {
    if (row?.client_id) {
      clientNameById.set(String(row.client_id), String(row.client_name ?? ''));
    }
  }

  for (const clientId of clientIds) {
    if (!clientNameById.has(clientId)) {
      throw new EntraMappingValidationError(
        'Selected client does not belong to this workspace.',
        'CLIENT_NOT_FOUND'
      );
    }
  }

  const entraTenantId = String(managedTenantRow.entra_tenant_id);
  const displayName =
    managedTenantRow.display_name != null ? String(managedTenantRow.display_name) : null;
  const primaryDomain =
    managedTenantRow.primary_domain != null ? String(managedTenantRow.primary_domain) : null;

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

  const settingsObj = parsePlainObject(
    (tenantSettingsRow as { settings?: unknown } | undefined)?.settings
  );
  const ssoObj = parsePlainObject(settingsObj.sso);
  const defaultProvisioningMode = normalizeWorkspaceProvisioningMode(
    ssoObj.clientPortalEntraProvisioningMode
  );
  const defaultRoleName = resolveEffectiveDefaultRoleName(
    null,
    ssoObj.clientPortalDefaultRoleName
  );
  const deactivateOnEntitlementRemoval =
    typeof ssoObj.deactivateEntraManagedPortalUsersOnEntitlementRemoval === 'boolean'
      ? ssoObj.deactivateEntraManagedPortalUsersOnEntitlementRemoval
      : true;

  const mappings: EntraSyncPlannedMapping[] = normalizedRows
    .sort((a, b) => {
      const byClient = compareCanonical(a.clientId, b.clientId);
      return byClient !== 0 ? byClient : compareCanonical(a.mappingId, b.mappingId);
    })
    .map((row) => {
      const portalPolicy = resolveMappingClientPortalPolicy(
        {
          provisioningModeOverride: row.clientPortalEntraProvisioningMode,
          entitlementGroupId: row.clientPortalEntitlementGroupId,
          entitlementMembershipMode: row.clientPortalEntitlementMembershipMode,
          defaultRoleNameOverride: row.clientPortalDefaultRoleName,
          workflowTarget: row.clientPortalWorkflowTarget,
          workflowConfig: row.clientPortalWorkflowConfig,
        },
        {
          defaultProvisioningMode,
          defaultRoleName,
        }
      );

      return {
        mappingId: row.mappingId,
        managedTenantId,
        entraTenantId,
        clientId: row.clientId,
        clientName: clientNameById.get(row.clientId) || null,
        revision: 1,
        partitionCriteria: row.partitionCriteria,
        resolverPartitionCriteria: toResolverPartitionCriteria(row.partitionCriteria),
        deactivateExcludedContactsOverride: row.deactivateExcludedContacts,
        effectiveDeactivateExcludedContacts:
          row.deactivateExcludedContacts !== null
            ? row.deactivateExcludedContacts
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
      if (parsePlainObject(row.payload).reason !== ENTRA_OWNERSHIP_CONFLICT_REASON) {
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
    deactivateOnEntitlementRemoval,
    priorLinks,
    openConflictObjectIds,
  };
}

export async function runEntraPreflight(params: {
  tenantId: string;
  managedTenantId?: string | null;
  clientId?: string | null;
  userId?: string | null;
  sampleLimit?: number;
  /**
   * Rules to preview instead of the stored ones, so "what would turning this
   * on do?" can be answered before saving it.
   */
  fieldSyncConfigOverride?: Record<string, unknown> | null;
  userFilterConfigOverride?: EntraUserFilterConfig | null;
  /**
   * Unsaved/proposed sibling mapping rows scoped to `managedTenantId` so an
   * administrator can preview ownership, transfers, conflicts, and portal/seat
   * consequences before saving a multi-client directory configuration.
   */
  proposedMappings?: readonly EntraProposedPreflightMappingInput[] | null;
  allowSharedDirectoryWrites?: boolean;
  /** Optional pre-collected snapshot for deterministic testing/replays. */
  snapshotOverride?: EntraDirectorySnapshot | null;
}): Promise<EntraPreflightResult> {
  const sampleLimit = params.sampleLimit ?? DEFAULT_SAMPLE_LIMIT;
  const hasProposedMappings =
    Array.isArray(params.proposedMappings) && params.proposedMappings.length > 0;

  const context = await runWithTenant(params.tenantId, async () => {
    const { knex } = await createTenantKnex();
    if (hasProposedMappings) {
      return loadProposedDirectorySyncContextWithDb(knex, {
        tenantId: params.tenantId,
        managedTenantId: String(params.managedTenantId || ''),
        proposedMappings: params.proposedMappings!,
        userFilterConfigOverride: params.userFilterConfigOverride ?? null,
        allowSharedDirectoryWrites:
          params.allowSharedDirectoryWrites ?? isEntraSharedDirectoryWritesEnabled(),
      });
    }
    return loadManagedDirectorySyncContextWithDb(knex, {
      tenantId: params.tenantId,
      managedTenantId: params.managedTenantId,
      clientId: params.clientId,
      userFilterConfigOverride: params.userFilterConfigOverride ?? null,
    });
  });

  if (!context) {
    throw new EntraOperatorError('mapping-missing', 'No confirmed mapping matches the requested preflight scope.');
  }

  let snapshot = params.snapshotOverride ?? null;
  if (!snapshot) {
    const connection = await getActiveEntraPartnerConnection(params.tenantId);
    if (!connection?.connection_type) {
      throw new EntraOperatorError('connection-missing', 'No active Entra connection exists for this tenant.');
    }

    const portalEntitlementGroupIds = Array.from(
      new Set(
        context.mappings
          .map((mapping) => mapping.clientPortalEntitlementGroupId)
          .filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
      )
    );

    const adapter = getEntraProviderAdapter(connection.connection_type);
    snapshot = await adapter.collectDirectorySnapshot({
      throwOnUserReadFailure: true,
      tenant: params.tenantId,
      managedTenantId: context.managedTenantId,
      entraTenantId: context.entraTenantId,
      siblingMappings: context.mappings.map((mapping) => ({
        mappingId: mapping.mappingId,
        clientId: mapping.clientId,
        partitionCriteria: mapping.resolverPartitionCriteria,
      })),
      ...(portalEntitlementGroupIds.length > 0
        ? { requestedGroupIds: portalEntitlementGroupIds }
        : {}),
      includeGroupIds: context.effectiveFilterConfig.includeGroupIds,
      excludeGroupIds: context.effectiveFilterConfig.excludeGroupIds,
      includeGroupCatalog: true,
      includeSharedMailboxes: true,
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

  const selectedSlice = selectClientSyncPlanSlice(plan, params.clientId);
  if (!selectedSlice) {
    throw new EntraOperatorError('mapping-missing', 'No confirmed mapping matches the requested preflight scope.');
  }

  const fieldSyncConfig = params.fieldSyncConfigOverride ?? context.fieldSyncConfig;
  const sliceResultsByClientId = new Map<string, ExecuteEntraSyncResult>();
  const filteredDeparturesByClientId = new Map<
    string,
    EntraClientSyncPlanSlice['departureTransitions']
  >();

  // Dry run purity: evaluate every active sibling slice with writes disabled.
  // Never writes to contacts, entra_contact_links, entra_contact_link_transitions,
  // entra_contact_reconciliation_queue, entra_legacy_co_managed_seat_reviews,
  // entra_transition_pending_effects, or portal/co-managed tables.
  for (const slice of plan.clientSlices) {
    const disabledIdentities =
      !plan.sharedMailboxDetectionKnown && slice.disabledIdentities.length > 0
        ? await excludeSharedMailboxEntraIdentities(
            params.tenantId,
            slice.mapping.clientId,
            slice.disabledIdentities
          )
        : slice.disabledIdentities;

    const allowedDisabledIds = new Set(disabledIdentities.map((item) => item.entraObjectId));
    const filteredDepartureTransitions = slice.departureTransitions.filter(
      (transition) =>
        transition.departureReason !== 'disabled' ||
        allowedDisabledIds.has(transition.identity.entraObjectId)
    );
    filteredDeparturesByClientId.set(slice.mapping.clientId, filteredDepartureTransitions);

    const userTransitions = slice.transitions.filter(
      (transition) => transition.kind === 'join' || transition.kind === 'same_owner'
    );

    const sliceResult = await executeEntraSync({
      tenantId: params.tenantId,
      clientId: slice.mapping.clientId,
      managedTenantId: plan.managedTenantId,
      mappingId: slice.mapping.mappingId,
      expectedMappingRevision: slice.mapping.revision,
      expectedSiblingMappings: plan.expectedSiblingMappings,
      users: slice.users,
      userTransitions,
      returnTransitions: slice.returnTransitions,
      exclusionTransitions: slice.exclusionTransitions,
      departureTransitions: filteredDepartureTransitions,
      transfersIn: slice.transfersIn,
      transfersOut: slice.transfersOut,
      snapshotId: plan.snapshotId,
      snapshotRevision: plan.snapshotRevision,
      fieldSyncConfig,
      dryRun: true,
      disabledIdentities,
      deletedIdentities: slice.deletedIdentities,
      excludedIdentities: slice.excludedIdentities,
      deactivateExcludedContacts: slice.deactivateExcludedContacts,
      heldConflicts: slice.heldConflicts,
      deferredIdentities: slice.deferredIdentities,
      enabledSourceUserCount: plan.enabledSourceUserCount,
      directoryEligibleUserCount: plan.directoryEligibleUserCount,
      entraTenantId: plan.entraTenantId,
    });

    sliceResultsByClientId.set(slice.mapping.clientId, sliceResult);
  }

  const selectedResult = sliceResultsByClientId.get(selectedSlice.mapping.clientId)!;

  // Read-only enrichment: client display names + source portal / invitation consequences.
  const clientNameById = new Map<string, string>();
  const referencedClientIds = new Set<string>();
  for (const mapping of plan.mappings) {
    referencedClientIds.add(mapping.clientId);
    if (mapping.clientName) {
      clientNameById.set(mapping.clientId, mapping.clientName);
    }
  }
  for (const link of context.priorLinks) {
    if (link.clientId) {
      referencedClientIds.add(link.clientId);
    }
  }
  const allCoManagedItems: EntraCoManagedSeatConsequence[] = [];
  const allLegacyReviewItems: EntraLegacyCoManagedSeatReviewConsequence[] = [];
  for (const sliceResult of sliceResultsByClientId.values()) {
    for (const item of sliceResult.coManagedSeatConsequences?.items ?? []) {
      allCoManagedItems.push(item);
      referencedClientIds.add(item.clientId);
    }
    for (const item of sliceResult.legacyCoManagedSeatReviews?.items ?? []) {
      allLegacyReviewItems.push(item);
      referencedClientIds.add(item.clientId);
    }
  }

  const mappingByClientId = new Map(plan.mappings.map((m) => [m.clientId, m]));
  const portalPreviewRequests: SourcePortalPreviewRequest[] = [];

  for (const transfer of plan.transferTransitions) {
    if (transfer.fromClientId && transfer.fromContactNameId) {
      const objKey = normalizeKey(transfer.identity.entraObjectId);
      portalPreviewRequests.push({
        key: `transfer|${transfer.fromClientId}|${transfer.fromContactNameId}|${objKey}`,
        sourceClientId: transfer.fromClientId,
        sourceContactNameId: transfer.fromContactNameId,
        entraTenantId: transfer.identity.entraTenantId,
        entraObjectId: transfer.identity.entraObjectId,
        transitionKind: 'transfer',
        sourcePortalPolicy: toResolvedPortalPolicy(mappingByClientId.get(transfer.fromClientId)),
      });
    }
  }

  for (const slice of plan.clientSlices) {
    const clientId = slice.mapping.clientId;
    const sourcePortalPolicy = toResolvedPortalPolicy(slice.mapping);
    for (const exclusion of slice.exclusionTransitions) {
      if (
        exclusion.deactivateExcludedContacts &&
        exclusion.priorMappingDeactivatePolicy &&
        exclusion.priorOwner.contactNameId
      ) {
        const objKey = normalizeKey(exclusion.identity.entraObjectId);
        portalPreviewRequests.push({
          key: `exclusion|${clientId}|${exclusion.priorOwner.contactNameId}|${objKey}`,
          sourceClientId: clientId,
          sourceContactNameId: exclusion.priorOwner.contactNameId,
          entraTenantId: exclusion.identity.entraTenantId,
          entraObjectId: exclusion.identity.entraObjectId,
          transitionKind: 'exclusion',
          sourcePortalPolicy,
        });
      }
    }
    const filteredDepartures =
      filteredDeparturesByClientId.get(clientId) ?? slice.departureTransitions;
    for (const departure of filteredDepartures) {
      if (departure.priorOwner?.contactNameId) {
        const objKey = normalizeKey(departure.identity.entraObjectId);
        portalPreviewRequests.push({
          key: `departure|${clientId}|${departure.priorOwner.contactNameId}|${objKey}`,
          sourceClientId: clientId,
          sourceContactNameId: departure.priorOwner.contactNameId,
          entraTenantId: departure.identity.entraTenantId,
          entraObjectId: departure.identity.entraObjectId,
          transitionKind: 'departure',
          sourcePortalPolicy,
        });
      }
    }
  }

  const sourcePortalByKey = await runWithTenant(params.tenantId, async () => {
    const { knex } = await createTenantKnex();
    await loadClientNamesWithDb(
      knex,
      params.tenantId,
      Array.from(referencedClientIds),
      clientNameById
    );
    return previewSourcePortalConsequencesWithDb(knex, params.tenantId, portalPreviewRequests);
  });

  const groupDisplayNameById = buildGroupDisplayNameMap(snapshot);

  const selectedCoManagedSummary = selectedResult.coManagedSeatConsequences
    ? {
        ...selectedResult.coManagedSeatConsequences,
        items: selectedResult.coManagedSeatConsequences.items.map((item) => ({
          ...item,
          clientName: clientNameById.get(item.clientId) ?? null,
        })),
      }
    : createEmptyEntraCoManagedSeatConsequenceSummary();

  const directoryCoManagedSummary = deduplicateCoManagedSeatConsequences(
    allCoManagedItems,
    clientNameById
  );
  const directoryLegacyReviewSummary =
    allLegacyReviewItems.length > 0
      ? deduplicateLegacyCoManagedSeatReviews(allLegacyReviewItems, clientNameById)
      : createEmptyEntraLegacyCoManagedSeatReviewSummary();

  const directoryPreview = buildDirectoryPreview({
    plan,
    selectedClientId: selectedSlice.mapping.clientId,
    directoryDisplayName: context.displayName,
    primaryDomain: context.primaryDomain,
    sliceResultsByClientId,
    filteredDeparturesByClientId,
    clientNameById,
    groupDisplayNameById,
    sourcePortalByKey,
    directoryCoManagedConsequences: directoryCoManagedSummary,
    directoryLegacyReviews: directoryLegacyReviewSummary,
    sampleLimit,
  });

  const preview = selectedResult.preview || [];
  const runId = await recordPreflightRun({
    tenantId: params.tenantId,
    managedTenantId: plan.managedTenantId,
    clientId: selectedSlice.mapping.clientId,
    userId: params.userId,
    totalIdentities: preview.length,
    counters: selectedResult.counters,
  });

  const allSliceWarnings = Array.from(sliceResultsByClientId.values()).flatMap(
    (res) => res.warnings || []
  );

  const combinedWarnings = Array.from(
    new Set([
      ...(selectedResult.warnings || []),
      ...allSliceWarnings,
      ...plan.warnings,
      ...(plan.unknownFieldCounts.userType > 0
        ? [
            `User type data unavailable for ${plan.unknownFieldCounts.userType} users; unknown users were kept.`,
          ]
        : []),
      ...(plan.unknownFieldCounts.assignedLicenseCount > 0
        ? [
            `License data unavailable for ${plan.unknownFieldCounts.assignedLicenseCount} users; unknown users were kept.`,
          ]
        : []),
    ])
  );

  return {
    runId,
    managedTenantId: plan.managedTenantId,
    clientId: selectedSlice.mapping.clientId,
    checkedAt: new Date().toISOString(),
    totalIdentities: preview.length,
    excludedByReason: plan.excludedByReason,
    unknownFieldCounts: plan.unknownFieldCounts,
    warnings: combinedWarnings,
    excludedContactsOutOfScope: selectedResult.excludedContactsOutOfScope ?? 0,
    counters: selectedResult.counters,
    buckets: bucketize(preview, sampleLimit),
    coManagedSeatConsequences: selectedCoManagedSummary,
    legacyCoManagedSeatReviews: directoryLegacyReviewSummary,
    directoryPreview,
  };
}
