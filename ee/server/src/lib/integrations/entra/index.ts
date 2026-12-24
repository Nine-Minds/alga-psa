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
  DEFAULT_ENTRA_TRANSITION_EFFECT_MAX_BACKOFF_EXPONENT,
  DEFAULT_ENTRA_TRANSITION_EFFECT_IN_PROGRESS_LEASE_MS,
  DEFAULT_ENTRA_TRANSITION_EFFECT_DRAIN_MAX_BATCHES,
  EntraTransitionEffectRegistry,
  defaultEntraTransitionEffectRegistry,
  registerEntraClientPortalTransitionEffect,
  registerEntraCoManagedSeatTransitionEffect,
  persistPlannedEntraTransitionEffectsInTrx,
  drainPendingEntraTransitionEffectsWithDb,
  drainPendingEntraTransitionEffects,
  drainAllPendingEntraTransitionEffectsWithDb,
  drainAllPendingEntraTransitionEffects,
  listIncompleteEntraTransitionReconciliationsWithDb,
  listIncompleteEntraTransitionReconciliations,
} from './sync/transitionEffectsLedger';

export type {
  EntraTransitionEffectKind,
  EntraIncompleteReconciliationTransitionKind,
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
  ENTRA_CLIENT_PORTAL_TRANSITION_EFFECT_TYPE,
  buildPortalTransitionUserSnapshot,
  revokeClientPortalUserSessionsInTrx,
  doesEntraTransitionRequirePortalBlock,
  doesEntraTransitionRequirePortalEnable,
  buildEntraClientPortalEffectDedupeKey,
  findVerifiedSourcePortalUsersForContact,
  hasPendingSourcePortalCleanupInTrx,
  resolveMappingPortalPolicyInTrx,
  executeSourceClientPortalBlockWithDb,
  executeDestinationClientPortalEnableWithDb,
  createEntraClientPortalTransitionEffectHandler,
  entraClientPortalTransitionEffectHandler,
} from './sync/clientPortalTransitionEffect';

export type {
  EntraPortalTransitionUserSnapshot,
  VerifiedSourcePortalUser,
  EntraClientPortalBlockResult,
  EntraClientPortalEnableResult,
  EntraClientPortalTransitionEffectDeps,
} from './sync/clientPortalTransitionEffect';

export {
  ENTRA_CO_MANAGED_SEAT_RECONCILIATION_EFFECT_TYPE,
  ENTRA_CO_MANAGED_CONTACT_AUTHORITY_GUARD_NAME,
  coManagedSeatConsequenceActionForState,
  createEmptyEntraCoManagedSeatConsequenceSummary,
  summarizeEntraCoManagedSeatConsequences,
  doesEntraTransitionEndCoManagedAuthority,
  buildEntraCoManagedSeatEffectDedupeKey,
  hasEntraCoManagedContactAuthorityInTrx,
  registerEntraCoManagedContactAuthorityGuard,
  findLiveCoManagedSeatAssignmentsForSourceContact,
  findLiveCoManagedSeatAssignmentsForContacts,
  previewLiveCoManagedSeatAssignmentsForContacts,
  reconcileCoManagedSeatsForSourceContactWithDb,
  createEntraCoManagedSeatTransitionEffectHandler,
  entraCoManagedSeatTransitionEffectHandler,
} from './sync/coManagedSeatTransitionEffect';

export type {
  EntraCoManagedSeatConsequenceAction,
  EntraCoManagedSeatConsequence,
  EntraCoManagedSeatConsequenceSummary,
  LiveCoManagedSeatAssignmentForContact,
  EntraCoManagedSeatTransitionEffectDeps,
  EntraCoManagedSeatReconciliationOutcome,
  EntraCoManagedSeatReconciliationResult,
} from './sync/coManagedSeatTransitionEffect';

export {
  ENTRA_LEGACY_CO_MANAGED_SEAT_REVIEW_EFFECT_TYPE,
  ENTRA_LEGACY_CO_MANAGED_SEAT_REVIEW_TRIGGERS,
  normalizeLegacySeatEmail,
  collectNormalizedIdentityEmails,
  createEmptyEntraLegacyCoManagedSeatReviewSummary,
  summarizeEntraLegacyCoManagedSeatReviewConsequences,
  findSuspectLegacyCoManagedSeatAssignments,
  recordSuspectLegacyCoManagedSeatReviewsInTrx,
  recordSuspectLegacyCoManagedSeatReviews,
  previewSuspectLegacyCoManagedSeatReviewsWithDb,
  previewSuspectLegacyCoManagedSeatReviewsForCandidates,
  listLegacyCoManagedSeatReviewsWithDb,
  listLegacyCoManagedSeatReviews,
} from './sync/legacyCoManagedSeatReview';

export type {
  EntraLegacyCoManagedSeatReviewTriggerKind,
  EntraLegacyCoManagedSeatMatchedSignal,
  EntraLegacyCoManagedSeatReviewStatus,
  SuspectLegacyCoManagedSeatAssignment,
  EntraLegacyCoManagedSeatReviewRecord,
  EntraLegacyCoManagedSeatReviewConsequence,
  EntraLegacyCoManagedSeatReviewSummary,
  RecordSuspectLegacyCoManagedSeatReviewsInput,
  RecordSuspectLegacyCoManagedSeatReviewsResult,
  LegacyCoManagedSeatPreviewCandidate,
  ListLegacyCoManagedSeatReviewsInput,
} from './sync/legacyCoManagedSeatReview';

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
