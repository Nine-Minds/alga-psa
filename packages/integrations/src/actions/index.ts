/**
 * @alga-psa/integrations - Actions
 */

export {
  getQboItems,
  getQboAccounts,
  getQboClasses,
  getQboDepartments,
  getQboConnectionStatus,
  saveQboCredentials,
  disconnectQbo,
  forceFinalizeQboDisconnect,
  getQboTaxCodes,
  getQboAutomatedSalesTaxMode,
  setQboAutomatedSalesTaxMode,
  setQboEnvironment,
  getQboCompanyCountryInfo,
  getQboTerms,
  getQboCustomers,
  resetQboCatalogCacheForTenant,
  getTenantQboCredentials,
  type QboConnectionSummary,
  type QboConnectionStatus,
  type QboCredentialStatus,
  type QboItem,
  type QboTaxCode,
  type QboTerm,
  type QboCustomer,
  type QboAccount,
  type QboClass,
  type QboDepartment
} from './qboActions';
export {
  getCalendarProviders,
  createCalendarProvider,
  updateCalendarProvider,
  deleteCalendarProvider,
  syncCalendarProvider,
  syncScheduleEntryToCalendar,
  syncExternalEventToSchedule,
  resolveCalendarConflict,
  getScheduleEntrySyncStatus,
  initiateCalendarOAuth,
  getGoogleAuthUrl,
  getMicrosoftAuthUrl,
  retryMicrosoftCalendarSubscriptionRenewal
} from './calendarActions';
export {
  getIntegrationHealthAlerts
} from './integrationHealthActions';
export type {
  IntegrationHealthAlert,
  IntegrationHealthIntegration,
  IntegrationHealthReason,
  IntegrationHealthSeverity
} from './integrationHealthActions';
export {
  getMappingPaymentTerms,
  getExternalEntityMappings,
  createExternalEntityMapping,
  createExternalEntityMappings,
  updateExternalEntityMapping,
  deleteExternalEntityMapping,
  type BulkCreateMappingRowResult,
  type CreateMappingData,
  type ExternalEntityMapping,
  type UpdateMappingData
} from './externalMappingActions';
export {
  configureGmailProvider,
  type ConfigureGmailProviderResult
} from './email-actions/configureGmailProvider';
export {
  getEmailProviders,
  upsertEmailProvider,
  createEmailProvider,
  updateEmailProvider,
  deleteEmailProvider,
  resyncImapProvider,
  testEmailProviderConnection,
  retryMicrosoftSubscriptionRenewal,
  runMicrosoft365Diagnostics,
  runGmailDiagnostics
} from './email-actions/emailProviderActions';
export {
  pauseEmailProvider,
  resumeEmailProvider,
  type EmailProviderPauseActionResult
} from './email-actions/inboundPauseActions';
export {
  getInboundAuthTrust,
  updateInboundAuthTrust,
} from './email-actions/inboundAuthTrustActions';
export {
  getEmailDomains,
  addEmailDomain,
  verifyEmailDomain,
  deleteEmailDomain
} from './email-actions/emailDomainActions';
export {
  getEmailSettings,
  getMicrosoftOutboundMailboxes,
  updateEmailSettings,
  testOutboundEmail,
  runOutboundEmailDiagnostics
} from './email-actions/emailSettingsActions';
export type {
  EmailSettingsView,
  MicrosoftOutboundMailboxOption,
} from './email-actions/emailSettingsActions';
export {
  listEmailSenders,
  listSelectableSenders,
  createEmailSender,
  updateEmailSender,
  deleteEmailSender,
  verifyEmailSender,
  setEmailSenderRoute,
  clearEmailSenderRoute,
} from './email-actions/emailSenderActions';
export {
  getInboundTicketDefaults,
  createInboundTicketDefaults,
  updateInboundTicketDefaults,
  deleteInboundTicketDefaults
} from './email-actions/inboundTicketDefaultsActions';
export {
  getTicketFieldOptions,
  getAvailableStatuses,
  getCategoriesByBoard
} from './email-actions/ticketFieldOptionsActions';
export {
  setupPubSub
} from './email-actions/setupPubSub';
export {
  initiateEmailOAuth
} from './email-actions/oauthActions';
export {
  getXeroCsvSettings,
  saveXeroCsvSettings,
  updateXeroCsvSettings,
  previewXeroCsvTaxImport,
  executeXeroCsvTaxImport,
  exportClientsToXeroCsv,
  previewXeroCsvClientImport,
  executeXeroCsvClientImport,
  type XeroCsvSettings
} from './integrations/xeroCsvActions';
export {
  getGoogleIntegrationStatus,
  saveGoogleIntegrationSettings,
  resetGoogleProvidersToDisconnected
} from './integrations/googleActions';
export {
  getMicrosoftIntegrationStatus,
  getMicrosoftConsumerSetupStatus,
  getMicrosoftEmailIssuerOptions,
  listMicrosoftProfiles,
  listMicrosoftConsumerBindings,
  createMicrosoftProfile,
  setMicrosoftConsumerBinding,
  updateMicrosoftProfile,
  archiveMicrosoftProfile,
  deleteMicrosoftProfile,
  setDefaultMicrosoftProfile,
  resolveMicrosoftProfileForConsumer,
  saveMicrosoftIntegrationSettings,
  resetMicrosoftProvidersToDisconnected,
  runMicrosoftEmailIssuerBackfill
} from './integrations/microsoftActions';
export {
  getMicrosoftEmailSetupOptions,
  getMicrosoftEmailAdminConsentUrl,
  configureMicrosoftEmailPlatformApplication,
  createMicrosoftEmailApplication,
  type MicrosoftEmailSetupOptionsResult,
  type MicrosoftEmailSetupCompletionResult,
} from './integrations/microsoftEmailSetupActions';
export {
  listMspSsoLoginDomains,
  listMspSsoDomainClaims,
  saveMspSsoLoginDomains,
  requestMspSsoDomainClaim,
  refreshMspSsoDomainClaimChallenge,
  verifyMspSsoDomainClaimOwnership,
  revokeMspSsoDomainClaim,
  getMspSsoTenantCredentialStatus,
  type MspSsoTenantCredentialStatusResult,
} from './integrations/mspSsoDomainActions';
export {
  getTeamsIntegrationStatus,
  runTeamsDiagnostics,
  sendTeamsTestMessage,
  sendTeamsTestChannelCardAction,
  listTeamsDiagnosticChannels,
  saveTeamsIntegrationSettings,
  validateTeamsGraphCredentials,
  probeTeamsGraphPermissions,
  validateTeamsBotConnector,
  validateTeamsChannelBotReadiness,
  listTeamsDeliveries,
  listTeamsAuditEvents,
  type TeamsDiagnosticsReport,
  type TeamsTestMessageResult,
  type SendTeamsTestChannelCardInput,
  type TeamsTestChannelCardResult,
  type TeamsDiagnosticChannelsResult,
  type TeamsDiagnosticChannel,
  type TeamsGraphCredentialValidationResult,
  type TeamsGraphPermissionsProbeResult,
  type TeamsBotConnectorValidationResult,
  type TeamsChannelBotReadinessResult,
  type TeamsDeliveriesPage,
  type TeamsAuditEventsPage,
  type TeamsDeliveryLogRow,
  type TeamsAuditLogRow,
  type ListTeamsDeliveriesParams,
  type ListTeamsAuditEventsParams,
} from './integrations/teamsActions';
export {
  getTeamsAppPackageStatus,
} from './integrations/teamsPackageActions';
export {
  getTeamsBrandingSettings,
  previewTeamsBrandingIcon,
  saveTeamsBrandingSettings,
  type TeamsBrandingSettingsResponse,
  type TeamsBrandingIconPreviewResponse,
} from './integrations/teamsBrandingActions';
export {
  createTelephonyCallIntent,
  getTelephonyCallLinkState,
  type CreateTelephonyCallIntentResult,
  type TelephonyCallLinkState,
} from './integrations/telephonyActions';
export {
  initiateEntraDirectOAuth,
  connectEntraCipp,
  testEntraCippCredentials,
  runEntraPreflight,
  getEntraConfirmedMappings,
  getEntraSyncSchedule,
  canManageEntraIntegration,
  saveEntraSyncSchedule,
  getEntraIntegrationStatus,
  updateEntraFieldSyncConfig,
  connectEntraIntegration,
  getEntraReconciliationQueue,
  resolveEntraQueueToExisting,
  resolveEntraQueueToNew,
  dismissEntraQueueItem,
  validateEntraDirectConnection,
  validateEntraCippConnection,
  disconnectEntraIntegration,
  getEntraSyncRunHistory,
  getEntraSyncRunDetail,
  getEntraSyncWorkerAvailability,
  discoverEntraManagedTenants,
  getEntraMappingPreview,
  listEntraMappingGroups,
  listEntraClientPortalRoles,
  confirmEntraMappings,
  skipEntraTenantMapping,
  importEntraTenantAsClient,
  inspectEntraMappingAffectedLinks,
  unmapEntraTenant,
  remapEntraTenant,
  startEntraSync,
  type EntraConnectionType,
  type EntraSyncScope,
  type EntraSyncWorkerEvidence,
  type EntraStatusResponse,
  type EntraMappingPreviewResponse,
  type EntraMappingGroupOption,
  type EntraClientPortalRoleOption,
  type EntraUnmapLinkReconciliation,
  type EntraRemapLinkReconciliation,
  type EntraMappingAffectedLink,
  type EntraInspectMappingAffectedLinksResponse,
  type EntraMappingAmbiguousTransferCandidate,
  type EntraMappingAmbiguousTransferItem,
  type EntraUnmapMappingInput,
  type EntraRemapMappingInput,
  type EntraProposedPreflightMappingInput,
  type EntraSyncHistoryRun,
  type EntraSyncHistoryResponse,
  type EntraSyncRunDetail,
  type EntraSyncRunTenantResult,
  type EntraSyncRunUserIssue,
  type EntraReconciliationQueueCompetingOwner,
  type EntraReconciliationQueuePriorOwner,
  type EntraReconciliationQueueItem,
  type EntraIncompleteReconciliationItem,
  type EntraReconciliationQueueResponse,
  type EntraQueueResolutionResponse,
  type EntraFieldSyncConfig,
  type EntraMappingPartitionCriteria,
  type EntraMappingPartitionCriteriaInput,
  type EntraConfirmMappingInput,
  type EntraConfirmedMappingSummary,
  type EntraConfirmMappingsResponse,
  type EntraConfirmedMappingFilter,
  type EntraConfirmedMapping,
  type EntraPreflightBucketId,
  type EntraPreflightIdentity,
  type EntraPreflightGroupRef,
  type EntraPreflightMatchedCriteria,
  type EntraPreflightPortalConsequence,
  type EntraPreflightIdentitySample,
  type EntraPreflightJoinSample,
  type EntraPreflightTransferSample,
  type EntraPreflightExclusionSample,
  type EntraPreflightDepartureSample,
  type EntraPreflightCompetingOwner,
  type EntraPreflightAmbiguousSample,
  type EntraPreflightUnassignedSample,
  type EntraPreflightDeferredSample,
  type EntraPreflightCategory,
  type EntraPreflightClientGroup,
  type EntraPreflightCoManagedSeatConsequenceItem,
  type EntraPreflightCoManagedSeatConsequenceSummary,
  type EntraPreflightLegacyCoManagedSeatReviewItem,
  type EntraPreflightLegacyCoManagedSeatReviewSummary,
  type EntraPreflightDirectoryPreview,
  type EntraPreflightResponse,
  type EntraSyncScheduleSettings,
  getEntraUserFilterDefaults,
  updateEntraUserFilterDefaults,
  getEntraManagedTenantUserFilter,
  updateEntraManagedTenantUserFilter,
} from './integrations/entraActions';
export {
  runEntraConnectionDiagnostics,
  runEntraClientAccessDiagnostics,
} from './integrations/entraDiagnosticsActions';
export {
  getTacticalRmmSettings,
  saveTacticalRmmConfiguration,
  testTacticalRmmConnection,
  disconnectTacticalRmmIntegration,
  getTacticalRmmConnectionSummary,
  syncTacticalRmmOrganizations,
  syncTacticalRmmDevices,
  listTacticalRmmOrganizationMappings,
  updateTacticalRmmOrganizationMapping,
  getTacticalRmmWebhookInfo,
  backfillTacticalRmmAlerts,
  ingestTacticalRmmSoftwareInventory,
  syncTacticalRmmSingleAgent,
} from './integrations/tacticalRmmActions';
export {
  listRmmAlertRules,
  createRmmAlertRule,
  updateRmmAlertRule,
  deleteRmmAlertRule,
  reorderRmmAlertRules,
  listRmmMaintenanceWindows,
  createRmmMaintenanceWindow,
  updateRmmMaintenanceWindow,
  deleteRmmMaintenanceWindow,
  getRmmAlertRuleFormOptions,
  getRmmAlertPollingSettings,
  updateRmmAlertPollingSettings,
  getRmmIntegrationIdByProvider,
  type RmmAlertRuleFormOptions,
  type RmmAlertPollingSettingsView,
} from './integrations/rmmAlertRuleActions';
export {
  TACTICAL_WEBHOOK_HEADER_NAME,
  type TacticalRmmAuthMode,
} from '../lib/rmm/tacticalrmm/shared';
export {
  getXeroConnectionStatus,
  getXeroIntegrationStatus,
  saveXeroCredentials,
  disconnectXero,
  forceFinalizeXeroDisconnect,
  getXeroAccounts,
  getXeroItems,
  getXeroTaxRates,
  getXeroTrackingCategories,
  getXeroInvoiceNumberingMode,
  setXeroInvoiceNumberingMode,
  type XeroConnectionStatus,
  type XeroAccountOption,
  type XeroItemOption,
  type XeroTaxRateOption,
  type XeroTrackingCategoryOption
} from './integrations/xeroActions';
export {
  getServices,
  type PaginatedServicesResponse,
  type ServiceListOptions
} from './serviceCatalogActions';
export {
  getTaxRegions
} from './taxRegionActions';

export {
  getAssetRmmData,
  refreshAssetRmmData,
  triggerRmmReboot,
  triggerRmmScript,
  getAssetRemoteControlUrl,
  getAssetRemoteControlTypes,
  type RmmCommandResult,
} from './integrations/assetRmmActions';
