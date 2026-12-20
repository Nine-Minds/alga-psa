export {
  resolveDirectoryIdentityOwnership,
  resolveDirectoryOwnership,
} from './resolveDirectoryOwnership';

export {
  EMPTY_NORMALIZED_PARTITION_CRITERIA,
  compareCanonical,
  extractExactDomain,
  isPartitionCriteriaEmpty,
  normalizeEntraId,
  normalizeExactText,
  normalizePartitionCriteria,
} from './criteria';

export type {
  EntraDirectoryIdentityKey,
  EntraDirectoryStatus,
  EntraFilterExclusionReason,
  EntraGroupMembershipFact,
  EntraGroupMembershipFacts,
  EntraIndeterminateGroupRef,
  EntraIndeterminateMapping,
  EntraMatchedPartitionCriteria,
  EntraOwnershipDecision,
  EntraOwnershipDirectoryUser,
  EntraOwnershipMatch,
  EntraPartitionCriteria,
  EntraPartitionCriteriaV1,
  EntraSiblingMappingRule,
  NormalizedEntraPartitionCriteria,
  ResolveDirectoryIdentityOwnershipInput,
  ResolveDirectoryOwnershipInput,
  ResolveDirectoryOwnershipResult,
} from './types';
