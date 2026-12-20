export {
  resolveDirectoryIdentityOwnership,
  resolveDirectoryOwnership,
  resolveDirectorySnapshotOwnership,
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
  EntraOwnershipDeferralReason,
  EntraOwnershipDirectoryUser,
  EntraOwnershipMatch,
  EntraPartitionCriteria,
  EntraPartitionCriteriaV1,
  EntraSiblingMappingRule,
  NormalizedEntraPartitionCriteria,
  ResolveDirectoryIdentityOwnershipInput,
  ResolveDirectoryOwnershipInput,
  ResolveDirectoryOwnershipResult,
  ResolveDirectorySnapshotOwnershipInput,
  ResolveDirectorySnapshotOwnershipResult,
} from './types';

export type {
  EntraCollectDirectorySnapshotInput,
  EntraDirectoryGroupCatalogFact,
  EntraDirectoryGroupKind,
  EntraDirectoryGroupMetadata,
  EntraDirectorySharedMailboxFact,
  EntraDirectorySnapshot,
  EntraDirectorySnapshotGroupMembership,
  EntraDirectorySnapshotUser,
  EntraDirectorySnapshotUsers,
  EntraSnapshotDirectoryStatus,
  EntraSnapshotIncompleteReason,
  EntraSnapshotSiblingRuleInput,
  EntraSnapshotUserAttributeField,
  EntraSnapshotUserCompleteness,
} from '../snapshot/types';
