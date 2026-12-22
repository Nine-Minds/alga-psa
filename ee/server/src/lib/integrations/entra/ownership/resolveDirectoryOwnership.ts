import {
  filterEntraUsers,
  type EntraFilteredOutUser,
  type EntraUserFilterOptions,
} from '../sync/userFilterPipeline';
import type { EntraSyncUser } from '../sync/types';
import type {
  EntraSnapshotIncompleteReason,
  EntraSnapshotUserAttributeField,
} from '../snapshot/types';
import {
  compareCanonical,
  extractExactDomain,
  isPartitionCriteriaEmpty,
  normalizeEntraId,
  normalizeExactText,
  normalizePartitionCriteria,
} from './criteria';
import type {
  EntraDirectoryIdentityKey,
  EntraGroupMembershipFact,
  EntraGroupMembershipFacts,
  EntraIndeterminateGroupRef,
  EntraIndeterminateMapping,
  EntraMatchedPartitionCriteria,
  EntraOwnershipDecision,
  EntraOwnershipDeferralReason,
  EntraOwnershipDirectoryUser,
  EntraOwnershipMatch,
  EntraSiblingMappingRule,
  NormalizedEntraPartitionCriteria,
  ResolveDirectoryIdentityOwnershipInput,
  ResolveDirectoryOwnershipInput,
  ResolveDirectoryOwnershipResult,
  ResolveDirectorySnapshotOwnershipInput,
  ResolveDirectorySnapshotOwnershipResult,
} from './types';

type NormalizedGroupFact =
  | { readonly status: 'known'; readonly memberObjectIds: ReadonlySet<string> }
  | { readonly status: 'unknown'; readonly reason?: string };

interface PreparedMappingRule {
  readonly mappingId: string;
  readonly clientId: string;
  readonly criteria: NormalizedEntraPartitionCriteria;
  readonly isEmpty: boolean;
}

type MappingEvaluation =
  | { readonly kind: 'match'; readonly match: EntraOwnershipMatch }
  | { readonly kind: 'no_match' }
  | { readonly kind: 'unknown'; readonly indeterminate: EntraIndeterminateMapping };

type EligibilityGroupEvaluation =
  | { readonly kind: 'pass' }
  | { readonly kind: 'excluded'; readonly reason: 'excluded_group' | 'not_in_included_group' }
  | {
      readonly kind: 'deferred';
      readonly missingFacts: readonly string[];
    };

const EMPTY_MATCHED_CRITERIA: EntraMatchedPartitionCriteria = {
  legacyUnrestricted: false,
  groupIds: [],
  mailDomains: [],
  upnSuffixes: [],
  departments: [],
  companyNames: [],
};

function compareByClientThenMapping(
  a: { readonly clientId: string; readonly mappingId: string },
  b: { readonly clientId: string; readonly mappingId: string }
): number {
  const clientDiff = compareCanonical(a.clientId, b.clientId);
  return clientDiff !== 0 ? clientDiff : compareCanonical(a.mappingId, b.mappingId);
}

function buildIdentityKey(user: EntraOwnershipDirectoryUser): EntraDirectoryIdentityKey {
  return {
    entraTenantId: user.entraTenantId,
    entraObjectId: user.entraObjectId,
  };
}

function cloneUserForFilterPipeline(user: EntraOwnershipDirectoryUser): EntraSyncUser {
  return {
    ...user,
    businessPhones: [...user.businessPhones],
  };
}

function normalizeMemberObjectIds(
  memberObjectIds: ReadonlySet<string> | readonly string[]
): Set<string> {
  const normalized = new Set<string>();
  for (const id of memberObjectIds) {
    const key = normalizeEntraId(id);
    if (key !== null) {
      normalized.add(key);
    }
  }
  return normalized;
}

function normalizeIdSet(
  ids: readonly string[] | ReadonlySet<string> | null | undefined
): ReadonlySet<string> {
  const normalized = new Set<string>();
  if (!ids) {
    return normalized;
  }
  for (const id of ids) {
    const key = normalizeEntraId(id);
    if (key !== null) {
      normalized.add(key);
    }
  }
  return normalized;
}

function mergeUnknownReasons(
  first: string | undefined,
  second: string | undefined
): string | undefined {
  const a = typeof first === 'string' && first.trim().length > 0 ? first.trim() : undefined;
  const b = typeof second === 'string' && second.trim().length > 0 ? second.trim() : undefined;
  if (!a) return b;
  if (!b) return a;
  if (a === b) return a;
  return compareCanonical(a, b) <= 0 ? a : b;
}

function normalizeGroupMemberships(
  facts: EntraGroupMembershipFacts | undefined
): ReadonlyMap<string, NormalizedGroupFact> {
  const normalized = new Map<string, NormalizedGroupFact>();
  if (!facts) {
    return normalized;
  }

  const entries: Iterable<[string, EntraGroupMembershipFact]> =
    facts instanceof Map ? facts.entries() : Object.entries(facts);

  for (const [rawGroupId, fact] of entries) {
    const groupId = normalizeEntraId(rawGroupId);
    if (groupId === null) {
      continue;
    }

    const existing = normalized.get(groupId);
    if (fact.status === 'unknown') {
      const reason =
        existing?.status === 'unknown'
          ? mergeUnknownReasons(existing.reason, fact.reason)
          : mergeUnknownReasons(fact.reason, undefined);
      normalized.set(
        groupId,
        reason !== undefined ? { status: 'unknown', reason } : { status: 'unknown' }
      );
      continue;
    }

    if (existing?.status === 'unknown') {
      continue;
    }

    const memberIds = normalizeMemberObjectIds(fact.memberObjectIds);
    if (existing?.status === 'known') {
      for (const existingId of existing.memberObjectIds) {
        memberIds.add(existingId);
      }
    }
    normalized.set(groupId, { status: 'known', memberObjectIds: memberIds });
  }

  return normalized;
}

function prepareMappings(
  mappings: readonly EntraSiblingMappingRule[]
): readonly PreparedMappingRule[] {
  return mappings
    .map((mapping) => {
      const criteria = normalizePartitionCriteria(mapping.partitionCriteria);
      return {
        mappingId: mapping.mappingId,
        clientId: mapping.clientId,
        criteria,
        isEmpty: isPartitionCriteriaEmpty(criteria),
      };
    })
    .sort(compareByClientThenMapping);
}

function dedupeDeferralReasons(
  reasons: Iterable<EntraOwnershipDeferralReason>
): readonly EntraOwnershipDeferralReason[] {
  return [...new Set(reasons)].sort(compareCanonical);
}

function dedupeMissingFacts(facts: Iterable<string>): readonly string[] {
  return [...new Set(facts)].sort(compareCanonical);
}

function buildDeferredDecision(input: {
  readonly identity: EntraDirectoryIdentityKey;
  readonly reason: EntraOwnershipDeferralReason;
  readonly extraReasons?: readonly EntraOwnershipDeferralReason[];
  readonly matchedOwners?: readonly EntraOwnershipMatch[];
  readonly indeterminateMappings?: readonly EntraIndeterminateMapping[];
  readonly freshReadRequired: boolean;
  readonly missingFacts?: readonly string[];
}): EntraOwnershipDecision {
  const reasons = dedupeDeferralReasons([input.reason, ...(input.extraReasons ?? [])]);
  return {
    outcome: 'deferred',
    identity: input.identity,
    reason: input.reason,
    reasons,
    matchedOwners: input.matchedOwners ?? [],
    indeterminateMappings: input.indeterminateMappings ?? [],
    freshReadRequired: input.freshReadRequired,
    missingFacts: dedupeMissingFacts(input.missingFacts ?? []),
  };
}

function mapSnapshotReasonsToDeferralReasons(
  snapshotReasons: readonly EntraSnapshotIncompleteReason[]
): readonly EntraOwnershipDeferralReason[] {
  const mapped: EntraOwnershipDeferralReason[] = [];
  for (const reason of snapshotReasons) {
    if (
      reason === 'incomplete_delta' ||
      reason === 'missing_prior_facts' ||
      reason === 'delta_not_supported'
    ) {
      mapped.push('incomplete_delta');
    } else if (
      reason === 'missing_page' ||
      reason === 'page_fetch_failed' ||
      reason === 'truncated' ||
      reason === 'next_link_loop' ||
      reason === 'unexpected_next_link'
    ) {
      mapped.push('incomplete_directory_read');
    } else if (
      reason === 'user_groups_read_failed' ||
      reason === 'group_read_failed' ||
      reason === 'group_not_found'
    ) {
      mapped.push('unknown_group_membership');
    } else {
      mapped.push('incomplete_user_facts');
    }
  }
  return dedupeDeferralReasons(mapped);
}

function getUnavailableFieldsSet(
  user: EntraOwnershipDirectoryUser
): ReadonlySet<EntraSnapshotUserAttributeField> {
  if (user.completeness?.status !== 'incomplete') {
    return new Set();
  }
  return new Set(user.completeness.unavailableFields ?? []);
}

function evaluateIncompleteUserPrecheck(
  user: EntraOwnershipDirectoryUser
): EntraOwnershipDecision | null {
  if (user.completeness?.status !== 'incomplete') {
    return null;
  }

  const identity = buildIdentityKey(user);
  const { reasons: snapshotReasons, freshReadRequired, unavailableFields } = user.completeness;
  const fieldList = unavailableFields ?? [];

  // When freshReadRequired is set OR no scoped attribute subset was declared,
  // defer immediately before any exclusion or confirmed-disabled check.
  if (freshReadRequired || fieldList.length === 0) {
    const mappedReasons = mapSnapshotReasonsToDeferralReasons(snapshotReasons);
    const primaryReason: EntraOwnershipDeferralReason = mappedReasons.includes('incomplete_delta')
      ? 'incomplete_delta'
      : mappedReasons.includes('unknown_group_membership')
        ? 'unknown_group_membership'
        : freshReadRequired
          ? 'fresh_read_required'
          : 'incomplete_user_facts';

    const missingFacts: string[] = [
      ...snapshotReasons.map((r) => `user:${r}`),
      ...fieldList.map((field) => `attribute:${field}`),
    ];
    if (freshReadRequired) {
      missingFacts.push('fresh_read_required');
    }

    return buildDeferredDecision({
      identity,
      reason: primaryReason,
      extraReasons: [
        ...mappedReasons,
        'incomplete_user_facts',
        ...(freshReadRequired ? (['fresh_read_required'] as const) : []),
        ...(fieldList.length > 0 ? (['unavailable_attribute'] as const) : []),
      ],
      freshReadRequired: true,
      missingFacts,
    });
  }

  // Scoped unavailable fields (freshReadRequired === false):
  // If accountEnabled itself is unavailable, we cannot decide enabled vs disabled.
  if (fieldList.includes('accountEnabled')) {
    return buildDeferredDecision({
      identity,
      reason: 'unavailable_attribute',
      extraReasons: ['incomplete_user_facts', 'fresh_read_required'],
      freshReadRequired: true,
      missingFacts: ['attribute:accountEnabled'],
    });
  }

  return null;
}

function evaluateEligibilityGroupsForUser(
  user: EntraOwnershipDirectoryUser,
  normalizedObjectId: string | null,
  filterOptions: EntraUserFilterOptions,
  groupMemberships: ReadonlyMap<string, NormalizedGroupFact>
): EligibilityGroupEvaluation {
  const excludeGroupIds = filterOptions.excludeGroupIds ?? [];
  const includeGroupIds = filterOptions.includeGroupIds ?? [];
  const hasLegacyExcludeSet = filterOptions.excludeMemberIds !== undefined;
  const hasLegacyIncludeSet = filterOptions.includeMemberIds !== undefined;
  const normalizedLegacyExcludeIds = hasLegacyExcludeSet
    ? normalizeIdSet(filterOptions.excludeMemberIds)
    : null;
  const normalizedLegacyIncludeIds = hasLegacyIncludeSet
    ? normalizeIdSet(filterOptions.includeMemberIds)
    : null;

  // 1. Evaluate excludeGroupIds (Kleene OR: confirmed membership excludes even if another group is unknown)
  if (
    normalizedObjectId !== null &&
    normalizedLegacyExcludeIds?.has(normalizedObjectId)
  ) {
    return { kind: 'excluded', reason: 'excluded_group' };
  }

  if (excludeGroupIds.length > 0) {
    const unknownExcludeFacts: string[] = [];
    for (const rawGroupId of excludeGroupIds) {
      const groupId = normalizeEntraId(rawGroupId);
      if (!groupId) continue;

      const fact = groupMemberships.get(groupId);
      if (fact?.status === 'known') {
        if (normalizedObjectId !== null && fact.memberObjectIds.has(normalizedObjectId)) {
          return { kind: 'excluded', reason: 'excluded_group' };
        }
        continue;
      }

      if (fact?.status === 'unknown') {
        unknownExcludeFacts.push(`eligibility_exclude_group:${groupId}`);
        continue;
      }

      // Group fact absent from groupMemberships:
      // If caller did NOT supply legacy excludeMemberIds, we cannot prove non-membership.
      if (!hasLegacyExcludeSet) {
        unknownExcludeFacts.push(`eligibility_exclude_group:${groupId}`);
      }
    }

    if (unknownExcludeFacts.length > 0) {
      return {
        kind: 'deferred',
        missingFacts: unknownExcludeFacts,
      };
    }
  }

  // 2. Evaluate includeGroupIds (Kleene OR: confirmed membership passes even if another group is unknown)
  if (includeGroupIds.length > 0) {
    if (
      normalizedObjectId !== null &&
      normalizedLegacyIncludeIds?.has(normalizedObjectId)
    ) {
      return { kind: 'pass' };
    }

    const unknownIncludeFacts: string[] = [];
    for (const rawGroupId of includeGroupIds) {
      const groupId = normalizeEntraId(rawGroupId);
      if (!groupId) continue;

      const fact = groupMemberships.get(groupId);
      if (fact?.status === 'known') {
        if (normalizedObjectId !== null && fact.memberObjectIds.has(normalizedObjectId)) {
          return { kind: 'pass' };
        }
        continue;
      }

      if (fact?.status === 'unknown') {
        unknownIncludeFacts.push(`eligibility_include_group:${groupId}`);
        continue;
      }

      if (!hasLegacyIncludeSet) {
        unknownIncludeFacts.push(`eligibility_include_group:${groupId}`);
      }
    }

    if (unknownIncludeFacts.length > 0) {
      return {
        kind: 'deferred',
        missingFacts: unknownIncludeFacts,
      };
    }

    return { kind: 'excluded', reason: 'not_in_included_group' };
  }

  return { kind: 'pass' };
}

function evaluateMappingForUser(
  user: EntraOwnershipDirectoryUser,
  normalizedObjectId: string | null,
  unavailableFields: ReadonlySet<EntraSnapshotUserAttributeField>,
  mapping: PreparedMappingRule,
  siblingCount: number,
  groupMemberships: ReadonlyMap<string, NormalizedGroupFact>
): MappingEvaluation {
  if (mapping.isEmpty) {
    if (siblingCount === 1) {
      return {
        kind: 'match',
        match: {
          mappingId: mapping.mappingId,
          clientId: mapping.clientId,
          matchedCriteria: {
            ...EMPTY_MATCHED_CRITERIA,
            legacyUnrestricted: true,
          },
        },
      };
    }
    // Multi-row safety: an empty criteria row among 2+ siblings never acts as a catch-all.
    return { kind: 'no_match' };
  }

  const { criteria } = mapping;
  const unavailableAttributes: EntraSnapshotUserAttributeField[] = [];

  // Evaluate deterministic attribute fields first so a confirmed non-match short-circuits
  // cleanly even if another attribute or group read is unknown (false AND unknown === false).
  let matchedMailDomains: readonly string[] = [];
  if (criteria.mailDomains.length > 0) {
    if (unavailableFields.has('email')) {
      unavailableAttributes.push('email');
    } else {
      const emailDomain = extractExactDomain(user.email);
      if (emailDomain === null || !criteria.mailDomains.includes(emailDomain)) {
        return { kind: 'no_match' };
      }
      matchedMailDomains = [emailDomain];
    }
  }

  let matchedUpnSuffixes: readonly string[] = [];
  if (criteria.upnSuffixes.length > 0) {
    if (unavailableFields.has('userPrincipalName')) {
      unavailableAttributes.push('userPrincipalName');
    } else {
      const upnSuffix = extractExactDomain(user.userPrincipalName);
      if (upnSuffix === null || !criteria.upnSuffixes.includes(upnSuffix)) {
        return { kind: 'no_match' };
      }
      matchedUpnSuffixes = [upnSuffix];
    }
  }

  let matchedDepartments: readonly string[] = [];
  if (criteria.departments.length > 0) {
    if (unavailableFields.has('department')) {
      unavailableAttributes.push('department');
    } else {
      const department = normalizeExactText(user.department);
      if (department === null || !criteria.departments.includes(department)) {
        return { kind: 'no_match' };
      }
      matchedDepartments = [department];
    }
  }

  let matchedCompanyNames: readonly string[] = [];
  if (criteria.companyNames.length > 0) {
    if (unavailableFields.has('companyName')) {
      unavailableAttributes.push('companyName');
    } else {
      const companyName = normalizeExactText(user.companyName);
      if (companyName === null || !criteria.companyNames.includes(companyName)) {
        return { kind: 'no_match' };
      }
      matchedCompanyNames = [companyName];
    }
  }

  let matchedGroupIds: readonly string[] = [];
  let unknownGroups: EntraIndeterminateGroupRef[] = [];
  if (criteria.groupIds.length > 0) {
    const matchedGroups: string[] = [];

    for (const groupId of criteria.groupIds) {
      const fact = groupMemberships.get(groupId);
      if (!fact) {
        unknownGroups.push({ groupId, reason: 'missing_group_membership' });
        continue;
      }
      if (fact.status === 'unknown') {
        unknownGroups.push(
          fact.reason !== undefined ? { groupId, reason: fact.reason } : { groupId }
        );
        continue;
      }
      if (normalizedObjectId !== null && fact.memberObjectIds.has(normalizedObjectId)) {
        matchedGroups.push(groupId);
      }
    }

    // Within groupIds, alternatives are ORed: a confirmed membership satisfies the field
    // even if another alternative group in the same list is unknown (true OR unknown === true).
    if (matchedGroups.length > 0) {
      matchedGroupIds = matchedGroups;
      unknownGroups = [];
    } else if (unknownGroups.length === 0) {
      // Confirmed non-member of all alternative groups short-circuits false even if an attribute was unknown.
      return { kind: 'no_match' };
    }
  }

  if (unknownGroups.length > 0 || unavailableAttributes.length > 0) {
    return {
      kind: 'unknown',
      indeterminate: {
        mappingId: mapping.mappingId,
        clientId: mapping.clientId,
        unknownGroups,
        ...(unavailableAttributes.length > 0
          ? { unavailableAttributes: [...unavailableAttributes].sort(compareCanonical) }
          : {}),
      },
    };
  }

  return {
    kind: 'match',
    match: {
      mappingId: mapping.mappingId,
      clientId: mapping.clientId,
      matchedCriteria: {
        legacyUnrestricted: false,
        groupIds: matchedGroupIds,
        mailDomains: matchedMailDomains,
        upnSuffixes: matchedUpnSuffixes,
        departments: matchedDepartments,
        companyNames: matchedCompanyNames,
      },
    },
  };
}

function resolveEligibleUserPartition(
  user: EntraOwnershipDirectoryUser,
  unavailableFields: ReadonlySet<EntraSnapshotUserAttributeField>,
  preparedMappings: readonly PreparedMappingRule[],
  groupMemberships: ReadonlyMap<string, NormalizedGroupFact>
): EntraOwnershipDecision {
  const identity = buildIdentityKey(user);
  const normalizedObjectId = normalizeEntraId(user.entraObjectId);
  const matchedOwners: EntraOwnershipMatch[] = [];
  const indeterminateMappings: EntraIndeterminateMapping[] = [];

  for (const mapping of preparedMappings) {
    const evaluation = evaluateMappingForUser(
      user,
      normalizedObjectId,
      unavailableFields,
      mapping,
      preparedMappings.length,
      groupMemberships
    );

    if (evaluation.kind === 'match') {
      matchedOwners.push(evaluation.match);
    } else if (evaluation.kind === 'unknown') {
      indeterminateMappings.push(evaluation.indeterminate);
    }
  }

  if (indeterminateMappings.length > 0) {
    const deferralReasons: EntraOwnershipDeferralReason[] = [];
    const missingFacts: string[] = [];

    for (const indeterminate of indeterminateMappings) {
      for (const group of indeterminate.unknownGroups) {
        deferralReasons.push('unknown_group_membership');
        missingFacts.push(`group:${group.groupId}`);
      }
      for (const attr of indeterminate.unavailableAttributes ?? []) {
        deferralReasons.push('unavailable_attribute');
        missingFacts.push(`attribute:${attr}`);
      }
    }

    const primaryReason: EntraOwnershipDeferralReason = deferralReasons.includes(
      'unknown_group_membership'
    )
      ? 'unknown_group_membership'
      : 'unavailable_attribute';

    return buildDeferredDecision({
      identity,
      reason: primaryReason,
      extraReasons: deferralReasons,
      matchedOwners,
      indeterminateMappings,
      freshReadRequired: true,
      missingFacts,
    });
  }

  if (matchedOwners.length === 0) {
    return {
      outcome: 'unassigned',
      identity,
      reason: 'no_matching_rule',
    };
  }

  if (matchedOwners.length === 1) {
    return {
      outcome: 'owned',
      identity,
      owner: matchedOwners[0],
    };
  }

  return {
    outcome: 'conflict',
    identity,
    competingOwners: matchedOwners,
  };
}

function decisionFromExcludedUser(
  user: EntraOwnershipDirectoryUser,
  reason: EntraFilteredOutUser['reason'],
  unavailableFields: ReadonlySet<EntraSnapshotUserAttributeField>
): EntraOwnershipDecision {
  const identity = buildIdentityKey(user);
  if (reason === 'account_disabled') {
    return {
      outcome: 'departed',
      identity,
      reason: 'disabled',
    };
  }

  if (
    reason === 'missing_identity' &&
    (unavailableFields.has('email') || unavailableFields.has('userPrincipalName'))
  ) {
    const missingFacts: string[] = [];
    if (unavailableFields.has('email')) missingFacts.push('attribute:email');
    if (unavailableFields.has('userPrincipalName')) {
      missingFacts.push('attribute:userPrincipalName');
    }
    return buildDeferredDecision({
      identity,
      reason: 'unavailable_attribute',
      extraReasons: ['incomplete_user_facts', 'fresh_read_required'],
      freshReadRequired: true,
      missingFacts,
    });
  }

  if (reason === 'guest_user' && unavailableFields.has('userType')) {
    return buildDeferredDecision({
      identity,
      reason: 'unavailable_attribute',
      extraReasons: ['incomplete_user_facts', 'fresh_read_required'],
      freshReadRequired: true,
      missingFacts: ['attribute:userType'],
    });
  }

  if (reason === 'unlicensed' && unavailableFields.has('assignedLicenses')) {
    return buildDeferredDecision({
      identity,
      reason: 'unavailable_attribute',
      extraReasons: ['incomplete_user_facts', 'fresh_read_required'],
      freshReadRequired: true,
      missingFacts: ['attribute:assignedLicenses'],
    });
  }

  return {
    outcome: 'unassigned',
    identity,
    reason: 'excluded',
    exclusionReason: reason,
  };
}

function buildDeterministicFilterOptions(
  filterOptions: EntraUserFilterOptions | undefined
): EntraUserFilterOptions {
  if (!filterOptions) {
    return {};
  }
  // Delegate non-group eligibility checks to `filterEntraUsers` while evaluating
  // directory-level includeGroupIds / excludeGroupIds with Kleene completeness logic.
  return {
    customExclusionPatterns: filterOptions.customExclusionPatterns,
    memberUsersOnly: filterOptions.memberUsersOnly,
    licensedUsersOnly: filterOptions.licensedUsersOnly,
    deactivateExcludedContacts: filterOptions.deactivateExcludedContacts,
    importSharedMailboxes: filterOptions.importSharedMailboxes,
    mailboxDetectionWarning: filterOptions.mailboxDetectionWarning,
    sharedMailboxIds: filterOptions.sharedMailboxIds,
    groupMembershipResolver: filterOptions.groupMembershipResolver,
  };
}

/**
 * Pure, deterministic, zero-I/O Entra directory ownership resolver.
 *
 * Evaluates a batch of directory identities against inherited eligibility/filter
 * options (delegated to `filterEntraUsers` plus completeness-aware group checks)
 * and all active sibling mapping rules. Never mutates caller-provided inputs and
 * produces identical decisions regardless of sibling rule order or selector value order.
 */
export function resolveDirectoryOwnership(
  input: ResolveDirectoryOwnershipInput
): ResolveDirectoryOwnershipResult {
  const preparedMappings = prepareMappings(input.mappings);
  const groupMemberships = normalizeGroupMemberships(input.groupMemberships);
  const filterOptions = input.filterOptions ?? {};
  const deterministicFilterOptions = buildDeterministicFilterOptions(filterOptions);

  const decisions: Array<EntraOwnershipDecision | undefined> = new Array(input.users.length);
  const activeUsers: EntraSyncUser[] = [];
  const cloneToOriginalIndex = new Map<EntraSyncUser, number>();
  const presentObjectIds = new Set<string>();
  const freshReadForcedIds = normalizeIdSet(input.directoryReadContext?.freshReadIdentityIds);

  for (let index = 0; index < input.users.length; index += 1) {
    const user = input.users[index];
    const normalizedObjId = normalizeEntraId(user.entraObjectId);
    if (normalizedObjId) {
      presentObjectIds.add(normalizedObjId);
    }

    if (user.directoryStatus === 'deleted') {
      decisions[index] = {
        outcome: 'departed',
        identity: buildIdentityKey(user),
        reason: 'deleted',
      };
      continue;
    }

    const precheckDeferred = evaluateIncompleteUserPrecheck(user);
    if (precheckDeferred) {
      decisions[index] = precheckDeferred;
      continue;
    }

    if (normalizedObjId !== null && freshReadForcedIds.has(normalizedObjId)) {
      const readCtx = input.directoryReadContext;
      const primaryReason: EntraOwnershipDeferralReason =
        readCtx?.readMode === 'delta' ? 'incomplete_delta' : 'fresh_read_required';
      decisions[index] = buildDeferredDecision({
        identity: buildIdentityKey(user),
        reason: primaryReason,
        extraReasons: ['fresh_read_required'],
        freshReadRequired: true,
        missingFacts: ['fresh_read_required'],
      });
      continue;
    }

    const cloned = cloneUserForFilterPipeline(user);
    activeUsers.push(cloned);
    cloneToOriginalIndex.set(cloned, index);
  }

  const filterResult = filterEntraUsers(activeUsers, deterministicFilterOptions);
  const unknownFieldCounts = { userType: 0, assignedLicenseCount: 0 };

  for (const excluded of filterResult.excluded) {
    const index = cloneToOriginalIndex.get(excluded.user);
    if (index === undefined) {
      continue;
    }
    const originalUser = input.users[index];
    const unavailableFields = getUnavailableFieldsSet(originalUser);
    decisions[index] = decisionFromExcludedUser(originalUser, excluded.reason, unavailableFields);
  }

  for (const included of filterResult.included) {
    const index = cloneToOriginalIndex.get(included);
    if (index === undefined) {
      continue;
    }
    const originalUser = input.users[index];
    const normalizedObjId = normalizeEntraId(originalUser.entraObjectId);
    const unavailableFields = getUnavailableFieldsSet(originalUser);

    // When a user's completeness explicitly marks userType or assignedLicenses unavailable
    // and the corresponding eligibility filter is enabled (and the user is not a protected
    // shared mailbox), defer rather than letting filterEntraUsers fail open into ownership.
    if (included.mailboxKind !== 'shared') {
      const missingEligibilityAttrs: string[] = [];
      if (filterOptions.memberUsersOnly && unavailableFields.has('userType')) {
        missingEligibilityAttrs.push('attribute:userType');
      }
      if (filterOptions.licensedUsersOnly && unavailableFields.has('assignedLicenses')) {
        missingEligibilityAttrs.push('attribute:assignedLicenses');
      }
      if (missingEligibilityAttrs.length > 0) {
        decisions[index] = buildDeferredDecision({
          identity: buildIdentityKey(originalUser),
          reason: 'unavailable_attribute',
          extraReasons: ['incomplete_user_facts', 'fresh_read_required'],
          freshReadRequired: true,
          missingFacts: missingEligibilityAttrs,
        });
        continue;
      }
    }

    const groupEligibility = evaluateEligibilityGroupsForUser(
      originalUser,
      normalizedObjId,
      filterOptions,
      groupMemberships
    );

    if (groupEligibility.kind === 'excluded') {
      decisions[index] = {
        outcome: 'unassigned',
        identity: buildIdentityKey(originalUser),
        reason: 'excluded',
        exclusionReason: groupEligibility.reason,
      };
      continue;
    }

    if (groupEligibility.kind === 'deferred') {
      decisions[index] = buildDeferredDecision({
        identity: buildIdentityKey(originalUser),
        reason: 'unknown_eligibility_group',
        extraReasons: ['fresh_read_required'],
        freshReadRequired: true,
        missingFacts: groupEligibility.missingFacts,
      });
      continue;
    }

    // Propagate filterEntraUsers unknownFieldCounts only for identities that pass all eligibility checks.
    if (filterOptions.memberUsersOnly && included.userType == null) {
      unknownFieldCounts.userType += 1;
    }
    if (filterOptions.licensedUsersOnly && included.assignedLicenseCount == null) {
      unknownFieldCounts.assignedLicenseCount += 1;
    }

    decisions[index] = resolveEligibleUserPartition(
      originalUser,
      unavailableFields,
      preparedMappings,
      groupMemberships
    );
  }

  const finalDecisions = decisions as EntraOwnershipDecision[];

  // Defer previously known / prior-linked identities absent from an incomplete read or delta
  // so no partial page or incomplete delta can ever produce an inferred departure.
  const readCtx = input.directoryReadContext;
  if (readCtx) {
    const emittedAbsentIds = new Set<string>();
    const shouldDeferAbsentKnown = !readCtx.usersComplete || readCtx.readMode === 'delta';

    if (shouldDeferAbsentKnown && input.knownIdentityIds) {
      const absentEntries = new Map<string, string>();
      for (const rawId of input.knownIdentityIds) {
        const trimmed = typeof rawId === 'string' ? rawId.trim() : '';
        const key = normalizeEntraId(trimmed);
        if (key && !presentObjectIds.has(key) && !absentEntries.has(key)) {
          absentEntries.set(key, trimmed);
        }
      }

      const sortedKeys = [...absentEntries.keys()].sort(compareCanonical);
      const primaryReason: EntraOwnershipDeferralReason =
        readCtx.readMode === 'delta' ? 'incomplete_delta' : 'incomplete_directory_read';
      const extraReasons = mapSnapshotReasonsToDeferralReasons(
        readCtx.incompleteReasons ?? []
      );
      const baseMissingFacts = [
        'user_absent_from_incomplete_read',
        ...(readCtx.incompleteReasons ?? []).map((r) => `users:${r}`),
      ];

      for (const key of sortedKeys) {
        const entraObjectId = absentEntries.get(key)!;
        emittedAbsentIds.add(key);
        finalDecisions.push(
          buildDeferredDecision({
            identity: {
              entraTenantId: readCtx.entraTenantId,
              entraObjectId,
            },
            reason: primaryReason,
            extraReasons: [...extraReasons, 'fresh_read_required'],
            freshReadRequired: true,
            missingFacts: baseMissingFacts,
          })
        );
      }
    }

    if (readCtx.freshReadIdentityIds && readCtx.freshReadIdentityIds.length > 0) {
      const missingFreshReadEntries = new Map<string, string>();
      for (const rawId of readCtx.freshReadIdentityIds) {
        const trimmed = typeof rawId === 'string' ? rawId.trim() : '';
        const key = normalizeEntraId(trimmed);
        if (
          key &&
          !presentObjectIds.has(key) &&
          !emittedAbsentIds.has(key) &&
          !missingFreshReadEntries.has(key)
        ) {
          missingFreshReadEntries.set(key, trimmed);
        }
      }

      for (const key of [...missingFreshReadEntries.keys()].sort(compareCanonical)) {
        const entraObjectId = missingFreshReadEntries.get(key)!;
        finalDecisions.push(
          buildDeferredDecision({
            identity: {
              entraTenantId: readCtx.entraTenantId,
              entraObjectId,
            },
            reason:
              readCtx.readMode === 'delta' ? 'incomplete_delta' : 'fresh_read_required',
            extraReasons: ['fresh_read_required'],
            freshReadRequired: true,
            missingFacts: ['fresh_read_required'],
          })
        );
      }
    }
  }

  return {
    decisions: finalDecisions,
    unknownFieldCounts,
    warnings: [...filterResult.warnings],
  };
}

/**
 * Pure, zero-I/O snapshot-aware directory ownership resolver.
 *
 * Consumes a coherent `EntraDirectorySnapshot`, merges confirmed shared-mailbox IDs
 * without mutating inputs, enforces completeness-aware deferral for incomplete user
 * reads, deltas, group reads, and absent known identities, and returns snapshot
 * provenance alongside all identity decisions.
 */
export function resolveDirectorySnapshotOwnership(
  input: ResolveDirectorySnapshotOwnershipInput
): ResolveDirectorySnapshotOwnershipResult {
  const { snapshot, mappings, knownIdentityIds } = input;
  const baseFilterOptions = input.filterOptions ?? {};

  // Merge confirmed shared-mailbox IDs from the snapshot without mutating caller inputs.
  let effectiveFilterOptions: EntraUserFilterOptions = baseFilterOptions;
  if (snapshot.sharedMailboxes.status === 'known') {
    const mergedSharedIds = new Set<string>();
    if (baseFilterOptions.sharedMailboxIds) {
      for (const id of baseFilterOptions.sharedMailboxIds) {
        mergedSharedIds.add(id);
      }
    }
    for (const id of snapshot.sharedMailboxes.mailboxObjectIds) {
      mergedSharedIds.add(id);
    }
    effectiveFilterOptions = {
      ...baseFilterOptions,
      sharedMailboxIds: mergedSharedIds,
    };
  }

  const presentIds = new Set<string>();
  for (const user of snapshot.users.items) {
    const key = normalizeEntraId(user.entraObjectId);
    if (key) {
      presentIds.add(key);
    }
  }

  const absentEntries = new Map<string, string>();
  if (knownIdentityIds) {
    for (const rawId of knownIdentityIds) {
      const trimmed = typeof rawId === 'string' ? rawId.trim() : '';
      const key = normalizeEntraId(trimmed);
      if (key && !presentIds.has(key) && !absentEntries.has(key)) {
        absentEntries.set(key, trimmed);
      }
    }
  }
  const absentKnownIdentityIds = [...absentEntries.keys()]
    .sort(compareCanonical)
    .map((key) => absentEntries.get(key)!);

  const result = resolveDirectoryOwnership({
    users: snapshot.users.items,
    mappings,
    groupMemberships: snapshot.groupMemberships,
    filterOptions: effectiveFilterOptions,
    knownIdentityIds,
    directoryReadContext: {
      entraTenantId: snapshot.entraTenantId,
      readMode: snapshot.readMode,
      usersComplete: snapshot.users.status === 'complete',
      incompleteReasons: snapshot.users.reasons,
      freshReadIdentityIds: snapshot.freshReadIdentityIds,
    },
  });

  return {
    ...result,
    snapshotId: snapshot.snapshotId,
    snapshotRevision: snapshot.revision,
    snapshotComplete: snapshot.complete,
    snapshotIncompleteReasons: [...snapshot.incompleteReasons],
    absentKnownIdentityIds,
  };
}

/**
 * Evaluates a single directory identity against inherited eligibility/filter options
 * and all active sibling mapping rules.
 */
export function resolveDirectoryIdentityOwnership(
  input: ResolveDirectoryIdentityOwnershipInput
): EntraOwnershipDecision {
  return resolveDirectoryOwnership({
    users: [input.user],
    mappings: input.mappings,
    groupMemberships: input.groupMemberships,
    filterOptions: input.filterOptions,
  }).decisions[0];
}
