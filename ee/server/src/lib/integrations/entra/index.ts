export {
  mapEntraPartnerConnectionRow,
  mapEntraManagedTenantRow,
  mapEntraClientTenantMappingRow,
  mapEntraSyncSettingsRow,
  mapEntraSyncRunRow,
  mapEntraSyncRunTenantRow,
  mapEntraContactLinkRow,
  mapEntraContactReconciliationQueueRow,
  decodeEntraMappingPartitionCriteria,
  encodeEntraMappingPartitionCriteria,
  normalizeEntraMappingPartitionCriteria,
  toNullableBooleanValue,
} from './entraRowMappers';

export { ENTRA_MAPPING_PARTITION_CRITERIA_VERSION } from '../../../interfaces/entra.interfaces';
export {
  ENTRA_SHARED_DIRECTORY_WRITES_ENABLED,
  isEntraSharedDirectoryWritesEnabled,
} from './mapping/sharedDirectoryCapability';
export {
  EntraMappingValidationError,
  EntraMappingConflictError,
  EntraMappingRevisionConflictError,
  EntraMappingReconciliationRequiredError,
  EntraMappingTransferAmbiguousError,
  isEntraMappingValidationError,
  isEntraMappingConflictError,
  isEntraMappingReconciliationRequiredError,
  isEntraMappingTransferAmbiguousError,
  hasPositivePartitionSelector,
} from './mapping/validation';
export type {
  EntraMappingAffectedLink,
  EntraMappingAmbiguousTransferCandidate,
  EntraMappingAmbiguousTransferItem,
  EntraMappingConflict,
} from './mapping/validation';
export {
  inspectEntraMappingAffectedLinks,
  inspectEntraMappingAffectedLinksWithDb,
  unmapEntraMapping,
  unmapEntraMappingWithDb,
  remapEntraMapping,
  remapEntraMappingWithDb,
} from './mapping/mappingLifecycleCommands';
export type {
  EntraUnmapLinkReconciliation,
  EntraRemapLinkReconciliation,
  InspectEntraMappingAffectedLinksParams,
  InspectEntraMappingAffectedLinksResult,
  UnmapEntraMappingParams,
  UnmapEntraMappingResult,
  RemapEntraMappingParams,
  RemapEntraMappingResult,
} from './mapping/mappingLifecycleCommands';
export type {
  EntraClientTenantMappingRow,
  EntraMappingPartitionCriteria,
  EntraMappingPartitionCriteriaInput,
} from '../../../interfaces/entra.interfaces';

export {
  projectClientLicenseHolders,
  projectDirectoryLicenseHolders,
  readClientLicenseHolders,
  readClientLicenseHoldersWithDb,
  readDirectoryLicenseHolders,
  readDirectoryLicenseHoldersWithDb,
  selectClientLicenseHolderProjection,
  toResolverPartitionCriteria,
  toResolverSiblingMappingRule,
} from './projection';

export type {
  EntraBillingProfileClassificationInput,
  EntraBillingProfileClassificationResult,
  EntraBillingProfileClassifier,
  EntraClientLicenseHolder,
  EntraClientLicenseHolderProjection,
  EntraDirectoryLicenseHolderProjection,
  EntraLicenseHolderProjectionKey,
  EntraLicenseProjectionDirectoryCounts,
  EntraLicenseProjectionIncompleteReason,
  EntraLicenseProjectionSpecificIncompleteReason,
  EntraLicenseProjectionUnresolvedCounts,
  EntraPersistedMappingForProjection,
  EntraPersistedPartitionCriteria,
  EntraPriorOwnershipContext,
  EntraPriorOwnershipLookup,
  EntraResolverPartitionCriteria,
  EntraSnapshotReadOptions,
  ProjectClientLicenseHoldersInput,
  ProjectDirectoryLicenseHoldersInput,
  ReadClientLicenseHoldersInput,
  ReadDirectoryLicenseHoldersInput,
} from './projection';

export {
  ENTRA_OWNERSHIP_CONFLICT_REASON,
  ENTRA_OWNERSHIP_RESOLVED_ACTION,
  ENTRA_EXCLUDED_CONTACT_RETAINED_REASON,
  ENTRA_EXCLUDED_CONTACT_DISCREPANCY_RESOLVED_ACTION,
  queueExcludedContactRetainedDiscrepancyWithDb,
  clearExcludedContactRetainedDiscrepanciesWithDb,
  clearExcludedContactRetainedDiscrepanciesBatchWithDb,
} from './reconciliationQueueService';

export type {
  QueueExcludedContactRetainedDiscrepancyInput,
  ClearExcludedContactRetainedDiscrepanciesInput,
  ClearExcludedContactRetainedDiscrepanciesBatchTarget,
  ClearExcludedContactRetainedDiscrepanciesBatchInput,
} from './reconciliationQueueService';

export {
  ENTRA_CONTACT_IDENTITY_ADVISORY_LOCK_PREFIX,
  ENTRA_CONTACT_IDENTITY_ADVISORY_LOCK_SQL,
  buildEntraIdentityAdvisoryLockKey,
  lockEntraIdentityAdvisoryInTrx,
  lockEntraIdentitiesAdvisoryInTrx,
} from './sync/identityLock';

export type { EntraIdentityAdvisoryLockTarget } from './sync/identityLock';

export {
  ENTRA_SYNC_MANAGED_INACTIVE_REASONS,
  isEntraSyncManagedInactiveReason,
  isExclusionReasonDeactivatable,
  canReactivateEntraContactOnSync,
  recordEntraContactLinkTransition,
  findPriorVerifiedContactInClientFromHistory,
} from './sync/contactTransitionHistory';

export type {
  EntraContactLinkTransitionKind,
  EntraSyncManagedInactiveReason,
  RecordEntraContactLinkTransitionInput,
  PriorClientContactHistoryMatch,
} from './sync/contactTransitionHistory';

export {
  executeEntraContactTransfer,
  executeEntraContactTransferWithDb,
  previewEntraContactTransferDestination,
  previewEntraContactTransferDestinationWithDb,
} from './sync/contactTransferCommand';

export type {
  ExecuteEntraContactTransferInput,
  ExecuteEntraContactTransferResult,
  EntraContactTransferAppliedResult,
  EntraContactTransferAmbiguousResult,
} from './sync/contactTransferCommand';

export {
  applyEntraContactExclusion,
  applyEntraContactExclusionWithDb,
  applyEntraMappingRetirementLinkExclusionInTrx,
  applyEntraContactDeparture,
  applyEntraContactDepartureWithDb,
  applyEntraContactReturn,
  applyEntraContactReturnWithDb,
  previewEntraContactReturn,
  previewEntraContactReturnWithDb,
  reconcilePlannedDirectoryTransfers,
  reconcilePlannedDirectoryTransfersWithDb,
  clearResolvedExcludedDiscrepanciesForPlanWithDb,
} from './sync/contactLifecycleTransitions';

export type {
  ApplyEntraContactExclusionInput,
  ApplyEntraContactExclusionResult,
  ApplyEntraMappingRetirementLinkExclusionInput,
  ApplyEntraMappingRetirementLinkExclusionResult,
  ApplyEntraContactDepartureInput,
  ApplyEntraContactDepartureResult,
  ApplyEntraContactReturnInput,
  ApplyEntraContactReturnResult,
  DirectoryClientTransferContribution,
  ReconcilePlannedDirectoryTransfersResult,
} from './sync/contactLifecycleTransitions';

export type {
  EntraSyncTransferTransition,
  EntraSyncReturnTransition,
  EntraSyncExclusionTransition,
  EntraSyncDepartureTransition,
  EntraDirectorySyncPlan,
  EntraClientSyncPlanSlice,
} from './sync/syncPlanner';
