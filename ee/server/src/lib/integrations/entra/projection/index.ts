export {
  projectClientLicenseHolders,
  projectDirectoryLicenseHolders,
  selectClientLicenseHolderProjection,
  toResolverPartitionCriteria,
  toResolverSiblingMappingRule,
} from './projectLicenseHolders';

export {
  readClientLicenseHolders,
  readClientLicenseHoldersWithDb,
  readDirectoryLicenseHolders,
  readDirectoryLicenseHoldersWithDb,
} from './readLicenseHolders';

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
} from './types';
