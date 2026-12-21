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
