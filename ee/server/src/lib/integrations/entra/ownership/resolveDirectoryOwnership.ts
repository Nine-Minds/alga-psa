import { filterEntraUsers, type EntraFilteredOutUser } from '../sync/userFilterPipeline';
import type { EntraSyncUser } from '../sync/types';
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
  EntraOwnershipDirectoryUser,
  EntraOwnershipMatch,
  EntraSiblingMappingRule,
  NormalizedEntraPartitionCriteria,
  ResolveDirectoryIdentityOwnershipInput,
  ResolveDirectoryOwnershipInput,
  ResolveDirectoryOwnershipResult,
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
      normalized.set(groupId, reason !== undefined ? { status: 'unknown', reason } : { status: 'unknown' });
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

function prepareMappings(mappings: readonly EntraSiblingMappingRule[]): readonly PreparedMappingRule[] {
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

function evaluateMappingForUser(
  user: EntraOwnershipDirectoryUser,
  normalizedObjectId: string | null,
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

  // Evaluate deterministic attribute fields first so a confirmed non-match short-circuits
  // cleanly even if a group membership read is unknown (false AND unknown === false).
  let matchedMailDomains: readonly string[] = [];
  if (criteria.mailDomains.length > 0) {
    const emailDomain = extractExactDomain(user.email);
    if (emailDomain === null || !criteria.mailDomains.includes(emailDomain)) {
      return { kind: 'no_match' };
    }
    matchedMailDomains = [emailDomain];
  }

  let matchedUpnSuffixes: readonly string[] = [];
  if (criteria.upnSuffixes.length > 0) {
    const upnSuffix = extractExactDomain(user.userPrincipalName);
    if (upnSuffix === null || !criteria.upnSuffixes.includes(upnSuffix)) {
      return { kind: 'no_match' };
    }
    matchedUpnSuffixes = [upnSuffix];
  }

  let matchedDepartments: readonly string[] = [];
  if (criteria.departments.length > 0) {
    const department = normalizeExactText(user.department);
    if (department === null || !criteria.departments.includes(department)) {
      return { kind: 'no_match' };
    }
    matchedDepartments = [department];
  }

  let matchedCompanyNames: readonly string[] = [];
  if (criteria.companyNames.length > 0) {
    const companyName = normalizeExactText(user.companyName);
    if (companyName === null || !criteria.companyNames.includes(companyName)) {
      return { kind: 'no_match' };
    }
    matchedCompanyNames = [companyName];
  }

  let matchedGroupIds: readonly string[] = [];
  if (criteria.groupIds.length > 0) {
    const matchedGroups: string[] = [];
    const unknownGroups: EntraIndeterminateGroupRef[] = [];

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
    } else if (unknownGroups.length > 0) {
      return {
        kind: 'unknown',
        indeterminate: {
          mappingId: mapping.mappingId,
          clientId: mapping.clientId,
          unknownGroups,
        },
      };
    } else {
      return { kind: 'no_match' };
    }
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
    return {
      outcome: 'incomplete',
      identity,
      reason: 'unknown_group_membership',
      matchedOwners,
      indeterminateMappings,
    };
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
  reason: EntraFilteredOutUser['reason']
): EntraOwnershipDecision {
  const identity = buildIdentityKey(user);
  if (reason === 'account_disabled') {
    return {
      outcome: 'departed',
      identity,
      reason: 'disabled',
    };
  }

  return {
    outcome: 'unassigned',
    identity,
    reason: 'excluded',
    exclusionReason: reason,
  };
}

/**
 * Pure, deterministic, zero-I/O Entra directory ownership resolver.
 *
 * Evaluates a batch of directory identities against inherited eligibility/filter
 * options (delegated to `filterEntraUsers`) and all active sibling mapping rules.
 * Never mutates caller-provided inputs and produces identical decisions regardless
 * of sibling rule order or selector value order.
 */
export function resolveDirectoryOwnership(
  input: ResolveDirectoryOwnershipInput
): ResolveDirectoryOwnershipResult {
  const preparedMappings = prepareMappings(input.mappings);
  const groupMemberships = normalizeGroupMemberships(input.groupMemberships);

  const decisions: Array<EntraOwnershipDecision | undefined> = new Array(input.users.length);
  const activeUsers: EntraSyncUser[] = [];
  const cloneToOriginalIndex = new Map<EntraSyncUser, number>();

  for (let index = 0; index < input.users.length; index += 1) {
    const user = input.users[index];
    if (user.directoryStatus === 'deleted') {
      decisions[index] = {
        outcome: 'departed',
        identity: buildIdentityKey(user),
        reason: 'deleted',
      };
      continue;
    }

    const cloned = cloneUserForFilterPipeline(user);
    activeUsers.push(cloned);
    cloneToOriginalIndex.set(cloned, index);
  }

  const filterResult = filterEntraUsers(activeUsers, input.filterOptions ?? {});

  for (const excluded of filterResult.excluded) {
    const index = cloneToOriginalIndex.get(excluded.user);
    if (index === undefined) {
      continue;
    }
    decisions[index] = decisionFromExcludedUser(input.users[index], excluded.reason);
  }

  for (const included of filterResult.included) {
    const index = cloneToOriginalIndex.get(included);
    if (index === undefined) {
      continue;
    }
    decisions[index] = resolveEligibleUserPartition(
      input.users[index],
      preparedMappings,
      groupMemberships
    );
  }

  return {
    decisions: decisions as EntraOwnershipDecision[],
    unknownFieldCounts: {
      userType: filterResult.unknownFieldCounts.userType,
      assignedLicenseCount: filterResult.unknownFieldCounts.assignedLicenseCount,
    },
    warnings: [...filterResult.warnings],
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
