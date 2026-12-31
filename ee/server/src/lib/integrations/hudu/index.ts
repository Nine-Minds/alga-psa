/**
 * Hudu Integration Module
 *
 * Barrel export for the Hudu integration library (EE-only).
 * Phase 1 is pull-only. Later commit groups add: huduClient.ts, secrets.ts,
 * mapping/suggest helpers, and data-fetch helpers.
 */

export { HUDU_INTEGRATION_TYPE, HUDU_MAPPING_TABLE } from './contracts';
export type {
  HuduResource,
  HuduCompany,
  HuduAsset,
  HuduAssetLayout,
  HuduAssetLayoutFieldDef,
  HuduAssetLayoutDetail,
  HuduAssetWriteInput,
  HuduArticle,
  HuduArticleWriteInput,
  HuduAssetPassword,
  HuduAssetPasswordSummary,
  HuduCompaniesResponse,
  HuduAssetsResponse,
  HuduArticlesResponse,
  HuduAssetPasswordsResponse,
  HuduCompanyResponse,
  HuduAssetLayoutResponse,
  HuduAssetPasswordResponse,
  HuduAssetResponse,
  HuduArticleResponse,
} from './contracts';

export {
  HuduClient,
  createHuduClient,
  mapHuduResource,
  toHuduError,
  redactSecret,
  buildHuduApiBaseUrl,
  HuduRequestError,
  HUDU_RESOURCE_MAP,
  DEFAULT_RETRY_OPTIONS,
} from './huduClient';
export type {
  HuduClientConfig,
  HuduResult,
  HuduError,
  HuduErrorKind,
  HuduValidationResult,
  HuduRetryOptions,
  HuduDomainResource,
} from './huduClient';

export {
  resolveHuduCredentials,
  HuduCredentialsError,
  HUDU_SECRET_KEYS,
  HUDU_ENV_VARS,
} from './secrets';
export type { HuduCredentials, HuduSecretKey } from './secrets';

export {
  getHuduIntegration,
  upsertHuduIntegration,
  connectHuduIntegration,
  HUDU_INSTANCE_SCOPED_SETTINGS_KEYS,
  setHuduIntegrationActive,
  touchHuduIntegrationLastSynced,
  mergeHuduSettings,
  setHuduSyncRunState,
} from './huduIntegrationRepository';
export type {
  HuduIntegrationRecord,
  UpsertHuduIntegrationInput,
  ConnectHuduIntegrationInput,
  HuduSyncStatus,
  HuduSyncRunState,
} from './huduIntegrationRepository';

export {
  HUDU_MAPPING_ENTITY_TYPE,
  HUDU_MAPPING_SYNC_STATUS,
  HUDU_FUZZY_MATCH_THRESHOLD,
  HUDU_EXACT_NAME_CONFIDENCE,
  HUDU_INTEGRATION_ID_CONFIDENCE,
  HUDU_COMPANIES_CACHE_KEY,
  toCompanyCacheEntry,
  buildCompaniesCache,
  parseCompaniesCache,
  huduNameSimilarity,
  suggestHuduCompanyMappings,
  setHuduCompanyMappingRow,
  clearHuduCompanyMappingRow,
  getHuduCompanyMappingRows,
  resolveHuduCompanyIdForClient,
  resolveClientIdForHuduCompany,
} from './companyMapping';
export type {
  HuduCompanyCacheEntry,
  HuduCompaniesCache,
  HuduSuggestionSource,
  HuduMappingSuggestion,
  HuduMatcherClient,
  HuduMatcherCompany,
  HuduExistingMappingRef,
  HuduMappingMetadata,
  HuduCompanyMappingRow,
  HuduMappingErrorCode,
  HuduMappingWriteResult,
  SetHuduCompanyMappingInput,
  ClearHuduCompanyMappingRef,
} from './companyMapping';

export {
  HUDU_ASSET_LAYOUT_TYPE_MAP_KEY,
  HUDU_LAYOUT_EXCLUDED,
  HUDU_LAYOUT_CONTACTS,
  ALGA_ASSET_TYPES,
  isAlgaAssetType,
  isHuduLayoutAssignment,
  isLayoutExcluded,
  isLayoutContactDesignated,
  contactDesignatedLayoutIds,
  normalizeAssetLayoutTypeMap,
  parseAssetLayoutTypeMap,
  getHuduAssetLayoutTypeMap,
  getHuduLayoutImportScope,
  isContactOwnedLayout,
  setHuduAssetLayoutTypeMap,
  suggestAssetTypeForLayout,
  resolveAssetTypeForLayout,
} from './assetLayoutMap';
export type {
  AlgaAssetType,
  HuduLayoutAssignment,
  HuduAssetLayoutTypeMap,
  HuduLayoutImportScope,
} from './assetLayoutMap';

export {
  deriveAssetFieldKey,
  parseHuduListSelectOptions,
  buildFieldsSchemaFromHuduLayout,
  projectHuduFieldsOntoSchema,
} from './layoutFieldSchema';
export type { HuduSchemaProjection } from './layoutFieldSchema';

export {
  HUDU_SERIAL_CONFIDENCE,
  suggestHuduAssetMappings,
} from './assetMatching';
export type {
  HuduAssetSuggestionSource,
  HuduAssetMappingSuggestion,
  HuduMatcherAsset,
  AlgaMatcherAsset,
  HuduAssetExistingMappingRef,
} from './assetMatching';

export {
  HUDU_REFERENCE_CACHE_TTL_MS,
  HUDU_REFERENCE_CACHE_MAX_ENTRIES,
  getCachedHuduList,
  setCachedHuduList,
  clearHuduReferenceCache,
  getHuduReferenceCacheSize,
  toHuduAssetPasswordSummary,
  huduInstanceBaseUrl,
  buildHuduRecordUrl,
  buildHuduCompanyUrl,
} from './referenceData';
export type {
  HuduReferenceResource,
  HuduReferenceCacheHit,
  HuduCompanyLinkSource,
} from './referenceData';

export { writeHuduPasswordRevealAudit } from './revealAudit';
export type { HuduPasswordRevealAuditParams } from './revealAudit';

export { runHuduTenantSync, resolveTenantAuditUserId } from './tenantSync';
export type { HuduTenantSyncSummary, RunHuduTenantSyncOptions } from './tenantSync';

// ============ Phase 3: contact + KB two-way sync ============

export {
  HUDU_CONTACT_SYNC_KEY,
  HUDU_CONTACT_FIELDS,
  HUDU_SYNC_DIRECTIONS,
  HUDU_DEACTIVATION_POLICIES,
  HUDU_CONFLICT_RESOLUTIONS,
  DEFAULT_HUDU_CONTACT_SYNC,
  isHuduSyncDirection,
  isHuduContactField,
  isHuduConflictResolution,
  normalizeHuduContactFieldMap,
  normalizeHuduContactSync,
  parseHuduContactSync,
  directionPulls,
  directionPushes,
  effectiveHuduContactLayoutIds,
  huduContactOwnedLayoutIds,
  suggestHuduContactFieldMap,
} from './contactFieldMap';
export type {
  HuduContactField,
  HuduSyncDirection,
  HuduDeactivationPolicy,
  HuduConflictResolution,
  HuduContactFieldMap,
  HuduContactSyncSettings,
} from './contactFieldMap';

export {
  HUDU_KB_SYNC_KEY,
  HUDU_KB_FOLDER_PATH,
  DEFAULT_HUDU_KB_SYNC,
  normalizeHuduKbSync,
  parseHuduKbSync,
} from './kbSyncConfig';
export type { HuduKbSyncSettings } from './kbSyncConfig';

export {
  getHuduContactSyncSettings,
  setHuduContactSyncSettings,
  getHuduKbSyncSettings,
  setHuduKbSyncSettings,
} from './syncSettings';

export {
  HUDU_CONTACT_MAPPING_ENTITY_TYPE,
  HUDU_CONTACT_MAPPING_PENDING_STATUS,
  HUDU_CONTACT_FUZZY_THRESHOLD,
  setHuduContactMappingRow,
  clearHuduContactMappingRow,
  confirmHuduContactMappingRow,
  countHuduContactMappingRows,
  getHuduContactMappingById,
  isConflictedHuduContactMapping,
  isPendingHuduContactMapping,
  realignHuduContactMappingRealm,
  getHuduContactMappingRows,
  updateHuduContactMappingMetadata,
  resolveContactIdForHuduAsset,
  resolveHuduAssetIdForContact,
  suggestHuduContactMappings,
} from './contactMapping';
export type {
  HuduContactMappingRow,
  HuduContactMappingMetadata,
  HuduContactMappingSuggestion,
  HuduContactSuggestionSource,
  HuduMatcherPerson,
  AlgaMatcherContact,
} from './contactMapping';

export {
  HUDU_KB_MAPPING_ENTITY_TYPE,
  HUDU_KB_GLOBAL_REALM,
  huduKbRealm,
  setHuduKbMappingRow,
  clearHuduKbMappingRow,
  countHuduKbMappingRows,
  getHuduKbMappingById,
  getHuduKbMappingRows,
  getHuduKbMappingRealmsForDocuments,
  isConflictedHuduKbMapping,
  updateHuduKbMappingMetadata,
  listMappedHuduArticleIds,
  resolveDocumentIdForHuduArticle,
} from './kbMapping';
export type { HuduKbMappingRow, HuduKbMappingMetadata } from './kbMapping';

export {
  huduContactScopeNarrowing,
  huduScopedRealms,
  permitsHuduClient,
  permitsHuduContact,
  permitsHuduKbRealm,
} from './mappingScope';

export {
  huduPayloadHash,
  resolveSyncWinner,
  conflictDetectedPatch,
  conflictClearedPatch,
  conflictResolutionPatch,
  isConflictPending,
} from './syncFingerprint';
export type { HuduSyncWinner, HuduSyncConflictMetadata } from './syncFingerprint';

export {
  sanitizeArticleHtml,
  huduHtmlToBlocks,
  blocksToHuduHtml,
  blockPlainText,
  parseBlockData,
  readDocumentBlocks,
  proseMirrorToBlocks,
  huduArticleHasBody,
} from './articleContent';
export type { HuduBlock, DocumentBodyRead } from './articleContent';

export {
  syncHuduClientContactsCore,
  resolveContactSyncConfig,
  projectHuduPerson,
  buildContactPushPayload,
  contactPullPatch,
  mergeHuduPhoneNumbers,
  emptyContactSyncCounts,
} from './contactSyncCore';
export type {
  HuduContactSyncResult,
  HuduContactSyncCounts,
  HuduContactSyncConfig,
  HuduContactProjection,
} from './contactSyncCore';

export { syncHuduKbRealmCore, resolveKbSyncConfig, emptyKbSyncCounts } from './kbSyncCore';
export type { HuduKbSyncResult, HuduKbSyncCounts, HuduKbSyncConfig } from './kbSyncCore';
