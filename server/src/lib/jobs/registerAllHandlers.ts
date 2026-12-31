import { reconcileScheduledCommentPublications } from './handlers/publishScheduledCommentHandler';
import { Job } from 'pg-boss';
import logger from '@alga-psa/core/logger';
import { JobHandlerRegistry } from './jobHandlerRegistry';
import { BaseJobData } from './interfaces';
import { StorageService } from '@alga-psa/storage/StorageService';
import { JobService } from '../../services/job.service';
// Reserves the seat role's name in the process that runs migration_prepare, so a package using it is
// refused. The Temporal worker gets this from its co-managed activities.
import '@alga-psa/co-managed/seatRole';

// Import all job handlers
import { generateInvoiceHandler, GenerateInvoiceData } from './handlers/generateInvoiceHandler';
import {
  PROJECT_DATE_READINESS_JOB,
  projectDateReadinessHandler,
  ProjectDateReadinessJobData,
} from './handlers/projectDateReadinessHandler';
import { handleAssetImportJob, AssetImportJobData } from './handlers/assetImportHandler';
import { generateDocumentPreviewsHandler } from './handlers/generateDocumentPreviewsHandler';
import {
  GENERATE_DOCUMENT_PREVIEWS_JOB,
  GenerateDocumentPreviewsJobData,
} from '@alga-psa/documents/lib/documentPreviewJob';
import { handleMigrationApplyJob, MigrationApplyJobData } from '@alga-psa/jobs/handlers/migrationApplyHandler';
import {
  handleMigrationPrepareJob,
  MigrationPrepareJobData,
} from '@alga-psa/jobs/handlers/migrationPrepareHandler';
import {
  handleMigrationPullJob,
  MigrationPullJobData,
} from '@alga-psa/jobs/handlers/migrationPullHandler';
import { MIGRATION_PREPARE_JOB, MIGRATION_PULL_JOB } from '@alga-psa/jobs/lib/migrations/migrationJobNames';
import { startPullRunnerAddressReporting } from '@alga-psa/jobs/lib/migrations/pullRunnerAddress';
import { handleTenantExportJob, type TenantExportJobData } from '@alga-psa/jobs/handlers/tenantExportHandler';
import { TENANT_EXPORT_INVOICE_PDFS_JOB, TENANT_EXPORT_JOB_NAME } from '@alga-psa/jobs/lib/migrations/types';
import { tenantExportInvoicePdfHandler, type TenantExportInvoicePdfJobData } from './handlers/tenantExportInvoicePdfHandler';
import {
  KB_ARTICLE_IMPORT_JOB,
  kbArticleImportHandler,
  KbArticleImportJobData,
} from '@alga-psa/jobs/handlers/kbArticleImportHandler';
import { expiredCreditsHandler, ExpiredCreditsJobData } from '@alga-psa/jobs/handlers/expiredCreditsHandler';
import {
  expiringCreditsNotificationHandler,
  ExpiringCreditsNotificationJobData,
} from '@alga-psa/jobs/handlers/expiringCreditsNotificationHandler';
import {
  PREPAID_BALANCE_ALERT_SCAN_JOB,
  prepaidBalanceAlertScanHandler,
  PrepaidBalanceAlertScanJobData,
} from '@alga-psa/jobs/handlers/prepaidBalanceAlertScanHandler';
import {
  expiredHourBlocksHandler,
  ExpiredHourBlocksJobData,
} from '@alga-psa/jobs/handlers/expiredHourBlocksHandler';
import {
  expiringHourBlocksNotificationHandler,
  ExpiringHourBlocksNotificationJobData,
} from '@alga-psa/jobs/handlers/expiringHourBlocksNotificationHandler';
import { expireQuotesHandler, ExpireQuotesJobData } from './handlers/expireQuotesHandler';
import {
  FINALIZE_LINK_ACCEPTED_QUOTE_JOB,
  finalizeLinkAcceptedQuoteHandler,
  FinalizeLinkAcceptedQuoteJobData,
} from './handlers/finalizeLinkAcceptedQuoteHandler';
import {
  STORE_CHECKOUT_ACCEPTANCE_RECEIPT_JOB,
  storeCheckoutAcceptanceReceiptHandler,
  StoreCheckoutAcceptanceReceiptJobData,
} from './handlers/storeCheckoutAcceptanceReceiptHandler';
import {
  QUOTE_DECISION_MSP_NOTIFICATION_JOB,
  quoteDecisionMspNotificationHandler,
  QuoteDecisionMspNotificationJobData,
} from './handlers/quoteDecisionMspNotificationHandler';
import { opportunityDisciplineHandler, OpportunityDisciplineJobData } from './handlers/opportunityDisciplineHandler';
import { opportunityWeeklyDigestHandler, OpportunityWeeklyDigestJobData } from './handlers/opportunityWeeklyDigestHandler';
import { reportScheduleSendHandler, ReportScheduleSendJobData } from './handlers/reportScheduleSendHandler';
import { opportunityGeneratorsHandler, OpportunityGeneratorsJobData } from './handlers/opportunityGeneratorsHandler';
import { InvoiceZipJobHandler, InvoiceZipJobData } from './handlers/invoiceZipHandler';
import { InvoiceEmailHandler, InvoiceEmailJobData } from './handlers/invoiceEmailHandler';
import {
  handleReconcileBucketUsage,
  ReconcileBucketUsageJobData,
} from '@alga-psa/jobs/handlers/reconcileBucketUsageHandler';
import {
  handleReconcileHourBlockAllocations,
  ReconcileHourBlockAllocationsJobData,
} from '@alga-psa/jobs/handlers/reconcileHourBlockAllocationsHandler';
import { createDateTriggerScanHandler, dateTriggerScanHandler, DateTriggerScanJobData } from '@alga-psa/jobs/handlers/dateTriggerScanHandler';
import { generateRecurringTicketsHandler, GENERATE_RECURRING_TICKETS_JOB, GenerateRecurringTicketsJobData } from './handlers/generateRecurringTicketsHandler';
import { configureEditionDateTriggerWorkflowLauncher } from './dateTriggerWorkflowLauncher';
import {
  processRenewalQueueHandler,
  RenewalQueueProcessorJobData,
} from '@alga-psa/jobs/handlers/processRenewalQueueHandler';
import { cleanupTemporaryFormsJob } from '@alga-psa/jobs/handlers/cleanupTemporaryFormsJob';
import {
  cleanupAiSessionKeysHandler,
  CleanupAiSessionKeysJobData,
} from './handlers/cleanupAiSessionKeysHandler';
import {
  renewMicrosoftCalendarWebhooks,
  verifyGoogleCalendarProvisioning,
  MicrosoftWebhookRenewalJobData,
  GooglePubSubVerificationJobData,
} from '@alga-psa/jobs/handlers/calendarWebhookMaintenanceHandler';
import {
  renewTeamsMeetingArtifactSubscriptions,
  processTeamsMeetingArtifactNotification,
  TeamsMeetingArtifactSubscriptionRenewalJobData,
  TeamsMeetingArtifactNotificationJobData,
} from '@alga-psa/jobs/handlers/teamsMeetingArtifactWebhookHandler';
import {
  renewTelephonyCallSubscriptions,
  processTelephonyCallNotification,
  TelephonyCallSubscriptionRenewalJobData,
  TelephonyCallNotificationJobData,
} from '@alga-psa/jobs/handlers/telephonyCallNotificationHandler';
import {
  processTelephonyCanonicalCall,
  TelephonyCanonicalCallJobData,
} from '@alga-psa/jobs/handlers/telephonyCanonicalCallHandler';
import {
  telephonyCallArtifactSweepHandler,
  TelephonyCallArtifactSweepJobData,
  TELEPHONY_CALL_ARTIFACT_SWEEP_JOB,
} from '@alga-psa/jobs/handlers/telephonyCallArtifactHandler';
import {
  processZoomPhoneEvent, ZoomPhoneEventJobData, ZOOM_PHONE_EVENT_JOB,
} from '@alga-psa/jobs/handlers/zoomPhoneEventHandler';
import {
  recheckDeferredAutoTickets,
  TelephonyDeferredAutoTicketJobData,
  TELEPHONY_DEFERRED_AUTO_TICKET_JOB,
} from '@alga-psa/jobs/handlers/telephonyDeferredAutoTicketHandler';
import {
  processThreecxCallEvent,
  ThreecxCallEventJobData,
  THREECX_CALL_EVENT_JOB,
} from '@alga-psa/jobs/handlers/threecxCallEventHandler';
import {
  processThreecxChat,
  ThreecxChatJobData,
  THREECX_CHAT_JOB,
} from '@alga-psa/jobs/handlers/threecxChatHandler';
import {
  processYeastarCallEvent,
  refreshYeastarExtensions,
  YeastarCallEventJobData,
  YeastarExtensionRefreshJobData,
  YEASTAR_CALL_EVENT_JOB,
  YEASTAR_EXTENSION_REFRESH_JOB,
} from '@alga-psa/jobs/handlers/yeastarCallEventHandler';
import {
  syncThreecxPhonebookContactHandler,
  ThreecxPhonebookContactJobData,
  THREECX_PHONEBOOK_CONTACT_JOB,
} from '@alga-psa/jobs/handlers/threecxPhonebookHandlers';
import {
  teamsMeetingCleanupHandler,
  TeamsMeetingCleanupJobData,
  TEAMS_MEETING_CLEANUP_JOB,
} from '@alga-psa/jobs/handlers/teamsMeetingCleanupHandler';
import {
  teamsMeetingSweepHandler,
  TeamsMeetingSweepJobData,
  TEAMS_MEETING_SWEEP_JOB,
} from '@alga-psa/jobs/handlers/teamsMeetingSweepHandler';
import {
  renewGoogleGmailWatchSubscriptions,
  GoogleGmailWatchRenewalJobData,
} from '@alga-psa/jobs/handlers/googleGmailWatchRenewalHandler';
import {
  extensionScheduledInvocationHandler,
  ExtensionScheduledInvocationJobData,
} from '@alga-psa/jobs/handlers/extensionScheduledInvocationHandler';
import {
  workflowOneTimeScheduledRunHandler,
  workflowRecurringScheduledRunHandler,
  WorkflowScheduledRunJobData,
} from '@alga-psa/jobs/handlers/workflowScheduledRunHandlers';
import {
  rmmAlertReconciliationHandler,
  huntressIncidentPollHandler,
  rmmDeviceSyncHandler,
  RmmAlertReconciliationJobData,
  RmmDeviceSyncJobData,
  HuntressIncidentPollJobData,
  RMM_ALERT_RECONCILIATION_JOB,
  HUNTRESS_INCIDENT_POLL_JOB,
  RMM_DEVICE_SYNC_JOB,
} from '@alga-psa/jobs/handlers/rmmAlertPollingHandlers';
import {
  RMM_INVENTORY_SYNC_JOB,
  rmmInventorySyncHandler,
  RmmInventorySyncJobData,
} from '@alga-psa/jobs/handlers/rmmInventorySyncHandler';
import { slaTimerHandler, SlaTimerJobData } from './handlers/slaTimerHandler';
import { MAINTENANCE_FANOUT_JOB } from './serverMaintenanceJobNames';
import { prepareMaintenanceRegistry, runMaintenanceJobExclusive } from './runMaintenanceJobExclusive';
import { autoCloseTicketsHandler, AutoCloseTicketsJobData } from '@alga-psa/jobs/handlers/autoCloseTicketsHandler';
import {
  workflowQuotaResumeScanHandler,
  WorkflowQuotaResumeScanJobData,
} from '@alga-psa/jobs/handlers/workflowQuotaResumeScanHandler';
import {
  accountingSyncCycleHandler,
  AccountingSyncCycleJobData,
} from './handlers/accountingSyncCycleHandler';
import {
  huduAutoSyncHandler,
  HUDU_AUTO_SYNC_JOB,
  HuduAutoSyncJobData,
} from './handlers/huduAutoSyncHandler';
import {
  salesbuildrApplyHandler,
  SALESBUILDR_APPLY_JOB,
  SalesbuildrApplyJobData,
} from './handlers/salesbuildrApplyHandler';
import {
  MARKETPLACE_READER_INGEST_JOB,
  marketplaceReaderIngestHandler,
  type MarketplaceReaderIngestJobData,
} from './handlers/marketplaceReaderIngestHandler';
import {
  MARKETPLACE_RENEWAL_WINDOW_SCAN_JOB,
  marketplaceRenewalWindowScanHandler,
  type MarketplaceRenewalWindowScanJobData,
} from './handlers/marketplaceRenewalWindowScanHandler';
import {
  SEARCH_VISIBLE_USER_REINDEX_JOB_NAME,
  searchVisibleUserReindexHandler,
  SearchVisibleUserReindexJobData,
} from './handlers/searchVisibleUserReindexHandler';
import {
  SEARCH_CLIENT_SCOPE_REINDEX_JOB_NAME,
  searchClientScopeReindexHandler,
  SearchClientScopeReindexJobData,
} from './handlers/searchClientScopeReindexHandler';
import {
  SEARCH_RECONCILE_JOB_NAME,
  searchReconcileHandler,
  SearchReconcileJobData,
} from '@alga-psa/jobs/handlers/searchReconcileHandler';
import {
  MARKETING_FLIP_DUE_POSTS_JOB,
  MARKETING_EXPIRE_STALE_TARGETS_JOB,
  MARKETING_SEND_SEQUENCE_STEPS_JOB,
  marketingFlipDuePostsHandler,
  marketingExpireStaleTargetsHandler,
  marketingSendSequenceStepsHandler,
  MarketingJobData,
} from './handlers/marketingJobs';
import {
  INBOUND_EMAIL_RECOVERY_JOB,
  inboundEmailRecoveryHandler,
  InboundEmailRecoveryJobData,
} from './handlers/inboundEmailRecoveryHandler';
import {
  PUBLISH_SCHEDULED_COMMENT_JOB,
  publishScheduledCommentHandler,
  PublishScheduledCommentJobData,
} from './handlers/publishScheduledCommentHandler';
import {
  CONTRACT_CADENCE_REPLENISHMENT_JOB_NAME,
  replenishContractCadenceServicePeriodsSweep,
} from './handlers/replenishContractCadenceServicePeriodsHandler';
import {
  ALGAPAY_SYNC_JOB,
  algapaySyncHandler,
  type AlgaPaySyncJobData,
} from './handlers/algapaySyncHandler';

/**
 * Options for registering handlers
 */
export interface RegisterHandlersOptions {
  /** Job service instance (required for some handlers) */
  jobService?: JobService;
  /** Storage service instance (required for some handlers) */
  storageService?: StorageService;
  /** Whether to include enterprise-only handlers */
  includeEnterprise?: boolean;
  /** Force re-registration of already registered handlers */
  force?: boolean;
}

/**
 * Register all standard job handlers with the JobHandlerRegistry
 *
 * This function should be called at application/worker startup to populate
 * the registry with all available job handlers. It can be used by:
 * - The main Next.js server during initialization
 * - The Temporal worker during startup
 *
 * @param options Configuration options
 */
export async function registerAllJobHandlers(
  options: RegisterHandlersOptions = {}
): Promise<void> {
  const {
    jobService,
    storageService,
    includeEnterprise = process.env.EDITION === 'enterprise'
      || process.env.EDITION === 'ee'
      || process.env.NEXT_PUBLIC_EDITION === 'enterprise',
    force = false,
  } = options;

  logger.info('Registering all job handlers', { includeEnterprise, force });

  // Create services if not provided
  const resolvedJobService = jobService ?? (await JobService.create());
  const resolvedStorageService = storageService ?? new StorageService();

  const registerOpts = { force };
  JobHandlerRegistry.register<BaseJobData>({
    name: 'recover-comment-publications',
    handler: async (_jobId, data) => reconcileScheduledCommentPublications(false, data.tenantId),
    retry: { maxAttempts: 3 },
  }, registerOpts);

  JobHandlerRegistry.register<PublishScheduledCommentJobData & BaseJobData>({
    name: PUBLISH_SCHEDULED_COMMENT_JOB,
    handler: async (_jobId, data) => publishScheduledCommentHandler(data),
    retry: { maxAttempts: 3 },
  }, registerOpts);

  // ============================================================================
  // BILLING & INVOICE HANDLERS
  // ============================================================================

  // Nightly contract-cadence service-period replenishment. Registered on every
  // boot (independent of whether a schedule already exists) so a restarted
  // process can always execute the durable schedule.
  JobHandlerRegistry.register<BaseJobData>(
    {
      name: CONTRACT_CADENCE_REPLENISHMENT_JOB_NAME,
      handler: async () => {
        await replenishContractCadenceServicePeriodsSweep();
      },
      retry: { maxAttempts: 3 },
      timeoutMs: 1800000, // 30 minutes: one sweep across all tenants
    },
    registerOpts
  );

  // Outbound AlgaPay sync engine (shared CE + EE; no-op when unconfigured or unconnected).
  JobHandlerRegistry.register<AlgaPaySyncJobData & BaseJobData>(
    {
      name: ALGAPAY_SYNC_JOB,
      handler: async (_jobId, data) => {
        await algapaySyncHandler(data);
      },
      retry: { maxAttempts: 1 }, // outbox & cursor replay are self-healing on the next tick
      timeoutMs: 300000, // 5 minutes
    },
    registerOpts
  );

  // Generate invoice handler
  JobHandlerRegistry.register<GenerateInvoiceData & BaseJobData>(
    {
      name: 'generate-invoice',
      handler: async (_jobId, data) => {
        await generateInvoiceHandler(data);
      },
      retry: { maxAttempts: 3 },
      timeoutMs: 300000, // 5 minutes
    },
    registerOpts
  );

  JobHandlerRegistry.register<ProjectDateReadinessJobData & BaseJobData>(
    {
      name: PROJECT_DATE_READINESS_JOB,
      handler: async (_jobId, data) => {
        await projectDateReadinessHandler(data);
      },
      retry: { maxAttempts: 3 },
      timeoutMs: 300000,
    },
    registerOpts
  );

  // Invoice ZIP handler
  const invoiceZipHandler = new InvoiceZipJobHandler(resolvedJobService, resolvedStorageService);
  JobHandlerRegistry.register<InvoiceZipJobData & BaseJobData>(
    {
      name: 'invoice_zip',
      handler: async (jobId, data) => {
        await invoiceZipHandler.handleInvoiceZipJob(jobId, data);
      },
      retry: { maxAttempts: 3 },
      timeoutMs: 600000, // 10 minutes
    },
    registerOpts
  );

  // Invoice email handler
  JobHandlerRegistry.register<InvoiceEmailJobData & BaseJobData>(
    {
      name: 'invoice_email',
      handler: async (jobId, data) => {
        if (!data || typeof data !== 'object') {
          logger.error(`Invalid job data received for invoice_email job ${jobId}`);
          return;
        }
        await InvoiceEmailHandler.handle(jobId, data);
      },
      retry: { maxAttempts: 3 },
    },
    registerOpts
  );

  // ============================================================================
  // CREDIT HANDLERS
  // ============================================================================

  // Expired credits handler
  JobHandlerRegistry.register<ExpiredCreditsJobData & BaseJobData>(
    {
      name: 'expired-credits',
      handler: async (_jobId, data) => {
        await expiredCreditsHandler(data);
      },
      retry: { maxAttempts: 3 },
    },
    registerOpts
  );

  // Expiring credits notification handler
  JobHandlerRegistry.register<ExpiringCreditsNotificationJobData & BaseJobData>(
    {
      name: 'expiring-credits-notification',
      handler: async (_jobId, data) => {
        await expiringCreditsNotificationHandler(data);
      },
      retry: { maxAttempts: 3 },
    },
    registerOpts
  );

  // Prepaid balance alert scan handler (daily 09:00 UTC low-balance scan;
  // server-free: publishes PREPAID_BALANCE_ALERT_SCAN_REQUESTED)
  JobHandlerRegistry.register<PrepaidBalanceAlertScanJobData & BaseJobData>(
    {
      name: PREPAID_BALANCE_ALERT_SCAN_JOB,
      handler: async (_jobId, data) => {
        await prepaidBalanceAlertScanHandler(data);
      },
      retry: { maxAttempts: 3 },
    },
    registerOpts
  );

  // Expired hour blocks handler
  JobHandlerRegistry.register<ExpiredHourBlocksJobData & BaseJobData>(
    {
      name: 'expired-hour-blocks',
      handler: async (_jobId, data) => {
        await expiredHourBlocksHandler(data);
      },
      retry: { maxAttempts: 3 },
    },
    registerOpts
  );

  // Expiring hour blocks notification handler
  JobHandlerRegistry.register<ExpiringHourBlocksNotificationJobData & BaseJobData>(
    {
      name: 'expiring-hour-blocks-notification',
      handler: async (_jobId, data) => {
        await expiringHourBlocksNotificationHandler(data);
      },
      retry: { maxAttempts: 3 },
    },
    registerOpts
  );

  JobHandlerRegistry.register<ExpireQuotesJobData & BaseJobData>(
    {
      name: 'expire-quotes',
      handler: async (_jobId, data) => {
        await expireQuotesHandler(data);
      },
      retry: { maxAttempts: 3 },
    },
    registerOpts
  );

  JobHandlerRegistry.register<FinalizeLinkAcceptedQuoteJobData & BaseJobData>(
    {
      name: FINALIZE_LINK_ACCEPTED_QUOTE_JOB,
      handler: async (_jobId, data) => {
        await finalizeLinkAcceptedQuoteHandler(data);
      },
      retry: { maxAttempts: 3 },
      timeoutMs: 300000, // PDF render + SMTP
    },
    registerOpts
  );

  JobHandlerRegistry.register<StoreCheckoutAcceptanceReceiptJobData & BaseJobData>(
    {
      name: STORE_CHECKOUT_ACCEPTANCE_RECEIPT_JOB,
      handler: async (_jobId, data) => {
        await storeCheckoutAcceptanceReceiptHandler(data);
      },
      retry: { maxAttempts: 3 },
      timeoutMs: 300000, // PDF render
    },
    registerOpts
  );

  JobHandlerRegistry.register<QuoteDecisionMspNotificationJobData & BaseJobData>(
    {
      name: QUOTE_DECISION_MSP_NOTIFICATION_JOB,
      handler: async (_jobId, data) => {
        await quoteDecisionMspNotificationHandler(data);
      },
      retry: { maxAttempts: 3 },
    },
    registerOpts
  );

  JobHandlerRegistry.register<OpportunityDisciplineJobData & BaseJobData>(
    {
      name: 'opportunity-discipline',
      handler: async (_jobId, data) => opportunityDisciplineHandler(data),
      retry: { maxAttempts: 3 },
    },
    registerOpts
  );

  JobHandlerRegistry.register<OpportunityWeeklyDigestJobData & BaseJobData>(
    {
      name: 'opportunity-weekly-digest',
      handler: async (_jobId, data) => opportunityWeeklyDigestHandler(data),
      retry: { maxAttempts: 3 },
    },
    registerOpts
  );

  JobHandlerRegistry.register<OpportunityGeneratorsJobData & BaseJobData>(
    {
      name: 'opportunity-generators',
      handler: async (_jobId, data) => opportunityGeneratorsHandler(data),
      retry: { maxAttempts: 3 },
    },
    registerOpts
  );

  // One send of one report schedule. maxAttempts 1 on purpose: the handler
  // records its own failure on the schedule (and auto-pauses past the
  // threshold), so a runner retry would re-render and re-mail an already
  // delivered report rather than fix anything.
  JobHandlerRegistry.register<ReportScheduleSendJobData & BaseJobData>(
    {
      name: 'report-schedule-send',
      handler: async (_jobId, data) => {
        await reportScheduleSendHandler(data);
      },
      retry: { maxAttempts: 1 },
      timeoutMs: 300000, // PDF render + SMTP
    },
    registerOpts
  );


  // ============================================================================
  // ASSET & IMPORT HANDLERS
  // ============================================================================

  // Asset import handler
  JobHandlerRegistry.register<AssetImportJobData & BaseJobData>(
    {
      name: 'asset_import',
      handler: async (jobId, data) => {
        // The asset import handler expects a Job object, so we wrap it
        await handleAssetImportJob({ id: jobId, data } as Job<AssetImportJobData>);
      },
      retry: { maxAttempts: 3 },
      timeoutMs: 600000, // 10 minutes for large imports
    },
    registerOpts
  );

  // AMP migration preparation: convert, validate and store a job's package.
  // The CPU-bound half runs in a worker thread inside this handler, so a
  // pg-boss host keeps answering health checks while it works. Retries are
  // safe: an already-prepared job is a no-op and a crashed one restarts from
  // its stored source files.
  JobHandlerRegistry.register<MigrationPrepareJobData & BaseJobData>(
    {
      name: MIGRATION_PREPARE_JOB,
      handler: async (jobId, data) => {
        await handleMigrationPrepareJob(jobId, data);
      },
      retry: { maxAttempts: 3 },
      timeoutMs: 4 * 60 * 60 * 1000, // conversion of the largest allowed source, with room
    },
    registerOpts
  );

  // AMP migration pull: copying a source system's records into the job's
  // source files. In Community there is no Temporal worker, so pg-boss runs it
  // inside this process; the work is streamed and I/O-bound, which is the only
  // protection that gives (NFR3). Retries are safe and are how a pull resumes:
  // it continues from its checkpoint and never re-stores a part.
  JobHandlerRegistry.register<MigrationPullJobData & BaseJobData>(
    {
      name: MIGRATION_PULL_JOB,
      handler: async (jobId, data) => {
        await handleMigrationPullJob(jobId, data);
      },
      retry: { maxAttempts: 3 },
      // A pull has no total limit of its own (FR25); the idle timeout inside
      // the handler is what ends one that has stopped making progress. This is
      // the host's own ceiling, generous enough for a large account.
      timeoutMs: 12 * 60 * 60 * 1000,
    },
    registerOpts
  );
  // In Community this process is the pull runner, so it is the one whose
  // outbound address the Connect tab must show (FR34). In Enterprise the
  // Temporal worker reports its own and this never runs, because the server
  // never executes the pull there.
  if (!includeEnterprise) {
    startPullRunnerAddressReporting({ runnerKind: 'server' });
  }

  // AMP migration apply handler. Retries are safe by construction: the
  // identity ledger skips every record already applied under its source key.
  JobHandlerRegistry.register<MigrationApplyJobData & BaseJobData>(
    {
      name: 'migration_apply',
      handler: async (jobId, data) => {
        await handleMigrationApplyJob({ id: jobId, data } as any);
      },
      retry: { maxAttempts: 3 },
      // Community pg-boss expiry. The largest CSV import a screen may start takes about an hour.
      timeoutMs: 4 * 60 * 60 * 1000,
      workflowExecutionTimeoutMs: 13 * 60 * 60 * 1000, // three four-hour activities plus retry backoff
    },
    registerOpts
  );

  // Self-serve tenant data export. Community runs it here, under pg-boss;
  // Enterprise runs the same handler in the Temporal worker and reads only the
  // budgets below. Not retried by pg-boss: a failed attempt has recorded its
  // reason and freed the per-tenant slot, and a server that died under an
  // export is reported to the admin, who runs it again.
  JobHandlerRegistry.register<TenantExportJobData & BaseJobData>(
    {
      name: TENANT_EXPORT_JOB_NAME,
      handler: async (jobId, data) => {
        // Registers the renderer of the invoices that have no stored PDF.
        await import('@alga-psa/billing/services/invoicePdfExportRenderer');
        await handleTenantExportJob({ id: jobId, data } as any);
      },
      retry: { maxAttempts: 1 },
      timeoutMs: 2 * 60 * 60 * 1000, // a whole book of business with files
      workflowExecutionTimeoutMs: 7 * 60 * 60 * 1000, // three two-hour activities plus retry backoff
      concurrency: 3, // a list export must not wait for a whole workspace to be written
    },
    registerOpts
  );

  // The invoice PDFs an export in the Temporal worker lacks: the worker has no
  // browser. Community never requests it, as its export runs in this process.
  JobHandlerRegistry.register<TenantExportInvoicePdfJobData>(
    {
      name: TENANT_EXPORT_INVOICE_PDFS_JOB,
      handler: async (_jobId, data) => {
        await tenantExportInvoicePdfHandler(data);
      },
      retry: { maxAttempts: 1 },
    },
    registerOpts
  );

  // KB article import handler — parses staged markdown/HTML off the web
  // request. Retries are safe: kb_import_files rows are consumed only while
  // they are still 'pending'.
  JobHandlerRegistry.register<KbArticleImportJobData & BaseJobData>(
    {
      name: KB_ARTICLE_IMPORT_JOB,
      handler: async (jobId, data) => {
        await kbArticleImportHandler(jobId, data);
      },
      retry: { maxAttempts: 2 },
      timeoutMs: 600000, // 10 minutes for large imports
    },
    registerOpts
  );

  JobHandlerRegistry.register<GenerateDocumentPreviewsJobData & BaseJobData>(
    {
      name: GENERATE_DOCUMENT_PREVIEWS_JOB,
      handler: async (_jobId, data) => {
        await generateDocumentPreviewsHandler(data);
      },
      retry: { maxAttempts: 3 },
      timeoutMs: 300000,
    },
    registerOpts
  );

  // ============================================================================
  // USAGE & RECONCILIATION HANDLERS
  // ============================================================================

  JobHandlerRegistry.register<SearchVisibleUserReindexJobData & BaseJobData>(
    {
      name: SEARCH_VISIBLE_USER_REINDEX_JOB_NAME,
      handler: async (_jobId, data) => {
        await searchVisibleUserReindexHandler(data);
      },
      retry: { maxAttempts: 3 },
      timeoutMs: 300000,
    },
    registerOpts
  );

  JobHandlerRegistry.register<SearchClientScopeReindexJobData & BaseJobData>(
    {
      name: SEARCH_CLIENT_SCOPE_REINDEX_JOB_NAME,
      handler: async (_jobId, data) => {
        await searchClientScopeReindexHandler(data);
      },
      retry: { maxAttempts: 3 },
      timeoutMs: 600000,
    },
    registerOpts
  );

  JobHandlerRegistry.register<SearchReconcileJobData & BaseJobData>(
    {
      name: SEARCH_RECONCILE_JOB_NAME,
      handler: async (_jobId, data) => {
        await searchReconcileHandler(data);
      },
      retry: { maxAttempts: 3 },
      timeoutMs: 600000,
    },
    registerOpts
  );

  // Reconcile bucket usage handler
  JobHandlerRegistry.register<ReconcileBucketUsageJobData & BaseJobData>(
    {
      name: 'reconcile-bucket-usage',
      handler: async (jobId, data) => {
        await handleReconcileBucketUsage({ id: jobId, data } as Job<ReconcileBucketUsageJobData>);
      },
      retry: { maxAttempts: 3 },
    },
    registerOpts
  );

  // Reconcile hour-block allocation handler
  JobHandlerRegistry.register<ReconcileHourBlockAllocationsJobData & BaseJobData>(
    {
      name: 'reconcile-hour-block-allocations',
      handler: async (jobId, data) => {
        await handleReconcileHourBlockAllocations({ id: jobId, data } as Job<ReconcileHourBlockAllocationsJobData>);
      },
      retry: { maxAttempts: 3 },
    },
    registerOpts
  );

  const dateTriggerLauncher = configureEditionDateTriggerWorkflowLauncher(includeEnterprise);
  const runDateTriggerScan = dateTriggerLauncher ? createDateTriggerScanHandler(dateTriggerLauncher) : dateTriggerScanHandler;
  JobHandlerRegistry.register<DateTriggerScanJobData & BaseJobData>({ name: 'date-trigger-scan', handler: async (_jobId, data) => { await runDateTriggerScan(data); }, retry: { maxAttempts: 3 } }, registerOpts);

  JobHandlerRegistry.register<GenerateRecurringTicketsJobData & BaseJobData>(
    {
      name: GENERATE_RECURRING_TICKETS_JOB,
      handler: async (_jobId, data) => { await generateRecurringTicketsHandler(data); },
      retry: { maxAttempts: 3 },
    },
    registerOpts
  );

  JobHandlerRegistry.register<RenewalQueueProcessorJobData & BaseJobData>(
    {
      name: 'process-renewal-queue',
      handler: async (_jobId, data) => {
        await processRenewalQueueHandler(data);
      },
      retry: { maxAttempts: 3 },
    },
    registerOpts
  );

  // Auto-close stale tickets per board auto-close rules
  JobHandlerRegistry.register<AutoCloseTicketsJobData & BaseJobData>(
    {
      name: 'auto-close-tickets',
      handler: async (_jobId, data) => {
        await autoCloseTicketsHandler(data);
      },
      retry: { maxAttempts: 2 },
      timeoutMs: 600000,
    },
    registerOpts
  );

  // ============================================================================
  // CLEANUP HANDLERS
  // ============================================================================

  // Cleanup temporary workflow forms handler
  JobHandlerRegistry.register<{ tenantId: string } & BaseJobData>(
    {
      name: 'cleanup-temporary-workflow-forms',
      handler: async () => {
        await cleanupTemporaryFormsJob();
      },
      retry: { maxAttempts: 2 },
    },
    registerOpts
  );

  // ============================================================================
  // EXTENSION SCHEDULED TASKS (EE)
  // ============================================================================

  if (includeEnterprise) {
    // Accounting sync cycle (QBO closed-loop sync; cheap no-op for unconnected tenants)
    JobHandlerRegistry.register<AccountingSyncCycleJobData & BaseJobData>(
      {
        name: 'accounting-sync-cycle',
        handler: async (_jobId, data) => {
          await accountingSyncCycleHandler(data);
        },
        retry: { maxAttempts: 1 }, // cycles are self-healing on the next tick
        timeoutMs: 600000, // 10 minutes
      },
      registerOpts
    );

    // Hudu daily auto-sync (import unmatched + refresh; no-op unless connected &
    // settings.autoSync.enabled). Converged per-tenant by scheduleHuduAutoSyncJob.
    JobHandlerRegistry.register<HuduAutoSyncJobData & BaseJobData>(
      {
        name: HUDU_AUTO_SYNC_JOB,
        handler: async (_jobId, data) => {
          await huduAutoSyncHandler(data);
        },
        retry: { maxAttempts: 2 },
        timeoutMs: 600000, // 10 minutes
      },
      registerOpts
    );

    // Marketplace reader ingestion (EE-only, dark posture: no recurring schedule;
    // runs only when explicitly invoked for a configured connection & source).
    JobHandlerRegistry.register<MarketplaceReaderIngestJobData & BaseJobData>(
      {
        name: MARKETPLACE_READER_INGEST_JOB,
        handler: async (jobId, data) => {
          await marketplaceReaderIngestHandler(jobId, data);
        },
        retry: { maxAttempts: 1 }, // runner owns bounded retryable backoff & checkpoint resume
        timeoutMs: 600000, // 10 minutes
      },
      registerOpts
    );

    // Register the EE marketplace spreadsheet applier for pg-boss/server-side
    // migration apply runs without statically pulling ee/server/src into @alga-psa/jobs.
    void import('@enterprise/lib/integrations/marketplace/spreadsheetImportWorkerRegistration').catch(
      (error) => {
        logger.warn('Failed to register marketplace spreadsheet applier', { error });
      }
    );

    // Marketplace subscription renewal-window scan (EE-only; runs on the
    // maintenance-fanout:marketplace-renewal-window-scan schedule across tenants
    // with active renewal rules or pending renewal-window occurrences).
    JobHandlerRegistry.register<MarketplaceRenewalWindowScanJobData & BaseJobData>(
      {
        name: MARKETPLACE_RENEWAL_WINDOW_SCAN_JOB,
        handler: async (_jobId, data) => {
          await marketplaceRenewalWindowScanHandler(data);
        },
        retry: { maxAttempts: 1 }, // occurrence persistence & delivery are self-healing on the next tick
        timeoutMs: 300000, // 5 minutes
      },
      registerOpts
    );

    JobHandlerRegistry.register<ExtensionScheduledInvocationJobData & BaseJobData>(
      {
        name: 'extension-scheduled-invocation',
        handler: async (jobId, data) => {
          await extensionScheduledInvocationHandler(jobId, data as any);
        },
        retry: { maxAttempts: 3 },
        timeoutMs: 300000, // 5 minutes
      },
      registerOpts
    );

    JobHandlerRegistry.register<WorkflowScheduledRunJobData & BaseJobData>(
      {
        name: 'workflow-time-trigger-once',
        handler: async (jobId, data) => {
          await workflowOneTimeScheduledRunHandler(jobId, data as any);
        },
        retry: { maxAttempts: 3 },
        timeoutMs: 300000,
      },
      registerOpts
    );

    JobHandlerRegistry.register<WorkflowScheduledRunJobData & BaseJobData>(
      {
        name: 'workflow-time-trigger-recurring',
        handler: async (jobId, data) => {
          await workflowRecurringScheduledRunHandler(jobId, data as any);
        },
        retry: { maxAttempts: 3 },
        timeoutMs: 300000,
      },
      registerOpts
    );
  }

  // ============================================================================
  // CALENDAR INTEGRATION HANDLERS
  // ============================================================================

  // Microsoft calendar webhook renewal handler
  JobHandlerRegistry.register<MicrosoftWebhookRenewalJobData & BaseJobData>(
    {
      name: 'renew-microsoft-calendar-webhooks',
      handler: async (_jobId, data) => {
        await renewMicrosoftCalendarWebhooks(data);
      },
      retry: { maxAttempts: 3 },
    },
    registerOpts
  );

  // Google calendar pubsub verification handler
  JobHandlerRegistry.register<GooglePubSubVerificationJobData & BaseJobData>(
    {
      name: 'verify-google-calendar-pubsub',
      handler: async (_jobId, data) => {
        await verifyGoogleCalendarProvisioning(data);
      },
      retry: { maxAttempts: 3 },
    },
    registerOpts
  );

  if (includeEnterprise) {
    JobHandlerRegistry.register<TeamsMeetingArtifactSubscriptionRenewalJobData & BaseJobData>(
      {
        name: 'renew-teams-meeting-artifact-subscriptions',
        handler: async (_jobId, data) => {
          await renewTeamsMeetingArtifactSubscriptions(data);
        },
        retry: { maxAttempts: 3 },
      },
      registerOpts
    );

    JobHandlerRegistry.register<TeamsMeetingArtifactNotificationJobData & BaseJobData>(
      {
        name: 'process-teams-meeting-artifact-notification',
        handler: async (_jobId, data) => {
          await processTeamsMeetingArtifactNotification(data);
        },
        retry: { maxAttempts: 3 },
      },
      registerOpts
    );

    JobHandlerRegistry.register<TelephonyCallSubscriptionRenewalJobData & BaseJobData>(
      {
        name: 'renew-telephony-call-subscriptions',
        handler: async (_jobId, data) => {
          await renewTelephonyCallSubscriptions(data);
        },
        retry: { maxAttempts: 3 },
      },
      registerOpts
    );

    JobHandlerRegistry.register<TelephonyCallNotificationJobData & BaseJobData>(
      {
        name: 'process-telephony-call-notification',
        handler: async (_jobId, data) => {
          await processTelephonyCallNotification(data);
        },
        retry: { maxAttempts: 3 },
      },
      registerOpts
    );

    JobHandlerRegistry.register<TelephonyCanonicalCallJobData & BaseJobData>(
      {
        name: 'process-telephony-canonical-call',
        handler: async (_jobId, data) => {
          await processTelephonyCanonicalCall(data);
        },
        retry: { maxAttempts: 3 },
      },
      registerOpts
    );

    JobHandlerRegistry.register<TelephonyCallArtifactSweepJobData & BaseJobData>(
      {
        name: TELEPHONY_CALL_ARTIFACT_SWEEP_JOB,
        handler: async (_jobId, data) => {
          await telephonyCallArtifactSweepHandler(data);
        },
        retry: { maxAttempts: 2 },
      },
      registerOpts
    );

    JobHandlerRegistry.register<ZoomPhoneEventJobData & BaseJobData>(
      {
        name: ZOOM_PHONE_EVENT_JOB,
        handler: async (_jobId, data) => {
          await processZoomPhoneEvent(data);
        },
        retry: { maxAttempts: 3 },
      },
      registerOpts
    );

    // The automatic ticket a technician's claim deferred: created here if they
    // never finished the quick call form, so no call ends without a ticket.
    JobHandlerRegistry.register<TelephonyDeferredAutoTicketJobData & BaseJobData>(
      {
        name: TELEPHONY_DEFERRED_AUTO_TICKET_JOB,
        handler: async (_jobId, data) => {
          await recheckDeferredAutoTickets(data);
        },
        retry: { maxAttempts: 2 },
      },
      registerOpts
    );

    // 3CX Call Control events (ring/connect/end) forwarded by the Temporal
    // worker's socket consumer; the incoming-call card is the only consumer.
    JobHandlerRegistry.register<ThreecxCallEventJobData & BaseJobData>(
      {
        name: THREECX_CALL_EVENT_JOB,
        handler: async (_jobId, data) => {
          await processThreecxCallEvent(data);
        },
        retry: { maxAttempts: 1 },
      },
      registerOpts
    );

    // Yeastar Webhook Event Push: ring-time card events (30011) and the daily
    // extension-map refresh the webhook asks for when the map goes stale.
    JobHandlerRegistry.register<YeastarCallEventJobData & BaseJobData>(
      {
        name: YEASTAR_CALL_EVENT_JOB,
        handler: async (_jobId, data) => {
          await processYeastarCallEvent(data);
        },
        retry: { maxAttempts: 1 },
      },
      registerOpts
    );

    JobHandlerRegistry.register<YeastarExtensionRefreshJobData & BaseJobData>(
      {
        name: YEASTAR_EXTENSION_REFRESH_JOB,
        handler: async (_jobId, data) => {
          await refreshYeastarExtensions(data);
        },
        retry: { maxAttempts: 2 },
      },
      registerOpts
    );

    JobHandlerRegistry.register<ThreecxChatJobData & BaseJobData>(
      {
        name: THREECX_CHAT_JOB,
        handler: async (_jobId, data) => {
          await processThreecxChat(data);
        },
        retry: { maxAttempts: 3 },
      },
      registerOpts
    );

    JobHandlerRegistry.register<ThreecxPhonebookContactJobData & BaseJobData>(
      {
        name: THREECX_PHONEBOOK_CONTACT_JOB,
        handler: async (_jobId, data) => {
          await syncThreecxPhonebookContactHandler(data);
        },
        retry: { maxAttempts: 3 },
      },
      registerOpts
    );

    JobHandlerRegistry.register<TeamsMeetingCleanupJobData & BaseJobData>(
      {
        name: TEAMS_MEETING_CLEANUP_JOB,
        handler: async (_jobId, data) => {
          await teamsMeetingCleanupHandler(data);
        },
        retry: {
          maxAttempts: 5,
          backoffCoefficient: 2,
          initialIntervalMs: 5_000,
          maxIntervalMs: 300_000,
        },
      },
      registerOpts
    );

    JobHandlerRegistry.register<TeamsMeetingSweepJobData & BaseJobData>(
      {
        name: TEAMS_MEETING_SWEEP_JOB,
        handler: async (_jobId, data) => {
          await teamsMeetingSweepHandler(data);
        },
        retry: { maxAttempts: 2 },
      },
      registerOpts
    );
  }

  // Google Gmail watch renewal handler
  JobHandlerRegistry.register<GoogleGmailWatchRenewalJobData & BaseJobData>(
    {
      name: 'renew-google-gmail-watch',
      handler: async (_jobId, data) => {
        await renewGoogleGmailWatchSubscriptions(data);
      },
      retry: { maxAttempts: 3 },
    },
    registerOpts
  );

  // ============================================================================
  // SLA HANDLERS (CE only — EE uses Temporal workflows)
  // ============================================================================

  if (!includeEnterprise) {
    // SLA timer handler - checks SLA thresholds and sends notifications
    JobHandlerRegistry.register<SlaTimerJobData & BaseJobData>(
      {
        name: 'sla-timer',
        handler: async (_jobId, data) => {
          await slaTimerHandler(data);
        },
        retry: { maxAttempts: 2 },
        timeoutMs: 300000, // 5 minutes
      },
      registerOpts
    );

    // CE maintenance fan-out: the global `maintenance-fanout:<jobName>` pg-boss
    // schedules (convergeCeMaintenanceSchedules) all deliver to this handler. EE
    // runs the same fan-out from its Temporal schedules and must not register it.
    JobHandlerRegistry.register<BaseJobData & { jobName: string }>(
      {
        name: MAINTENANCE_FANOUT_JOB,
        handler: async (_jobId, data) => {
          await prepareMaintenanceRegistry();
          await runMaintenanceJobExclusive(String(data.jobName));
        },
        retry: { maxAttempts: 3 },
        timeoutMs: 3_600_000, // 1 hour, matches the schedules' expireInSeconds
      },
      registerOpts
    );
  }

  // ============================================================================
  // INBOUND EMAIL RECOVERY (per-tenant durable sweep/backfill/mirror)
  // ============================================================================

  JobHandlerRegistry.register<InboundEmailRecoveryJobData & BaseJobData>(
    {
      name: INBOUND_EMAIL_RECOVERY_JOB,
      handler: async (_jobId, data) => {
        await inboundEmailRecoveryHandler(data as any);
      },
      retry: { maxAttempts: 3 },
      timeoutMs: 300000, // 5 minutes
    },
    registerOpts
  );

  // ============================================================================
  // ENTERPRISE-ONLY HANDLERS
  // ============================================================================

  if (includeEnterprise) {
    // Salesbuildr sync runs natively in the Temporal worker. This entry only
    // gives its workflow room for the activity's two attempts; the web app must
    // never do the work, so a runner that calls the handler here is told so.
    JobHandlerRegistry.register<BaseJobData>(
      {
        name: 'salesbuildr-sync',
        handler: async () => {
          throw new Error('salesbuildr-sync runs in the Temporal worker; this server uses a job runner that cannot execute it');
        },
        retry: { maxAttempts: 1 },
        workflowExecutionTimeoutMs: 65 * 60 * 1000,
      },
      registerOpts
    );
    JobHandlerRegistry.register<SalesbuildrApplyJobData>(
      {
        name: SALESBUILDR_APPLY_JOB,
        handler: async (_jobId, data) => {
          await salesbuildrApplyHandler(data);
        },
        // A record that failed is offered again by the next sync.
        retry: { maxAttempts: 1 },
      },
      registerOpts
    );

    JobHandlerRegistry.register<WorkflowQuotaResumeScanJobData & BaseJobData>(
      {
        name: 'workflow-quota-resume-scan',
        handler: async (_jobId, data) => {
          await workflowQuotaResumeScanHandler(data);
        },
        retry: { maxAttempts: 2 },
        timeoutMs: 120000,
      },
      registerOpts
    );
    // Cleanup AI session keys handler (EE only)
    JobHandlerRegistry.register<CleanupAiSessionKeysJobData & BaseJobData>(
      {
        name: 'cleanup-ai-session-keys',
        handler: async () => {
          await cleanupAiSessionKeysHandler();
        },
        retry: { maxAttempts: 2 },
      },
      registerOpts
    );
  }

  // ============================================================================
  // RMM POLLING HANDLERS
  // ============================================================================
  // Per-integration recurring jobs managed by reconcileRmmPollingSchedules()
  // (see rmmAlertPollingHandlers.ts for how RMM polling rides the job runner).

  JobHandlerRegistry.register<RmmAlertReconciliationJobData & BaseJobData>(
    {
      name: RMM_ALERT_RECONCILIATION_JOB,
      handler: async (jobId, data) => {
        await rmmAlertReconciliationHandler(jobId, data);
      },
      retry: { maxAttempts: 3 },
      timeoutMs: 600000,
    },
    registerOpts
  );

  JobHandlerRegistry.register<RmmDeviceSyncJobData & BaseJobData>(
    {
      name: RMM_DEVICE_SYNC_JOB,
      handler: async (jobId, data) => {
        await rmmDeviceSyncHandler(jobId, data);
      },
      retry: { maxAttempts: 3 },
      // A device sync walks the provider's whole device list; give it more
      // room than an alert poll, which only reads recent alerts.
      timeoutMs: 1800000,
    },
    registerOpts
  );

  // One job for every whole-fleet inventory sync kind (software, patches),
  // scheduled on demand by the Fleet Compliance trigger actions.
  JobHandlerRegistry.register<RmmInventorySyncJobData & BaseJobData>(
    {
      name: RMM_INVENTORY_SYNC_JOB,
      handler: async (jobId, data) => {
        await rmmInventorySyncHandler(jobId, data);
      },
      // The walk is idempotent (upserts), so one retry is worth the lost provider traffic.
      retry: { maxAttempts: 2 },
      timeoutMs: 1800000,
    },
    registerOpts
  );

  JobHandlerRegistry.register<HuntressIncidentPollJobData & BaseJobData>(
    {
      name: HUNTRESS_INCIDENT_POLL_JOB,
      handler: async (jobId, data) => {
        await huntressIncidentPollHandler(jobId, data);
      },
      retry: { maxAttempts: 3 },
      timeoutMs: 600000,
    },
    registerOpts
  );

  // ============================================================================
  // MARKETING HANDLERS
  // ============================================================================
  // Each handler self-gates on the `marketing-module` feature flag and no-ops
  // when the module is off for the tenant.

  JobHandlerRegistry.register<MarketingJobData & BaseJobData>(
    {
      name: MARKETING_FLIP_DUE_POSTS_JOB,
      handler: async (_jobId, data) => {
        await marketingFlipDuePostsHandler(data);
      },
      retry: { maxAttempts: 3 },
    },
    registerOpts
  );

  JobHandlerRegistry.register<MarketingJobData & BaseJobData>(
    {
      name: MARKETING_EXPIRE_STALE_TARGETS_JOB,
      handler: async (_jobId, data) => {
        await marketingExpireStaleTargetsHandler(data);
      },
      retry: { maxAttempts: 3 },
    },
    registerOpts
  );

  JobHandlerRegistry.register<MarketingJobData & BaseJobData>(
    {
      name: MARKETING_SEND_SEQUENCE_STEPS_JOB,
      handler: async (_jobId, data) => {
        await marketingSendSequenceStepsHandler(data);
      },
      retry: { maxAttempts: 3 },
      timeoutMs: 300000, // 5 minutes
    },
    registerOpts
  );

  // CM L6b: declare the co-managed SLA observation job as data. It is capability-gated in the fan-out,
  // so a plain PSA tenant is filtered out before any tenant SQL. Best-effort: absent, nothing is scheduled.
  // Runs after every worker registration: its import graph is large and must not delay them.
  try {
    (await import('./capabilityJobFilter')).wireJobCapabilityFilter();
    (await import('./handlers/coManagedSlaObservationJob')).defineCoManagedSlaObservationJob();
  } catch (error) {
    logger.error('Failed to define the co-managed SLA observation job', { error });
  }

  // Mark registry as initialized
  JobHandlerRegistry.markInitialized();

  logger.info('All job handlers registered', {
    stats: JobHandlerRegistry.getStats(),
  });
}

/**
 * Get a list of all available job handler names
 * Useful for documentation and validation
 */
export function getAvailableJobHandlers(): string[] {
  return [
    // Billing & Invoice
    'generate-invoice',
    'invoice_zip',
    'invoice_email',
    ALGAPAY_SYNC_JOB,
    FINALIZE_LINK_ACCEPTED_QUOTE_JOB,
    STORE_CHECKOUT_ACCEPTANCE_RECEIPT_JOB,
    QUOTE_DECISION_MSP_NOTIFICATION_JOB,
    PROJECT_DATE_READINESS_JOB,
    // Credits
    'expired-credits',
    'expiring-credits-notification',
    PREPAID_BALANCE_ALERT_SCAN_JOB,
    'expired-hour-blocks',
    'expiring-hour-blocks-notification',
    'opportunity-discipline',
    'opportunity-weekly-digest',
    'opportunity-generators',
    // Assets & Import
    'asset_import',
    GENERATE_DOCUMENT_PREVIEWS_JOB,
    KB_ARTICLE_IMPORT_JOB,
    TENANT_EXPORT_INVOICE_PDFS_JOB,
    // Usage & Reconciliation
    SEARCH_VISIBLE_USER_REINDEX_JOB_NAME,
    SEARCH_CLIENT_SCOPE_REINDEX_JOB_NAME,
    SEARCH_RECONCILE_JOB_NAME,
    'reconcile-bucket-usage',
    'reconcile-hour-block-allocations',
    'process-renewal-queue',
    // Marketing
    MARKETING_FLIP_DUE_POSTS_JOB,
    MARKETING_EXPIRE_STALE_TARGETS_JOB,
    MARKETING_SEND_SEQUENCE_STEPS_JOB,
    // Cleanup
    'cleanup-temporary-workflow-forms',
    // Calendar
    'renew-microsoft-calendar-webhooks',
    'verify-google-calendar-pubsub',
    'renew-google-gmail-watch',
    ...(
      process.env.EDITION === 'enterprise'
      || process.env.EDITION === 'ee'
      || process.env.NEXT_PUBLIC_EDITION === 'enterprise'
        ? ['renew-teams-meeting-artifact-subscriptions', 'process-teams-meeting-artifact-notification', 'renew-telephony-call-subscriptions', 'process-telephony-call-notification', 'process-telephony-canonical-call', TELEPHONY_CALL_ARTIFACT_SWEEP_JOB, ZOOM_PHONE_EVENT_JOB, TELEPHONY_DEFERRED_AUTO_TICKET_JOB, THREECX_CALL_EVENT_JOB, THREECX_CHAT_JOB, THREECX_PHONEBOOK_CONTACT_JOB, YEASTAR_CALL_EVENT_JOB, YEASTAR_EXTENSION_REFRESH_JOB]
        : []
    ),
    // SLA
    'sla-timer',
    // Enterprise-only
    ...(
      process.env.EDITION === 'enterprise'
      || process.env.EDITION === 'ee'
      || process.env.NEXT_PUBLIC_EDITION === 'enterprise'
        ? ['cleanup-ai-session-keys', 'workflow-quota-resume-scan', 'accounting-sync-cycle', MARKETPLACE_READER_INGEST_JOB, MARKETPLACE_RENEWAL_WINDOW_SCAN_JOB]
        : []
    ),
  ];
}
