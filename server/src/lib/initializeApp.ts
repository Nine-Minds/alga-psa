import { isEnterprise } from './features';
import { initializeEventBus, cleanupEventBus } from './eventBus/initialize';
import { logger, registerFeatureFlagChecker, registerJobEnqueuer, registerScheduledJobEnqueuer, registerScheduledJobCanceler } from '@alga-psa/core';
import { validateEnv } from 'server/src/config/envConfig';
import { validateRequiredConfiguration, validateDatabaseConnectivity, validateSecretUniqueness } from 'server/src/config/criticalEnvValidation';
import { config } from 'dotenv';
import { tenantDb } from '@alga-psa/db';
import { InvoiceZipJobHandler } from 'server/src/lib/jobs/handlers/invoiceZipHandler';
import type { InvoiceZipJobData } from 'server/src/lib/jobs/handlers/invoiceZipHandler';
import { initializeJobRunner, stopJobRunner } from 'server/src/lib/jobs/initializeJobRunner';
import { registerContractCadenceReplenishmentSchedule } from 'server/src/lib/jobs/scheduleContractCadenceReplenishment';
import { getConnection } from 'server/src/lib/db/db';
import { isHeldForTenantImport, TenantImportActiveError } from '@alga-psa/jobs/lib/migrations/tenantHold';
import { initializeScheduler } from 'server/src/lib/jobs';
import { validateEmailConfiguration, logEmailConfigWarnings } from './validation/emailConfigValidation';
import { initializeNotificationAccumulator, shutdownNotificationAccumulator } from './eventBus/subscribers/ticketEmailSubscriber';
import { DelayedEmailQueue, TenantEmailService, StaticTemplateProcessor, EmailProviderManager, sendPasswordResetEmail, getSystemEmailService, isSystemEmailConfigured, resolveSystemEmailState, markSystemEmailIntentWarned } from '@alga-psa/email';
import { buildTenantPortalUrl } from '@alga-psa/tenancy/server';
import { TokenBucketRateLimiter, type BucketConfig } from '@alga-psa/core/rateLimit';
import { EventEmailRetryQueue } from './notifications/EventEmailRetryQueue';
import { registerAuthEmailProvider } from '@alga-psa/auth';
import { registerWorkflowInvoiceTaxCalculator } from '@alga-psa/shared/workflow/runtime/registries/workflowInvoiceTaxRegistry';
import { broadcastNotification, runPostCreationHooks } from '@alga-psa/notifications';
import { onQuoteSent } from '@alga-psa/opportunities/lib/quoteLifecycleHooks';
import { registerWorkflowQuotePublication, registerWorkflowInAppNotificationDispatcher } from '@alga-psa/shared/workflow/runtime';
import { registerWorkflowDocumentPreviewGenerator, registerWorkflowEmailProvider } from '@alga-psa/workflows/runtime';
import { registerWorkflowScheduleJobRunner } from '@alga-psa/workflows/lib/jobRunnerProvider';
import { closeAllRedisClients, getSharedRedisClient } from '@alga-psa/core/redis';
import { registerEnterpriseStorageProviders } from './storage/registerEnterpriseStorageProviders';
import { getSecretProviderInstance } from '@alga-psa/core/secrets';
import { apiRateLimitConfigGetter } from './api/rateLimit/apiRateLimitConfigGetter';
import { webhookRateLimitConfigGetter } from './webhooks/rateLimitConfig';
import { inboundWebhookRateLimitConfigGetter } from './inboundWebhooks/rateLimitConfig';
import { bootstrapInboundWebhookActions } from './inboundWebhooks/actions/bootstrap';
import { WebhookDeliveryQueue } from './webhooks/WebhookDeliveryQueue';
import { processWebhookDeliveryJob } from './webhooks/processWebhookDeliveryJob';
import { setupDevelopmentEnvironment } from './developmentEnvironmentSetup';
import { createOrderedShutdown } from './shutdown/orderedShutdown';
import { trackHttpServers } from './shutdown/httpServerDrain';

let isFunctionExecuted = false;

/**
 * The only owner of SIGTERM and SIGINT in the web process. `next start` must be
 * launched with NEXT_MANUAL_SIG_HANDLE set, or Next.js exits before this finishes.
 */
function registerShutdownHandlers(): void {
  if (process.env.NODE_ENV === 'production' && !process.env.NEXT_MANUAL_SIG_HANDLE) {
    logger.warn('NEXT_MANUAL_SIG_HANDLE is not set: Next.js may exit before the ordered shutdown finishes');
  }

  const shutdown = createOrderedShutdown({
    // The local dev supervisor sends SIGKILL 5 s after SIGTERM.
    deadlineMs: 4000,
    stepTimeoutMs: 1000,
    logger,
    exit: (code) => process.exit(code),
    // Redis closes last: requests, queues and the event bus still use it while stopping.
    steps: [
      { name: 'HTTP server', stop: trackHttpServers(), timeoutMs: 1500 },
      { name: 'notification accumulator', stop: shutdownNotificationAccumulator, timeoutMs: 1500 },
      { name: 'rate limiter', stop: () => TokenBucketRateLimiter.getInstance().shutdown() },
      { name: 'delayed email queue', stop: () => DelayedEmailQueue.getInstance().shutdown() },
      { name: 'event email retry queue', stop: () => EventEmailRetryQueue.getInstance().shutdown() },
      { name: 'webhook delivery queue', stop: () => WebhookDeliveryQueue.getInstance().shutdown() },
      { name: 'job runner', stop: stopJobRunner },
      { name: 'event bus', stop: cleanupEventBus },
      { name: 'telemetry', stop: async () => (await import('./telemetry/initialization')).shutdownTelemetry() },
      { name: 'redis clients', stop: closeAllRedisClients },
    ],
  });

  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
  logger.info('Cleanup handlers registered');
}

export async function initializeApp() {
  // Prevent multiple executions
  if (isFunctionExecuted) {
    return;
  }
  isFunctionExecuted = true;

  // Before anything that needs stopping, so a signal during startup is handled too.
  registerShutdownHandlers();

  try {
    // Load environment configuration
    config();

    // Register the server's PostHog-backed feature-flag checker so that
    // packages (@alga-psa/integrations, @alga-psa/clients, etc.) can check
    // feature flags via @alga-psa/core without importing from server.
    const { featureFlags } = await import('./feature-flags/featureFlags');
    registerFeatureFlagChecker((flag, ctx) => featureFlags.evaluate(flag, ctx));

    await bootstrapInboundWebhookActions();
    logger.info('Inbound webhook actions bootstrapped');

    // Register the admin-notification implementation for the inbound
    // auth-failure auto-pause (the shared lifecycle service owns the pause
    // transition but cannot depend on @alga-psa/notifications).
    try {
      const { registerInboundAuthPauseNotifications } = await import(
        '../services/email/inboundAuthPauseNotificationService'
      );
      registerInboundAuthPauseNotifications();
      const { assertInboundAuthPauseNotifierRegistered } = await import(
        '@alga-psa/shared/services/email/inboundAuthPauseNotifier'
      );
      assertInboundAuthPauseNotifierRegistered('server/initializeApp');
      logger.info('Inbound auth-pause notifications registered');
    } catch (error) {
      logger.error('Failed to register inbound auth-pause notifications:', error);
    }

    // SLA integration for the tickets package: the ITIL policy setup a new ITIL board needs, and
    // the cancellation a closed ticket needs. Registered here rather than from an MSP layout, so a
    // server action reaches it without any page having rendered (F122).
    try {
      const { registerSlaIntegration } = await import(
        '@alga-psa/msp-composition/tickets/registerSlaIntegration'
      );
      registerSlaIntegration();
      const { assertSlaIntegrationRegistered } = await import('@alga-psa/tickets/lib/slaIntegrationHooks');
      assertSlaIntegrationRegistered('server/initializeApp');
      logger.info('SLA integration registered');
    } catch (error) {
      logger.error('Failed to register the SLA integration:', error);
    }

    // The comment composer's "log time": the time entry is written on the comment's transaction.
    try {
      const { registerCommentTimeEntryIntegration } = await import(
        '@alga-psa/msp-composition/tickets/registerCommentTimeEntryIntegration'
      );
      registerCommentTimeEntryIntegration();
      const { assertCommentTimeEntryWriterRegistered } = await import('@alga-psa/tickets/lib/commentTimeEntryHooks');
      assertCommentTimeEntryWriterRegistered('server/initializeApp');
    } catch (error) {
      logger.error('Failed to register the comment time entry integration:', error);
    }

    // The one board create, for the callers that cannot import the tickets package: the
    // reference-data board import creates a board through this registration rather than inserting
    // one of its own (F111).
    try {
      const { registerBoardLifecycle } = await import('@alga-psa/tickets/services/registerBoardLifecycle');
      registerBoardLifecycle();
      const { isBoardCreatorRegistered } = await import('@alga-psa/reference-data/lib/boardCreator');
      if (!isBoardCreatorRegistered()) {
        logger.error('Board create is not registered; the reference-data board import will refuse');
      }
      logger.info('Board lifecycle registered');
    } catch (error) {
      logger.error('Failed to register the board lifecycle:', error);
    }

    // Accounting auto-export for vendor bills: inventory opens the bill, billing queues the export,
    // and inventory cannot import billing (billing already depends on it).
    try {
      const { registerVendorBillAutoExporter } = await import('@alga-psa/inventory/lib/vendorBillAutoExport');
      registerVendorBillAutoExporter(async (knex, tenant, billId) => {
        const { enqueueVendorBillAutoExport } = await import('@alga-psa/billing/runtime');
        await enqueueVendorBillAutoExport(knex, tenant, billId);
      });
      logger.info('Vendor bill auto-export registered');
    } catch (error) {
      logger.error('Failed to register vendor bill auto-export:', error);
    }

    // Admin notifications for quarantined inbound email. The quarantine row is
    // persisted by the shared code regardless; this hook only notifies.
    try {
      const { registerInboundQuarantineNotifications } = await import(
        '../services/email/inboundQuarantineNotificationService'
      );
      registerInboundQuarantineNotifications();
      const { assertInboundQuarantineNotifierRegistered } = await import(
        '@alga-psa/shared/services/email/inboundQuarantine'
      );
      assertInboundQuarantineNotifierRegistered('server/initializeApp');
      logger.info('Inbound quarantine notifications registered');
    } catch (error) {
      logger.error('Failed to register inbound quarantine notifications:', error);
    }


    // Validate secret uniqueness first (must succeed)
    try {
      await validateSecretUniqueness();
      logger.info('Secret uniqueness validation passed');
    } catch (error) {
      logger.error('Secret uniqueness validation failed:', error);
      throw error; // Cannot continue with conflicting secrets
    }

    // Validate critical configuration (must succeed)
    try {
      await validateRequiredConfiguration();
      logger.info('Critical configuration validation passed');
    } catch (error) {
      logger.error('Critical configuration validation failed:', error);
      throw error; // Cannot continue without critical configuration
    }

    const secretProvider = await getSecretProviderInstance();
    const nextAuthSecret =
      (await secretProvider.getAppSecret('nextauth_secret')) ??
      (await secretProvider.getAppSecret('NEXTAUTH_SECRET'));
    if (nextAuthSecret && !nextAuthSecret.trim().startsWith('/run/secrets/')) {
      process.env.NEXTAUTH_SECRET = nextAuthSecret;
    }

    // Validate database connectivity (critical - must succeed)
    try {
      await validateDatabaseConnectivity();
      logger.info('Database connectivity validation passed');
    } catch (error) {
      logger.error('Database connectivity validation failed:', error);
      throw error; // Cannot continue without database
    }

    // Run general environment validation
    validateEnv();

    // Validate email configuration (non-critical but important)
    try {
      const emailValidation = validateEmailConfiguration();
      if (emailValidation.warnings.length > 0) {
        logEmailConfigWarnings(emailValidation.warnings);
        // The intended-but-missing warning is in this batch; don't log it again from the factory latch.
        markSystemEmailIntentWarned();
      } else if (resolveSystemEmailState().state === 'configured') {
        logger.info('Email configuration validation passed');
      }
    } catch (error) {
      logger.error('Failed to validate email configuration:', error);
      // Continue startup - email validation is not critical
    }

    // Initialize event bus (critical - must succeed)
    try {
      await initializeEventBus();
      logger.info('Event bus initialized');
    } catch (error) {
      logger.error('Failed to initialize event bus:', error);
      throw error; // Critical failure - cannot continue without event bus
    }

    // Register email provider implementations into registries
    // This breaks circular dependencies: auth and shared no longer import from email directly
    registerAuthEmailProvider({
      sendPasswordResetEmail,
      isSystemEmailConfigured,
      getSystemEmailService: async () => getSystemEmailService(),
      getTenantEmailService: async (tenant) => TenantEmailService.getInstance(tenant),
    });
    registerWorkflowQuotePublication(onQuoteSent);
    registerWorkflowEmailProvider({
      TenantEmailService: Object.assign(TenantEmailService, { resolveOutboundSenderForTenant: TenantEmailService.resolveOutboundSenderForTenant }) as any,
      StaticTemplateProcessor: StaticTemplateProcessor as any,
      EmailProviderManager: EmailProviderManager as any,
      buildTenantPortalUrl,
    });
    registerWorkflowDocumentPreviewGenerator(async (documentId) => {
      const { generatePreviewsForDocument } = await import('@alga-psa/documents/lib/documentPreviewGenerator');
      return generatePreviewsForDocument(documentId);
    });
    registerWorkflowInvoiceTaxCalculator(async (knex, tenant, invoiceId) => {
      const { calculateTaxAfterCommit } = await import('@alga-psa/billing/lib/tax-provider/calculateAfterCommit');
      await calculateTaxAfterCommit(knex, tenant, invoiceId);
    });
    registerWorkflowInAppNotificationDispatcher(async (notification) => {
      await broadcastNotification(notification).catch((err) => {
        logger.error('[WorkflowNotifications] Failed to broadcast notification', {
          notificationId: notification.internal_notification_id,
          tenant: notification.tenant,
          userId: notification.user_id,
          error: err instanceof Error ? err.message : String(err),
        });
      });
      runPostCreationHooks(notification);
    });
    registerWorkflowScheduleJobRunner(async () => initializeJobRunner());
    // Let vertical packages (billing, client-portal, documents) enqueue jobs
    // without importing @alga-psa/jobs (which would create a vertical -> jobs
    // cycle). Goes through the runner seam — Temporal on EE, pg-boss on CE —
    // not the pg-boss-only JobScheduler: on EE nothing calls boss.work(), so
    // jobs sent straight to pg-boss sat queued forever.
    registerJobEnqueuer(async (jobName, data) => {
      const runner = await initializeJobRunner();
      const payload = data as Record<string, unknown>;
      const userId =
        typeof payload.user_id === 'string'
          ? payload.user_id
          : typeof payload.userId === 'string'
            ? payload.userId
            : undefined;
      // A held tenant's runner skips the job and reports success, so the caller would show it as done.
      const tenantId = payload.tenantId;
      if (typeof tenantId === 'string' && await isHeldForTenantImport(await getConnection(tenantId), tenantId)) throw new TenantImportActiveError();
      const result = await runner.scheduleJob(
        jobName,
        data as never,
        userId ? { userId } : undefined,
      );
      return { jobId: result.jobId, scheduledJobId: result.externalId ?? null };
    });
    // Same seam for future-dated jobs (e.g. scheduled client-visible comment
    // publication): the tickets package schedules/cancels without importing
    // @alga-psa/jobs. Backed by the runner registered in initializeJobRunner.
    registerScheduledJobEnqueuer(async (jobName, data, runAt, options) => {
      const { getJobRunner } = await import('@alga-psa/jobs/runner');
      const runner = await getJobRunner();
      const scheduled = await runner.scheduleJobAt(jobName, data as any, runAt, options);
      return { jobId: scheduled.jobId as string, scheduledJobId: scheduled.externalId ?? null };
    });
    registerScheduledJobCanceler(async (jobId, tenantId) => {
      const { getJobRunner } = await import('@alga-psa/jobs/runner');
      const runner = await getJobRunner();
      return runner.cancelJob(jobId, tenantId);
    });
    logger.info('Email provider registries initialized');

    // Schedule entries are now read directly by @alga-psa/user-activities via the
    // @alga-psa/scheduling getScheduleActivityEntries action, so there is no longer a
    // process-global registry to wire at startup (this removes the cross-bundle
    // "getAllScheduleEntries not registered" failure mode).

    // Initialize notification accumulator for batching ticket update emails
    // This is non-critical - if it fails, the system falls back to immediate sending
    try {
      await initializeNotificationAccumulator({
        accumulationWindowMs: parseInt(process.env.NOTIFICATION_ACCUMULATION_WINDOW_MS || '10000', 10),
        flushIntervalMs: parseInt(process.env.NOTIFICATION_FLUSH_INTERVAL_MS || '5000', 10)
      });
      logger.info('Notification accumulator initialized');
    } catch (error) {
      logger.error('Failed to initialize notification accumulator:', error);
      // Continue startup - accumulator failure is not critical (falls back to immediate sending)
    }

    // Initialize token bucket rate limiter for email rate limiting
    // This is non-critical - if it fails, the system falls back to database-based rate limiting
    try {
      await TokenBucketRateLimiter.getInstance().initialize(
        getSharedRedisClient,
        {
          email: async (tenantId: string): Promise<BucketConfig> => {
            try {
              const knex = await getConnection(tenantId);
              const settings = await tenantDb(knex, tenantId).table('notification_settings')
                .first();

              const ratePerMinute = settings?.rate_limit_per_minute ?? 60;

              return {
                maxTokens: ratePerMinute,
                refillRate: ratePerMinute / 60
              };
            } catch (error) {
              logger.warn(`Failed to get email rate limit settings for tenant ${tenantId}, using defaults`);
              return { maxTokens: 60, refillRate: 1 };
            }
          },
          api: apiRateLimitConfigGetter,
          'webhook-out': webhookRateLimitConfigGetter,
          'webhook-in': inboundWebhookRateLimitConfigGetter
        }
      );
      logger.info('Token bucket rate limiter initialized');
    } catch (error) {
      logger.error('Failed to initialize token bucket rate limiter:', error);
      // Continue startup - falls back to database-based rate limiting
    }

    // Initialize delayed email queue for rate-limited email retry
    // This is non-critical - if it fails, rate-limited emails will be dropped instead of queued
    try {
      await DelayedEmailQueue.getInstance().initialize(
        getSharedRedisClient,
        async (tenantId: string, params) => {
          const service = TenantEmailService.getInstance(tenantId);
          await service.sendEmail(params);
        }
      );
      logger.info('Delayed email queue initialized');
    } catch (error) {
      logger.error('Failed to initialize delayed email queue:', error);
      // Continue startup - queue failure is not critical (rate-limited emails will be dropped)
    }

    try {
      await EventEmailRetryQueue.getInstance().initialize(getSharedRedisClient);
      logger.info('Event email retry queue initialized');
    } catch (error) {
      logger.error('Failed to initialize event email retry queue:', error);
    }

    try {
      await WebhookDeliveryQueue.getInstance().initialize(
        getSharedRedisClient,
        processWebhookDeliveryJob,
      );
      logger.info('Webhook delivery queue initialized');
    } catch (error) {
      logger.error('Failed to initialize webhook delivery queue:', error);
    }

    // Log configuration (non-critical)
    try {
      logConfiguration();
    } catch (error) {
      logger.error('Failed to log configuration:', error);
      // Continue startup - logging configuration is not critical
    }

    // Initialize job scheduler and register core jobs (important but not critical)
    try {
      await initializeJobScheduler();
    } catch (error) {
      logger.error('Failed to initialize job scheduler:', error);
      // Continue startup - job scheduler failure is not critical for basic functionality
    }

    // Initialize scheduled jobs
    try {
      const { initializeScheduledJobs } = await import('./jobs/initializeScheduledJobs');
      await initializeScheduledJobs();
      logger.info('Scheduled jobs initialized');
    } catch (error) {
      logger.error('Failed to initialize scheduled jobs:', error);
      // Continue startup - scheduled jobs are not critical for basic functionality
    }

    // Standard invoice templates are shipped as data (AST) and do not require compilation/sync at startup.

    // Initialize enterprise features
    if (isEnterprise) {

      // The credentials vault (EE, Pro tier) must be encryptable at boot, not
      // on the user's first save: a non-empty password save throws today when
      // the credential encryption key is missing. Fail loud & early here so a
      // misconfigured vault is caught at startup with an actionable message
      // instead of surfacing as a vague save error to the first technician
      // who tries to store a password.
      try {
        const { assertCredentialEncryptionConfigured } = await import(
          '@enterprise/lib/credentials/encryption'
        );
        await assertCredentialEncryptionConfigured();
        logger.info('Credential vault encryption configuration validated');
      } catch (error) {
        logger.error('Credential vault encryption configuration failed:', error);
        throw error;
      }

      // Register EE implementations for the auth package's SSO registry
      // (NextAuth provider callbacks call into @alga-psa/auth's registry; EE must register the real implementations)
      try {
        const { registerSSOProvider } = await import('@alga-psa/auth/lib/sso/registry');
        const { loadEnterpriseSsoProviderRegistryImpl } = await import(
          '@alga-psa/auth/lib/sso/enterpriseRegistryEntry'
        );

        const impl = await loadEnterpriseSsoProviderRegistryImpl();
        if (impl) {
          registerSSOProvider(impl);
          logger.info('Registered Enterprise SSO provider implementations');
        } else {
          logger.info('Enterprise SSO provider implementations not available');
        }

      } catch (error) {
        logger.error('Failed to register Enterprise SSO provider implementations:', error);
      }

      // Register enterprise provider extensions for service requests.
      try {
        const { registerEnterpriseServiceRequestProviders } = await import('./service-requests');
        await registerEnterpriseServiceRequestProviders();
      } catch (error) {
        logger.error('Failed to register Enterprise service request providers:', error);
      }

      // Initialize extensions
       try {
         const { initializeExtensions } = await import('@alga-psa/product-extension-initialization');
         await initializeExtensions();
         logger.info('Extension system initialized');
      } catch (error) {
         logger.error('Failed to initialize extensions:', error);
         // Continue startup even if extensions fail to load
      }

      // Register enterprise storage providers for runtime factory
       try {
         await registerEnterpriseStorageProviders();
       } catch (error) {
         logger.warn('S3StorageProvider not available; continuing without S3 provider');
       }
    }

    // Development environment setup (non-critical)
    try {
      await setupDevelopmentEnvironment();
    } catch (error) {
      logger.error('Failed to setup development environment:', error);
      // Continue startup - development setup is not critical
    }

    return null;
  } catch (error) {
    logger.error('Failed to initialize application:', error);
    throw error;
  }
}

// Helper function to log configuration
function logConfiguration() {
  logger.info('Starting application with the following configuration:');

  // App Configuration
  logger.info('Application Configuration:', {
    VERSION: process.env.VERSION,
    APP_NAME: process.env.AUTH_SECRETAPP_NAME,
    HOST: process.env.HOST,
    APP_HOST: process.env.APP_HOST,
    APP_ENV: process.env.APP_ENV,
    VERIFY_EMAIL_ENABLED: process.env.VERIFY_EMAIL_ENABLED
  });

  // Database Configuration
  logger.info('Database Configuration:', {
    DB_TYPE: process.env.DB_TYPE,
    DB_HOST: process.env.DB_HOST,
    DB_PORT: process.env.DB_PORT,
    DB_NAME_HOCUSPOCUS: process.env.DB_NAME_HOCUSPOCUS,
    DB_USER_HOCUSPOCUS: process.env.DB_USER_HOCUSPOCUS,
    DB_NAME_SERVER: process.env.DB_NAME_SERVER,
    DB_USER_SERVER: process.env.DB_USER_SERVER,
    DB_USER_ADMIN: process.env.DB_USER_ADMIN,
    // Passwords intentionally omitted for security
  });

  // Redis Configuration
  logger.info('Redis Configuration:', {
    REDIS_HOST: process.env.REDIS_HOST,
    REDIS_PORT: process.env.REDIS_PORT,
    // Password intentionally omitted for security
  });

  // Storage Configuration
  logger.info('Storage Configuration:', {
    STORAGE_LOCAL_BASE_PATH: process.env.STORAGE_LOCAL_BASE_PATH,
    STORAGE_LOCAL_MAX_FILE_SIZE: process.env.STORAGE_LOCAL_MAX_FILE_SIZE,
    STORAGE_S3_MAX_FILE_SIZE: process.env.STORAGE_S3_MAX_FILE_SIZE,
    STORAGE_LOCAL_ALLOWED_MIME_TYPES: process.env.STORAGE_LOCAL_ALLOWED_MIME_TYPES,
    STORAGE_LOCAL_RETENTION_DAYS: process.env.STORAGE_LOCAL_RETENTION_DAYS
  });

  // Email Configuration
  const emailState = resolveSystemEmailState();

  logger.info('Email Configuration:', {
    SYSTEM_EMAIL_STATE: emailState.state,
    EMAIL_PROVIDER_TYPE: emailState.state === 'configured' ? emailState.providerType : process.env.EMAIL_PROVIDER_TYPE,
    EMAIL_FROM: process.env.EMAIL_FROM,
    EMAIL_HOST: process.env.EMAIL_HOST,
    EMAIL_PORT: process.env.EMAIL_PORT,
    EMAIL_USERNAME: process.env.EMAIL_USERNAME,
    // Password and API keys intentionally omitted for security
  });

  // Auth Configuration
  logger.info('Auth Configuration:', {
    NEXTAUTH_URL: process.env.NEXTAUTH_URL,
    NEXTAUTH_SESSION_EXPIRES: process.env.NEXTAUTH_SESSION_EXPIRES,
    // Secrets intentionally omitted for security
  });
}

// Helper function to initialize job scheduler
async function initializeJobScheduler() {
  // EE/appliance recovers comment publications from the Temporal
  // maintenance-fanout:recover-comment-publications schedule instead of
  // installing a per-tenant schedule from here.
  if (!isEnterprise) {
    const { startCommentRecoveryScheduleDiscovery } = await import('./jobs/commentRecoveryScheduleDiscovery');
    // The discovery timer survives failed initialization and sees tenants created later.
    await startCommentRecoveryScheduleDiscovery(initializeJobRunner);
  }
  // Initialize the new job runner abstraction (handles all core handler registration)
  try {
    const jobRunner = await initializeJobRunner();
    logger.info(`Job runner initialized: ${jobRunner.getRunnerType()}`);
    try {
      const { reconcileScheduledCommentPublications } = await import('./jobs/handlers/publishScheduledCommentHandler');
      await reconcileScheduledCommentPublications();
    } catch (error) {
      logger.error('Failed to reconcile scheduled comment publications:', error);
    }

    if (isEnterprise) {
      try {
        const { reconcileWorkflowSchedulePgBossHandlers } = await import('./jobs/reconcileWorkflowSchedulePgBossHandlers');
        await reconcileWorkflowSchedulePgBossHandlers(jobRunner);
      } catch (error) {
        logger.error('Failed to reconcile workflow schedule PG Boss handlers:', error);
      }
    }
  } catch (error) {
    logger.error('Failed to initialize new job runner abstraction:', error);
    // Fall back to legacy scheduler
  }

  // Note: Core handlers (invoice_zip, generate-invoice, etc.) are registered via
  // initializeJobRunner() above. Billing-cycle and time-period creation run from the
  // `maintenance-fanout:create-client-contract-line-cycles` / `...create-next-time-periods`
  // schedules (CE: pg-boss, converged in initializeScheduledJobs; EE: Temporal).

  // In EE/appliance every recurring schedule is owned by the Temporal worker
  // (setupSchedules → maintenance-fanout:*), run server-side through the
  // MAINTENANCE_JOB_REQUESTED subscriber. Only CE converges schedules here.
  const temporalOwnsSchedules = isEnterprise;

  // Ensure the nightly contract-cadence service-period replenishment schedule
  // exists. This is independent of client billing-cycle creation: it enumerates
  // contract-cadence lines directly and advances their rolling coverage,
  // including recovering already-missing periods. Enterprise schedules the same
  // sweep on the durable Temporal maintenance fan-out instead.
  await registerContractCadenceReplenishmentSchedule({ isEnterprise });

  // EE/appliance converges RMM polling from maintenance-fanout:rmm-polling-reconcile
  // on Temporal instead of this process-local timer.
  if (temporalOwnsSchedules) {
    return;
  }

  // RMM polling (alert reconciliation + Huntress incidents) runs as
  // per-integration recurring jobs on the job-runner abstraction — Temporal
  // Schedules in EE, pg-boss cron in CE. This small control loop keeps those
  // jobs converged with rmm_integrations state (connects, disconnects,
  // interval changes) without operator intervention; see
  // server/src/lib/jobs/handlers/rmmAlertPollingHandlers.ts for the model.
  //
  // The tick is a process-local timer, not a persisted job: the loop is cheap
  // and idempotent — the
  // runner-side schedule creation is an upsert, so concurrent ticks from
  // multiple replicas are safe.
  try {
    const RECONCILER_INTERVAL_MS = 5 * 60 * 1000;
    const tick = async () => {
      try {
        const { reconcileRmmPollingSchedules } = await import('@alga-psa/jobs/handlers/rmmAlertPollingHandlers');
        const runner = await initializeJobRunner();
        await reconcileRmmPollingSchedules(runner);
      } catch (error) {
        logger.error('[RmmPollingReconciler] tick failed:', error);
      }
    };
    const globalScope = globalThis as { __rmmPollingReconcilerTimer?: NodeJS.Timeout };
    if (!globalScope.__rmmPollingReconcilerTimer) {
      globalScope.__rmmPollingReconcilerTimer = setInterval(() => void tick(), RECONCILER_INTERVAL_MS);
      globalScope.__rmmPollingReconcilerTimer.unref?.();
    }

    // One pass at boot so fresh deployments don't wait for the first tick.
    await tick();
  } catch (error) {
    logger.error('Failed to set up RMM polling schedule reconciler:', error);
  }
}
