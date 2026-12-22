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
} from './reconciliationQueueService';

export type {
  QueueExcludedContactRetainedDiscrepancyInput,
  ClearExcludedContactRetainedDiscrepanciesInput,
} from './reconciliationQueueService';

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

export {
  DEFAULT_ENTRA_MAX_SNAPSHOT_AGE_MS,
  ENTRA_IDENTITY_TRANSITION_LOCK_PREFIX,
  ENTRA_PENDING_RECONCILIATION_LINK_STATUS,
  ENTRA_STALE_TRANSITION_ERROR_CODES,
  EntraContactLinkGuardError,
  isEntraContactLinkGuardError,
  isEntraStaleTransitionError,
  doesStaleErrorRequireFreshSnapshot,
  buildExpectedSiblingMappings,
  areExpectedSiblingMappingsEqual,
  acquireEntraIdentityTransitionLock,
  selectCanonicalEntraLinkForUpdate,
  extractSnapshotWatermarkFromLinkMetadata,
  mergeSnapshotWatermarkIntoLinkMetadata,
  assertSnapshotFreshness,
  assertNotPendingReconciliation,
  lockAndValidateManagedDirectoryMappings,
} from './sync/transitionCommitGuards';

export type {
  EntraContactLinkGuardErrorCode,
  EntraExpectedSiblingMapping,
  EntraSnapshotFreshnessGuard,
  EntraLinkSnapshotWatermark,
  ExistingCanonicalEntraContactLinkRow,
  LockedActiveEntraMappingRow,
} from './sync/transitionCommitGuards';

export {
  DEFAULT_ENTRA_TRANSITION_EFFECT_MAX_ATTEMPTS,
  DEFAULT_ENTRA_TRANSITION_EFFECT_BACKOFF_BASE_MS,
  DEFAULT_ENTRA_TRANSITION_EFFECT_IN_PROGRESS_LEASE_MS,
  EntraTransitionEffectRegistry,
  defaultEntraTransitionEffectRegistry,
  persistPlannedEntraTransitionEffectsInTrx,
  drainPendingEntraTransitionEffectsWithDb,
  drainPendingEntraTransitionEffects,
  listIncompleteEntraTransitionReconciliationsWithDb,
  listIncompleteEntraTransitionReconciliations,
} from './sync/transitionEffectsLedger';

export type {
  EntraTransitionEffectKind,
  EntraTransitionEffectPhase,
  EntraTransitionEffectStatus,
  EntraTransitionEffectPlanContext,
  EntraPlannedTransitionEffect,
  EntraPersistedTransitionEffect,
  EntraTransitionEffectExecuteContext,
  EntraTransitionEffectHandler,
  PersistPlannedEntraTransitionEffectsResult,
  DrainPendingEntraTransitionEffectsInput,
  DrainedEntraTransitionEffectOutcome,
  DrainPendingEntraTransitionEffectsResult,
  ListIncompleteEntraTransitionReconciliationsInput,
  IncompleteEntraTransitionReconciliationSummary,
} from './sync/transitionEffectsLedger';

export {
  DEFAULT_MAX_ENTRA_STALE_REEVALUATIONS,
  EntraStaleDirectorySyncExhaustedError,
  isEntraStaleDirectorySyncExhaustedError,
  executeManagedDirectorySyncWithReevaluation,
  runManagedDirectorySyncWithDb,
} from './sync/directorySyncOrchestrator';

export type {
  ExecuteManagedDirectorySyncWithReevaluationInput,
  ExecuteManagedDirectorySyncWithReevaluationOutput,
  RunManagedDirectorySyncWithDbInput,
  RunManagedDirectorySyncWithDbResult,
} from './sync/directorySyncOrchestrator';
