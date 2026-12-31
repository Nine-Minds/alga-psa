import { admittedApplyDelivery } from '@alga-psa/jobs/lib/migrations/transferDispatch';
import { Context } from '@temporalio/activity';
import { handleMigrationApplyJob } from '@alga-psa/jobs/handlers/migrationApplyHandler';
import { MigrationApplyInterruptedError } from '@alga-psa/jobs/lib/migrations/apply/interruption';
import { randomUUID } from 'node:crypto';
import { createLogger, format, transports } from 'winston';
import { isTenantSuspended, tenantDb } from '@alga-psa/db';
import { getAdminConnection, withAdminTransactionRetryReadOnly } from '@alga-psa/db/admin';
import { runWithWriteOrigin } from '@alga-psa/db/writeOrigin';
import { getEventBus } from '@alga-psa/event-bus';
import type { Knex } from 'knex';
import {
  workflowOneTimeScheduledRunHandler,
  workflowRecurringScheduledRunHandler,
} from '@alga-psa/jobs/handlers/workflowScheduledRunHandlers';
import {
  WORKFLOW_ONE_TIME_TRIGGER_JOB,
  WORKFLOW_RECURRING_TRIGGER_JOB,
} from '@alga-psa/workflows/lib/workflowScheduleLifecycle';
import type { JobStatus } from '../types/job.js';
import { registerJobRunnerAccessor } from '@alga-psa/jobs/runner';
import { TemporalJobRunner } from '@alga-psa/jobs/runners/TemporalJobRunner';
import { extensionScheduledInvocationHandler } from '@alga-psa/jobs/handlers/extensionScheduledInvocationHandler';
import {
  KB_ARTICLE_IMPORT_JOB,
  kbArticleImportHandler,
} from '@alga-psa/jobs/handlers/kbArticleImportHandler';
import { publishEvent } from '@alga-psa/event-bus/publishers';
import {
  beginForwardedJobExecution,
  recordForwardedJobExecutionOutcome,
  waitForForwardedJobCompletion,
} from '@alga-psa/jobs/lib/forwardedJobCompletion';
// AMP preparation runs here, not on a web pod: that is the whole point of the
// job. It lives in @alga-psa/jobs, like every other handler this worker runs
// natively, because nothing here may import the Next server tree. Its graph is
// Node-ESM clean (@alga-psa/db, storage, migration-spec) and the conversion
// itself happens in a worker thread this handler starts, so the activity thread
// stays responsive while a large export converts.
import { handleMigrationPrepareJob } from '@alga-psa/jobs/handlers/migrationPrepareHandler';
import { handleMigrationPullJob } from '@alga-psa/jobs/handlers/migrationPullHandler';
// Salesbuildr sync is native too, so its package (ee/packages/salesbuildr) must
// stay loadable in plain Node; scripts/verify-salesbuildr-build.mjs enforces it.
import { runSalesbuildrSyncJob } from '@alga-psa/ee-salesbuildr/lib/job';
import {
  SALESBUILDR_APPLY_JOB,
  SALESBUILDR_SYNC_JOB,
  SalesbuildrSyncInterruptedError,
} from '@alga-psa/ee-salesbuildr/lib/contracts';
import {
  TenantExportInterruptedError,
  WorkspaceExportCancelledError,
  handleTenantExportJob,
} from '@alga-psa/jobs/handlers/tenantExportHandler';
import { registerConversationFileExport, registerExportReadRules } from './co-managed-export-files.js';
import { registerForwardedInvoicePdfExport } from './tenant-export-invoice-pdfs.js';
import { startPullRunnerAddressReporting } from '@alga-psa/jobs/lib/migrations/pullRunnerAddress';

// rmm/huntress poll + accounting-sync-cycle handlers import src-consumed vertical
// packages (@alga-psa/integrations, @alga-psa/billing) the plain-Node-ESM worker
// cannot load. They run server-side: the worker forwards a MAINTENANCE_JOB_REQUESTED
// event (with the original jobId + data) and a server subscriber runs the registered
// handler (registerAllHandlers). Job-name constants are inlined here because importing
// them would pull the unresolvable handler module back into the worker's static graph.
const RMM_ALERT_RECONCILIATION_JOB = 'rmm-alert-reconciliation';
const HUNTRESS_INCIDENT_POLL_JOB = 'huntress-incident-poll';
const RMM_DEVICE_SYNC_JOB = 'rmm-device-sync';
const RMM_INVENTORY_SYNC_JOB = 'rmm-inventory-sync';
const ACCOUNTING_SYNC_CYCLE_JOB = 'accounting-sync-cycle';
const HUDU_AUTO_SYNC_JOB = 'hudu-auto-sync';
const MARKETPLACE_READER_INGEST_JOB = 'marketplace-reader-ingest';
const MARKETPLACE_RENEWAL_WINDOW_SCAN_JOB = 'marketplace-renewal-window-scan';
const MIGRATION_APPLY_JOB = 'migration_apply';
const MIGRATION_PREPARE_JOB = 'migration_prepare';
const MIGRATION_PULL_JOB = 'migration_pull';
const TENANT_EXPORT_JOB = 'tenant_export';
const PUBLISH_SCHEDULED_COMMENT_JOB = 'publish-scheduled-comment';
const RECOVER_COMMENT_PUBLICATIONS_JOB = 'recover-comment-publications';
const FINALIZE_LINK_ACCEPTED_QUOTE_JOB = 'finalize-link-accepted-quote';
const STORE_CHECKOUT_ACCEPTANCE_RECEIPT_JOB = 'store-checkout-acceptance-receipt';
const QUOTE_DECISION_MSP_NOTIFICATION_JOB = 'quote-decision-msp-notification';
const SYSTEM_TENANT_ID = '00000000-0000-0000-0000-000000000000';
const SERVER_JOB_EXECUTION_TIMEOUT_MS = 9 * 60 * 1000;

/**
 * Jobs whose handler failure must reach Temporal's activity retry policy.
 *
 * `{ success: false }` fails the *workflow*, not the activity, so the per-job
 * retry policy the workflow declares never applies to it. Quote finalization
 * retries a failed server handoff that way; `migration_prepare` rethrows only
 * the failures a second conversion could survive (a missing source, a timeout,
 * a host with no worker file) and records every terminal one itself, so its
 * declared two attempts are exactly what should happen here — and the pg-boss
 * runner in CE already retries the same codes. Native apply and tenant export
 * rethrow only activity/session interruptions, preserving terminal failures.
 */
const ACTIVITY_RETRYING_JOBS: ReadonlySet<string> = new Set([
  FINALIZE_LINK_ACCEPTED_QUOTE_JOB,
  STORE_CHECKOUT_ACCEPTANCE_RECEIPT_JOB,
  MIGRATION_PREPARE_JOB,
  MIGRATION_APPLY_JOB,
  // A pull rethrows only what another attempt could get further with, and a
  // retry is how it resumes: it continues from its checkpoint and re-downloads
  // nothing already stored (FR24).
  MIGRATION_PULL_JOB,
  // Only a cancelled attempt is rethrown (see executeJobHandler): its retry
  // resumes from the cursor. A run that failed records why and waits for the
  // next scheduled one.
  SALESBUILDR_SYNC_JOB,
  TENANT_EXPORT_JOB,
]);

/** Jobs of that set whose handler reports an interruption by type; its other errors are terminal. */
const INTERRUPTION_ERRORS: ReadonlyMap<string, new (...args: never[]) => Error> = new Map<string, new (...args: never[]) => Error>([
  [MIGRATION_APPLY_JOB, MigrationApplyInterruptedError],
  [TENANT_EXPORT_JOB, TenantExportInterruptedError],
  [SALESBUILDR_SYNC_JOB, SalesbuildrSyncInterruptedError],
]);

// Configure logger
const logger = createLogger({
  level: process.env.LOG_LEVEL || 'info',
  format: format.combine(
    format.timestamp(),
    format.errors({ stack: true }),
    format.json()
  ),
  transports: [
    new transports.Console({
      format: format.combine(format.colorize(), format.simple()),
    }),
  ],
});

type JobHandler = (
  jobId: string,
  data: Record<string, unknown>
) => Promise<void | Record<string, unknown>>;

const jobHandlers = new Map<string, JobHandler>();
const forwardedJobHandlers = new Set<string>();
/**
 * Handlers that open their own tenant context and run far longer than a
 * transaction should be held. They are invoked outside the activity's outer
 * admin transaction, like forwarded ones, so a multi-minute conversion cannot
 * hold a connection from the shared admin pool for its whole duration.
 */
const selfTenantedJobHandlers = new Set<string>();
let jobHandlersInitialized = false;

async function runWithTenant<T>(
  tenantId: string,
  callback: (trx: Knex.Transaction) => Promise<T>
): Promise<T> {
  return withAdminTransactionRetryReadOnly(async (trx) => {
    await trx.raw(`SELECT set_config('app.current_tenant', ?, true)`, [tenantId]);
    return callback(trx);
  });
}

/**
 * Say at boot when this worker cannot reach the files its native jobs read.
 *
 * `@alga-psa/storage` resolves its provider from the hosting process's own
 * environment: `STORAGE_DEFAULT_PROVIDER` (`local` when unset) plus
 * `EDITION=enterprise` for s3. A worker deployment that was given the database
 * but not the server's storage configuration therefore looks for uploaded
 * migration sources in an empty directory of its own container and fails every
 * import — a configuration mistake that otherwise only shows up as an operator
 * being told to upload their files again.
 */
function warnOnUnconfiguredFileStorage(): void {
  const provider = process.env.STORAGE_DEFAULT_PROVIDER;
  const enterprise =
    process.env.EDITION === 'enterprise' || process.env.NEXT_PUBLIC_EDITION === 'enterprise';
  if (!provider) {
    logger.warn('No STORAGE_DEFAULT_PROVIDER: native jobs will read tenant files from the local provider', {
      basePath: process.env.STORAGE_LOCAL_BASE_PATH ?? `${process.cwd()}/tmp/storage`,
      action: 'set STORAGE_DEFAULT_PROVIDER (and EDITION=enterprise plus STORAGE_S3_* for s3) to the values the server uses',
    });
    return;
  }
  if (provider === 's3' && !enterprise) {
    logger.warn('STORAGE_DEFAULT_PROVIDER=s3 without EDITION=enterprise: the storage provider will refuse to start', {
      action: 'set EDITION=enterprise on this worker',
    });
  }
}

/** Execution provenance in the worker log, including its real task queue/namespace. */
function logNativeMigration(activity: Context, handler: string, jobId: string): void {
  logger.info('Executing native migration handler', {
    handler, jobId, taskQueue: activity.info.taskQueue,
    namespace: activity.info.workflowNamespace, attempt: activity.info.attempt,
    stack: new Error(handler).stack,
  });
}

/**
 * Initialize the job handler registry for Temporal worker
 *
 * This should be called during worker startup to populate the registry
 * with all available job handlers before any workflows are executed.
 */
export async function initializeJobHandlersForWorker(): Promise<void> {
  if (jobHandlersInitialized) {
    logger.info('Job handler registry already initialized');
    return;
  }

  // Provide a Temporal job runner to shared handlers that schedule follow-up
  // jobs. The worker registers the Temporal runner directly so shared handlers
  // (e.g. RMM polling) stay decoupled from the server-bound JobRunnerFactory.
  registerJobRunnerAccessor(async () => TemporalJobRunner.create({
    address: process.env.TEMPORAL_ADDRESS || 'temporal-frontend.temporal.svc.cluster.local:7233',
    namespace: process.env.TEMPORAL_NAMESPACE || 'default',
    taskQueue: process.env.TEMPORAL_JOB_TASK_QUEUE || 'alga-jobs',
  }) as any);

  // Register EE extension schedule invocation handler so Temporal can execute
  // extension cron jobs on the shared alga-jobs queue.
  try {
    registerJobHandlerForActivities(
      'extension-scheduled-invocation',
      async (jobId, data) => {
        await extensionScheduledInvocationHandler(jobId, data as any);
      }
    );
  } catch (error) {
    logger.error('Failed to register extension scheduled invocation handler', {
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }

  // KB article import: the handler's graph is Node-ESM clean (@alga-psa/db,
  // @alga-psa/shared, marked/htmlparser2), so it runs here rather than being
  // forwarded — forwarding would put the parse back on a web pod, which is the
  // whole reason the import moved to a job.
  try {
    registerJobHandlerForActivities(KB_ARTICLE_IMPORT_JOB, async (jobId, data) => {
      return kbArticleImportHandler(jobId, data as any);
    });
  } catch (error) {
    logger.error('Failed to register KB article import handler', {
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }

  // RMM/Huntress polling: in EE these recurring jobs arrive as Temporal Schedules
  // that start genericJobWorkflow, which executes whatever is registered here. The
  // handlers import the src-consumed @alga-psa/integrations vertical, which the
  // plain-Node-ESM worker cannot load, so they run server-side: forward the job to
  // the server (which has them registered via registerAllHandlers) over the event
  // bus and let a subscriber execute the real handler for the tenant.
  const forwardJobToServer = (jobName: string, options?: { strict: boolean }) =>
    async (jobId: string, data: Record<string, unknown>) => {
      const tenantId = (data?.tenantId as string) ?? SYSTEM_TENANT_ID;
      const executionId = String(data?.jobExecutionId ?? '');
      if (!executionId) throw new Error(`Forwarded job '${jobName}' is missing its Temporal execution id`);
      const adminDb = await getAdminConnection();
      let executionStatus: string | undefined;
      let activeExecutionId: string | undefined;
      await adminDb.transaction(async (trx) => {
        await trx.raw('SELECT set_config(\'app.current_tenant\', ?, true)', [tenantId]);
        const job = await tenantDb(trx, tenantId).table('jobs')
          .where({ job_id: jobId }).forUpdate().first('metadata');
        if (!job) throw new Error(`Job ${jobId} not found before forwarding '${jobName}'`);
        const metadata = typeof job.metadata === 'string' ? JSON.parse(job.metadata) : (job.metadata ?? {});
        const nextMetadata = beginForwardedJobExecution(metadata, executionId);
        executionStatus = nextMetadata.serverExecution.status;
        activeExecutionId = nextMetadata.serverExecution.executionId;
        await tenantDb(trx, tenantId).table('jobs').where({ job_id: jobId }).update({
          metadata: JSON.stringify(nextMetadata),
          updated_at: new Date(),
        });
      });
      // Temporal may retry an activity after its first attempt finished but its
      // acknowledgement was lost. Reuse that durable result instead of sending
      // another event. Failed outcomes are terminal for this run; an intentional
      // resend creates a new job/run with a new execution id.
      if (executionStatus === 'completed') return;
      if (executionStatus === 'failed') {
        throw new Error(`Forwarded job '${jobName}' already failed in execution ${executionId}`);
      }
      if (activeExecutionId !== executionId) {
        throw new Error(`Forwarded job '${jobName}' is still processing execution ${activeExecutionId}`);
      }
      await publishEvent({
        eventType: 'MAINTENANCE_JOB_REQUESTED',
        payload: {
          tenantId: (data?.tenantId as string) ?? SYSTEM_TENANT_ID,
          occurredAt: new Date().toISOString(),
          jobName,
          jobId,
          executionId,
          data: data ?? {},
        },
      }, options);
      // Redis publication is only a handoff. The server subscriber writes a
      // serverExecution outcome after its registered handler has actually
      // returned, so Temporal must wait for that durable completion signal.
      try {
        await waitForForwardedJobCompletion(async () => runWithTenant(
          tenantId,
          async (trx) => {
            const job = await tenantDb(trx, tenantId)
              .table('jobs')
              .where({ job_id: jobId })
              .first<{ status: string; metadata?: Record<string, unknown> | string } | undefined>(
                'status', 'metadata',
              );
            if (!job) return undefined;
            const metadata = typeof job.metadata === 'string'
              ? JSON.parse(job.metadata)
              : job.metadata;
            return {
              executionId: metadata?.serverExecution?.executionId ?? '',
              status: metadata?.serverExecution?.status ?? 'queued',
              error: typeof metadata?.serverExecution?.error === 'string'
                ? metadata.serverExecution.error
                : typeof metadata?.error === 'string' ? metadata.error : undefined,
            };
          },
        ), executionId);
      } catch (error) {
        if (error instanceof Error && error.message.startsWith('Timed out waiting for the application server')) {
          await failForwardedJobOnTimeout(
            jobId,
            tenantId,
            executionId,
            `${error.message}; delivery outcome is unknown`,
          );
        }
        throw error;
      }
    };
  const registerForwardedJobHandler = (jobName: string, options?: { strict: boolean }) => {
    forwardedJobHandlers.add(jobName);
    registerJobHandlerForActivities(jobName, forwardJobToServer(jobName, options));
  };
  registerForwardedJobHandler(RMM_ALERT_RECONCILIATION_JOB);
  registerForwardedJobHandler(HUNTRESS_INCIDENT_POLL_JOB);
  const forwardJobToServerAndAwait = (jobName: string) =>
    async (jobId: string, data: Record<string, unknown>) => {
      const requestId = randomUUID();
      const eventBus = getEventBus();
      await eventBus.beginRequest(requestId, Math.ceil(SERVER_JOB_EXECUTION_TIMEOUT_MS / 1000) + 120);
      try {
        await publishEvent({
          eventType: 'MAINTENANCE_JOB_REQUESTED',
          payload: {
            tenantId: (data?.tenantId as string) ?? SYSTEM_TENANT_ID,
            occurredAt: new Date().toISOString(),
            jobName,
            jobId,
            requestId,
            data: data ?? {},
          },
        }, { strict: true });
        await eventBus.waitForRequest(requestId, SERVER_JOB_EXECUTION_TIMEOUT_MS);
      } catch (error) {
        await eventBus.clearRequest(requestId);
        throw error;
      }
    };
  // Device sync reaches provider clients under ee/server, so it forwards to the
  // server like the other RMM jobs rather than running in the worker.
  registerForwardedJobHandler(RMM_DEVICE_SYNC_JOB);
  // On-demand whole-fleet software/patch inventory sync (Fleet Compliance panel).
  // Same constraint as device sync: forwarded to the server's registered handler.
  // LEVERAGE: friction forwarded-job-status — forwardJobToServer is fire-and-forget, so on Temporal the `jobs` row reads completed as soon as the event is published, not when the server-side walk ends; progress/stale-running logic cannot trust job status for forwarded jobs.
  registerForwardedJobHandler(RMM_INVENTORY_SYNC_JOB);
  registerForwardedJobHandler(ACCOUNTING_SYNC_CYCLE_JOB);
  registerForwardedJobHandler(HUDU_AUTO_SYNC_JOB);
  registerForwardedJobHandler(MARKETPLACE_READER_INGEST_JOB);
  registerForwardedJobHandler(MARKETPLACE_RENEWAL_WINDOW_SCAN_JOB);
  selfTenantedJobHandlers.add(MIGRATION_APPLY_JOB);
  registerJobHandlerForActivities(MIGRATION_APPLY_JOB, async (jobId, data) => {
    const activity = Context.current();
    const controller = new AbortController();
    const interrupt = () => controller.abort();
    activity.cancellationSignal.addEventListener('abort', interrupt, { once: true });
    if (activity.cancellationSignal.aborted) interrupt();
    logNativeMigration(activity, 'handleMigrationApplyJob', jobId);
    const heartbeat = () => {
      try { activity.heartbeat({ migrationJobId: data.migrationJobId }); }
      catch { interrupt(); }
    };
    heartbeat();
    const timer = setInterval(heartbeat, 30_000);
    timer.unref();
    try {
      await handleMigrationApplyJob({ id: jobId, data } as never, { signal: controller.signal });
    } finally {
      clearInterval(timer);
      activity.cancellationSignal.removeEventListener('abort', interrupt);
    }
  });
  // AMP preparation is native (FR15): conversion and validation happen in this
  // worker's own process — in a thread with a memory ceiling — rather than
  // being forwarded to a web pod, which is what blocked one in production.
  // Running it here makes this worker a reader and writer of tenant files, and
  // @alga-psa/storage picks its provider from this process's environment, not
  // the server's: a worker deployment without the server's storage
  // configuration reads an empty local directory and fails every import.
  warnOnUnconfiguredFileStorage();
  try {
    selfTenantedJobHandlers.add(MIGRATION_PREPARE_JOB);
    registerJobHandlerForActivities(MIGRATION_PREPARE_JOB, async (jobId, data) => {
      logNativeMigration(Context.current(), 'handleMigrationPrepareJob', jobId);
      await handleMigrationPrepareJob(jobId, data as never);
    });
  } catch (error) {
    logger.error('Failed to register migration prepare handler', {
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
  // AMP pulling is native for the same reason preparation is, and one more:
  // the connection target is the operator's, so a pull is outbound traffic to
  // a customer-named address. It leaves from this worker, never from a web pod
  // (FR23/NFR2), which is also why the addresses the operator allowlists are
  // the worker's. The activity heartbeats with the checkpoint, so a lost worker
  // is detected promptly and the retry resumes from it.
  try {
    selfTenantedJobHandlers.add(MIGRATION_PULL_JOB);
    registerJobHandlerForActivities(MIGRATION_PULL_JOB, async (jobId, data) => {
      const activity = Context.current();
      logNativeMigration(activity, 'handleMigrationPullJob', jobId);
      const heartbeat = () => {
        try { activity.heartbeat({ migrationJobId: data.migrationJobId, phase: data.phase ?? 'check' }); }
        catch { /* the activity is gone; the handler's own cancellation watch ends it */ }
      };
      heartbeat();
      const timer = setInterval(heartbeat, 30_000);
      timer.unref();
      try {
        await handleMigrationPullJob(jobId, data as never);
      } finally {
        clearInterval(timer);
      }
    });
    // This worker is where a pull leaves from, so this worker is what the
    // Connect tab must show the operator (FR34a). Silent when no echo endpoint
    // is configured: the tab then says it does not know the address.
    startPullRunnerAddressReporting({ runnerKind: 'temporal-worker' });
  } catch (error) {
    logger.error('Failed to register migration pull handler', {
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
  // Salesbuildr sync (scheduled and "Sync now"). Native, so its requests leave
  // from this worker and a web pod never runs it. It opens its own short
  // queries and claims one run per tenant, so it holds no transaction here.
  selfTenantedJobHandlers.add(SALESBUILDR_SYNC_JOB);
  registerJobHandlerForActivities(SALESBUILDR_SYNC_JOB, async (jobId, data) => {
    const activity = Context.current();
    const controller = new AbortController();
    const interrupt = () => controller.abort();
    activity.cancellationSignal.addEventListener('abort', interrupt, { once: true });
    if (activity.cancellationSignal.aborted) interrupt();
    logger.info('Executing native Salesbuildr sync', {
      jobId, taskQueue: activity.info.taskQueue, namespace: activity.info.workflowNamespace, attempt: activity.info.attempt,
    });
    const heartbeat = () => {
      try { activity.heartbeat({ integrationId: data.integrationId }); }
      catch { interrupt(); }
    };
    heartbeat();
    const timer = setInterval(heartbeat, 5_000);
    timer.unref();
    try {
      return await runSalesbuildrSyncJob(data as never, {
        executionId: String(data.jobExecutionId ?? jobId), attempt: activity.info.attempt, signal: controller.signal,
      });
    } finally {
      clearInterval(timer);
      activity.cancellationSignal.removeEventListener('abort', interrupt);
    }
  });
  // A tenant data export is native too: it holds a whole workspace in memory and
  // can run for an hour, which is no work for a web pod. It opens its own tenant
  // context and transaction. A worker that shuts down or loses its lease ends
  // the attempt and Temporal starts the export over; only a cancellation asked
  // of the workflow ends the export itself.
  selfTenantedJobHandlers.add(TENANT_EXPORT_JOB);
  registerJobHandlerForActivities(TENANT_EXPORT_JOB, async (jobId, data) => {
    const activity = Context.current();
    const controller = new AbortController();
    const interrupt = () => controller.abort(activity.cancellationDetails?.cancelRequested
      ? new WorkspaceExportCancelledError()
      : new TenantExportInterruptedError());
    activity.cancellationSignal.addEventListener('abort', interrupt, { once: true });
    if (activity.cancellationSignal.aborted) interrupt();
    logNativeMigration(activity, 'handleTenantExportJob', jobId);
    const heartbeat = () => {
      try { activity.heartbeat({ exportJobId: data.exportJobId }); }
      catch { interrupt(); }
    };
    heartbeat();
    const timer = setInterval(heartbeat, 30_000);
    timer.unref();
    try {
      await registerConversationFileExport();
      await registerExportReadRules();
      registerForwardedInvoicePdfExport();
      await handleTenantExportJob({ id: jobId, data } as never, {
        signal: controller.signal,
        restart: activity.info.attempt > 1,
      });
    } finally {
      clearInterval(timer);
      activity.cancellationSignal.removeEventListener('abort', interrupt);
    }
  });
  // Teams meeting Graph cleanup (cancel/decline): the handler imports
  // src-consumed vertical packages (@alga-psa/clients + EE Teams lib), so the
  // worker forwards it to the server like the polling jobs above. The
  // recurring sweep-teams-online-meetings maintenance job re-attempts any
  // cancel_pending rows if a forwarded run is lost.
  registerForwardedJobHandler('teams-meeting-cleanup');
  // Teams meeting recording/transcript capture, enqueued by the app's
  // /api/teams/webhooks/recordings route when Graph notifies about a new
  // artifact. Same constraint as the cleanup job: the handler imports
  // src-consumed vertical packages (@alga-psa/clients, @alga-psa/scheduling),
  // so it executes server-side via the event bus.
  registerForwardedJobHandler('process-teams-meeting-artifact-notification');
  // Teams Phone call journaling, enqueued by the app's
  // /api/telephony/webhooks/teams-calls route when Graph notifies about a new
  // call record. The handler reaches the EE Teams lib and the telephony core
  // (both src-consumed), so it executes server-side via the event bus.
  registerForwardedJobHandler('process-telephony-call-notification');
  // 3CX call journaling, enqueued by the app's /api/telephony/3cx/[tenantSlug]/
  // report-call route with an already-canonical record. The handler reaches the
  // telephony core and the EE 3CX/Teams libs (src-consumed), so it executes
  // server-side via the event bus like the Teams call notification above.
  registerForwardedJobHandler('process-telephony-canonical-call');
  // 3CX chat journaling (report-chat route), incoming-call events from the
  // Call Control consumer, and single-contact phonebook pushes all run
  // server-side for the same src-consumed-package reason.
  registerForwardedJobHandler('process-threecx-chat');
  registerForwardedJobHandler('process-threecx-call-event');
  registerForwardedJobHandler('sync-threecx-phonebook-contact');
  // Yeastar ring-time card events and the extension-map refresh, enqueued by
  // the app's /api/telephony/yeastar/[tenantSlug]/events route. Same reason as
  // the 3CX jobs above: the handlers reach the EE Yeastar lib and the
  // telephony core, which are src-consumed, so they execute server-side.
  registerForwardedJobHandler('process-yeastar-call-event');
  registerForwardedJobHandler('refresh-yeastar-extensions');
  registerForwardedJobHandler('process-zoom-phone-event');
  // Invoice bundling/delivery, enqueued from billing UI actions via the shared
  // enqueueImmediateJob seam. The handlers live server-side (StorageService,
  // PDF generation), so the worker forwards them like the jobs above.
  registerForwardedJobHandler('invoice_zip');
  registerForwardedJobHandler('invoice_email');
  // Document thumbnail/preview generation reads files with server-image tools,
  // so forward it across the same execution boundary.
  registerForwardedJobHandler('generate-document-previews');
  // One send of one scheduled report, enqueued by the report-schedule-dispatch
  // fan-out tick and by "send now" in the reports hub. The handler renders a PDF
  // with the pooled browser and sends through TenantEmailService, both
  // server-local, so it forwards like the invoice jobs above. Without this the
  // dispatcher would claim the schedule, advance next_run_at, and no mail would
  // ever leave on EE.
  registerForwardedJobHandler('report-schedule-send');
  // Scheduled comment publication reaches server-local ticket settings and job
  // modules, so execute it through the same server-side forwarding boundary.
  registerForwardedJobHandler(PUBLISH_SCHEDULED_COMMENT_JOB);
  registerForwardedJobHandler(RECOVER_COMMENT_PUBLICATIONS_JOB, { strict: true });

  // Quote acceptance finalization uses server-only billing and storage services.
  // Keep the acceptance decision committed independently, then let the server
  // generate the signed PDF and send its confirmation through this retryable job.
  registerJobHandlerForActivities(
    FINALIZE_LINK_ACCEPTED_QUOTE_JOB,
    forwardJobToServerAndAwait(FINALIZE_LINK_ACCEPTED_QUOTE_JOB),
  );

  // The stamped asset-checkout acceptance receipt renders a PDF and files a document through
  // server-only billing and storage services. The server handler throws when no document was
  // filed, so a failure must reach the activity retry (3 attempts, the generic job policy).
  registerJobHandlerForActivities(
    STORE_CHECKOUT_ACCEPTANCE_RECEIPT_JOB,
    forwardJobToServerAndAwait(STORE_CHECKOUT_ACCEPTANCE_RECEIPT_JOB),
  );

  // MSP quote-decision notifications are enqueued after a client accepts or
  // rejects a quote. The handler lives server-side (billing/notifications/db),
  // so the worker forwards it over the event bus, like invoice_email.
  registerForwardedJobHandler(QUOTE_DECISION_MSP_NOTIFICATION_JOB);

  // Salesbuildr orders and opportunities the sync has read. Applying them runs the
  // billing import and the opportunity close gates, which are server-side.
  registerJobHandlerForActivities(
    SALESBUILDR_APPLY_JOB,
    forwardJobToServerAndAwait(SALESBUILDR_APPLY_JOB),
  );

  // User-defined workflow schedules: after the pg-boss → Temporal cutover these
  // arrive as Temporal Schedules (TemporalJobRunner.scheduleJobAt /
  // scheduleRecurringJob) that start genericJobWorkflow with jobName
  // workflow-time-trigger-{once,recurring}. The handler code and trigger-name
  // constants are shared via @alga-psa/jobs and @alga-psa/workflows (no server
  // dependency), so they are imported statically at module load.
  try {
    registerJobHandlerForActivities(WORKFLOW_ONE_TIME_TRIGGER_JOB, async (jobId, data) => {
      await workflowOneTimeScheduledRunHandler(jobId, data as any);
    });
    registerJobHandlerForActivities(WORKFLOW_RECURRING_TRIGGER_JOB, async (jobId, data) => {
      await workflowRecurringScheduledRunHandler(jobId, data as any);
    });
  } catch (error) {
    logger.error('Failed to register workflow schedule handlers', {
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }

  jobHandlersInitialized = true;
  logger.info('Initialized job handler registry for Temporal worker', {
    handlerCount: jobHandlers.size,
    handlers: Array.from(jobHandlers.keys()),
  });
}

async function failForwardedJobOnTimeout(
  jobId: string,
  tenantId: string,
  executionId: string,
  error: string,
): Promise<void> {
  const adminDb = await getAdminConnection();
  await adminDb.transaction(async (trx) => {
    await trx.raw('SELECT set_config(\'app.current_tenant\', ?, true)', [tenantId]);
    const table = tenantDb(trx, tenantId).table('jobs');
    const job = await table.where({ job_id: jobId }).forUpdate().first('metadata');
    if (!job) throw new Error(`Job ${jobId} not found while recording forwarded execution timeout`);
    const metadata = typeof job.metadata === 'string' ? JSON.parse(job.metadata) : (job.metadata ?? {});
    const transition = recordForwardedJobExecutionOutcome(metadata, executionId, { status: 'failed', error });
    if (!transition.recorded) return;
    await table.where({ job_id: jobId }).update({
      metadata: JSON.stringify(transition.metadata),
      updated_at: new Date(),
    });
  });
}

/**
 * Legacy function for backwards compatibility
 * @deprecated Use registerAllJobHandlers instead
 */
export function registerJobHandlerForActivities(
  jobName: string,
  handler: JobHandler
): void {
  jobHandlers.set(jobName, handler);
  logger.info(`Registered job handler for Temporal activities: ${jobName}`);
}

/**
 * Execute a job handler activity
 *
 * This activity looks up the registered handler from the centralized
 * JobHandlerRegistry and executes it with the provided data.
 */
export async function executeJobHandler(input: {
  jobId: string;
  jobName: string;
  tenantId: string;
  jobExecutionId: string;
  data: Record<string, unknown>;
}): Promise<{ success: boolean; error?: string; result?: Record<string, unknown> }> {
  const { jobId, jobName, tenantId, jobExecutionId, data } = input;

  logger.info('Executing job handler activity', { jobId, jobName, tenantId });

  // Ensure handlers are initialized
  if (!jobHandlersInitialized) {
    logger.warn('Job handler registry not initialized, initializing now');
    await initializeJobHandlersForWorker();
  }

  const handler = jobHandlers.get(jobName);
  if (!handler) {
    const error = `No handler registered for job type: ${jobName}`;
    logger.error(error, {
      jobId,
      jobName,
      availableHandlers: Array.from(jobHandlers.keys()),
    });
    return { success: false, error };
  }

  // Suspended tenants (cancelled, pending deletion) get a successful logged
  // skip — no retry, no failure row. Fail-open: a flag-read error must run
  // the job rather than halt active tenants' work.
  if (tenantId && tenantId !== SYSTEM_TENANT_ID) {
    let suspended = false;
    try {
      suspended = await isTenantSuspended(await getAdminConnection(), tenantId);
    } catch (probeError) {
      logger.warn('Tenant suspension probe failed; running job anyway', {
        jobId,
        jobName,
        tenantId,
        error: probeError instanceof Error ? probeError.message : String(probeError),
      });
    }
    if (suspended && jobName === MIGRATION_APPLY_JOB) {
      suspended = !await admittedApplyDelivery(await getAdminConnection(), tenantId, data);
    }
    if (suspended) {
      logger.info('Skipping job handler for suspended tenant', {
        jobId,
        jobName,
        tenantId,
        event: 'job_skipped_tenant_suspended',
      });
      return { success: true, result: { skipped: true, reason: 'tenant_suspended' } };
    }
  }

  try {
    // Forwarded handlers perform their own short transactions while staging
    // and polling. Holding an outer tenant transaction across publication and
    // completion waiting can consume every connection in the shared admin pool.
    const invokeHandler = async () => {
      const maybeResult = await runWithWriteOrigin({ kind: 'system' }, () => handler(jobId, {
        ...data,
        tenantId,
        jobExecutionId,
      }));
      if (maybeResult && typeof maybeResult === 'object') {
        return maybeResult as Record<string, unknown>;
      }
      return undefined;
    };
    const result = forwardedJobHandlers.has(jobName) || selfTenantedJobHandlers.has(jobName)
      ? await invokeHandler()
      : await runWithTenant(tenantId, invokeHandler);

    logger.info('Job handler executed successfully', { jobId, jobName });
    return { success: true, ...(result ? { result } : {}) };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    logger.error('Job handler failed', {
      jobId,
      jobName,
      error: errorMessage,
      stack: error instanceof Error ? error.stack : undefined,
    });
    const interruption = INTERRUPTION_ERRORS.get(jobName);
    if (ACTIVITY_RETRYING_JOBS.has(jobName) && (!interruption || error instanceof interruption)) {
      throw error;
    }
    return { success: false, error: errorMessage };
  }
}

/**
 * Update job status activity
 *
 * Updates the status of a job in the database.
 */
export async function updateJobStatus(input: {
  jobId: string;
  tenantId: string;
  status: JobStatus;
  error?: string;
  metadata?: Record<string, unknown>;
}): Promise<void> {
  const { jobId, tenantId, status, error, metadata } = input;

  logger.debug('Updating job status', { jobId, tenantId, status });

  await runWithTenant(tenantId, async (trx) => {
    const db = tenantDb(trx, tenantId);
    // Get current metadata
    const currentJob = await db.table('jobs')
      .where({ job_id: jobId })
      .forUpdate()
      .first('metadata');

    const currentMetadata = currentJob?.metadata
      ? typeof currentJob.metadata === 'string'
        ? JSON.parse(currentJob.metadata)
        : currentJob.metadata
      : {};

    // A recurring schedule reuses one jobs row as its per-fire tracker; a
    // terminal status would make it invisible to schedule reconcilers, which
    // then re-schedule on every pass. pg-boss returns tracker rows to queued
    // after each run — keep parity, and record the run outcome in metadata.
    const isRecurringTracker = Boolean(currentMetadata?.recurring);
    const isTerminal = status === 'completed' || status === 'failed';
    const effectiveStatus = isRecurringTracker && isTerminal ? 'queued' : status;

    // Merge metadata
    const updatedMetadata = {
      ...currentMetadata,
      ...metadata,
      ...(error ? { error } : {}),
      ...(isRecurringTracker && isTerminal
        ? { lastRunStatus: status, lastRunAt: new Date().toISOString() }
        : {}),
    };

    // Update job record
    await db.table('jobs')
      .where({ job_id: jobId })
      .update({
        status: effectiveStatus,
        metadata: JSON.stringify(updatedMetadata),
        updated_at: new Date(),
      });
  });

  logger.debug('Job status updated', { jobId, status });
}

/**
 * Create job detail activity
 *
 * Creates a job detail record for step tracking.
 */
export async function createJobDetail(input: {
  jobId: string;
  tenantId: string;
  stepName: string;
  status: JobStatus;
  metadata?: Record<string, unknown>;
}): Promise<string> {
  const { jobId, tenantId, stepName, status, metadata } = input;

  logger.debug('Creating job detail', { jobId, tenantId, stepName, status });

  const detailId = await runWithTenant(tenantId, async (trx) => {
    const [row] = await tenantDb(trx, tenantId).table('job_details')
      .insert({
        tenant: tenantId,
        job_id: jobId,
        step_name: stepName,
        status,
        result: metadata ? JSON.stringify(metadata) : null,
        processed_at: status === 'pending' ? null : new Date(),
        retry_count: 0,
        updated_at: new Date(),
      })
      .returning<{ detail_id: string }[]>('detail_id');

    return row?.detail_id;
  });

  if (!detailId) {
    throw new Error('Failed to create job detail record');
  }

  logger.debug('Job detail created', { jobId, detailId, stepName });
  return detailId;
}

/**
 * Get job data activity
 *
 * Retrieves the full job data from the database.
 */
export async function getJobData(input: {
  jobId: string;
  tenantId: string;
}): Promise<{
  jobId: string;
  type: string;
  status: JobStatus;
  metadata: Record<string, unknown>;
  createdAt: Date;
} | null> {
  const { jobId, tenantId } = input;

  return runWithTenant(tenantId, async (trx) => {
    const job = await tenantDb(trx, tenantId).table('jobs')
      .where({ job_id: jobId })
      .first();

    if (!job) {
      return null;
    }

    return {
      jobId: job.job_id,
      type: job.type,
      status: job.status as JobStatus,
      metadata: job.metadata
        ? typeof job.metadata === 'string'
          ? JSON.parse(job.metadata)
          : job.metadata
        : {},
      createdAt: job.created_at,
    };
  });
}

/**
 * Export all job activities
 */
export const jobActivities = {
  executeJobHandler,
  updateJobStatus,
  createJobDetail,
  getJobData,
};
