import {
  proxyActivities,
  defineSignal,
  defineQuery,
  setHandler,
  log,
  sleep,
  workflowInfo,
  ApplicationFailure,
} from '@temporalio/workflow';
import type { JobStatus } from '../types/job.js';

/**
 * Input for the generic job workflow
 */
export interface GenericJobInput {
  /** The job ID in our database */
  jobId: string;
  /** The job type/name */
  jobName: string;
  /** The tenant ID */
  tenantId: string;
  /** The job data */
  data: Record<string, unknown>;
}

/**
 * Result from the generic job workflow
 */
export interface GenericJobResult {
  /** Whether the job succeeded */
  success: boolean;
  /** The job ID */
  jobId: string;
  /** Error message if failed */
  error?: string;
  /** Result data from the handler */
  result?: Record<string, unknown>;
  /** When the job completed */
  completedAt: string;
}

/**
 * State of the generic job workflow
 */
export interface GenericJobState {
  /** Current step in the workflow */
  step: 'initializing' | 'executing' | 'completed' | 'failed';
  /** Progress percentage (0-100) */
  progress: number;
  /** Error message if any */
  error?: string;
  /** Start time */
  startedAt?: string;
  /** Completion time */
  completedAt?: string;
}

/**
 * Signal to cancel the job
 */
export interface CancelJobSignal {
  reason: string;
  cancelledBy?: string;
}

/**
 * Signal to update job progress
 */
export interface UpdateProgressSignal {
  progress: number;
  message?: string;
}

// Define activity proxies
const activities = proxyActivities<{
  executeJobHandler(input: {
    jobId: string;
    jobName: string;
    tenantId: string;
    jobExecutionId: string;
    data: Record<string, unknown>;
  }): Promise<{ success: boolean; error?: string; result?: Record<string, unknown> }>;
  updateJobStatus(input: {
    jobId: string;
    tenantId: string;
    status: JobStatus;
    error?: string;
    metadata?: Record<string, unknown>;
  }): Promise<void>;
  createJobDetail(input: {
    jobId: string;
    tenantId: string;
    stepName: string;
    status: JobStatus;
    metadata?: Record<string, unknown>;
  }): Promise<string>;
}>({
  startToCloseTimeout: '10m',
  retry: {
    maximumAttempts: 3,
    backoffCoefficient: 2.0,
    initialInterval: '1s',
    maximumInterval: '30s',
  },
});

// KB imports hold a row lock while parsing and creating one article. Two
// attempts cover a transient worker/activity failure without allowing the
// generic three-attempt policy to keep an expensive bad input alive longer.
// The name is inlined to keep the workflow bundle independent of jobs package
// runtime modules (and avoid a worker dependency cycle).
const KB_ARTICLE_IMPORT_JOB = 'kb-article-import';
const kbArticleImportActivities = proxyActivities<{
  executeJobHandler(input: {
    jobId: string;
    jobName: string;
    tenantId: string;
    jobExecutionId: string;
    data: Record<string, unknown>;
  }): Promise<{ success: boolean; error?: string; result?: Record<string, unknown> }>;
}>({
  startToCloseTimeout: '10m',
  retry: {
    maximumAttempts: 2,
    backoffCoefficient: 2.0,
    initialInterval: '1s',
    maximumInterval: '30s',
  },
});

// AMP preparation converts and validates a whole source export in this
// worker. The benchmark's 2-CPU container converts 0.125 MB of source per
// second, so the largest input the storage upload limit allows needs over an
// hour: the generic 10-minute activity timeout would kill it mid-conversion.
// Two attempts, because the job is restartable from its stored sources but an
// input that exhausts the memory ceiling will exhaust it again.
// The workflow gets the same four hours for all of its attempts — the runner
// reads the handler's declared `timeoutMs` instead of the one hour it used to
// hard-code — and the conversion's own three-hour backstop is what leaves room
// inside that budget for the second attempt.
const MIGRATION_PREPARE_JOB = 'migration_prepare';
const migrationPrepareActivities = proxyActivities<{
  executeJobHandler(input: {
    jobId: string;
    jobName: string;
    tenantId: string;
    jobExecutionId: string;
    data: Record<string, unknown>;
  }): Promise<{ success: boolean; error?: string; result?: Record<string, unknown> }>;
}>({
  startToCloseTimeout: '4h',
  retry: {
    maximumAttempts: 2,
    backoffCoefficient: 2.0,
    initialInterval: '5s',
    maximumInterval: '60s',
  },
});

// A pull has no total limit of its own (FR25): a 500,000-record account at the
// rate one real source answered is most of a day, and the idle timeout inside
// the handler is what ends a pull that has stopped making progress. The
// activity therefore gets a generous start-to-close and heartbeats with its
// checkpoint, so a lost worker is noticed in minutes rather than hours and the
// retry resumes from the last stored batch instead of starting over.
const MIGRATION_PULL_JOB = 'migration_pull';
const migrationPullActivities = proxyActivities<Pick<typeof activities, 'executeJobHandler'>>({
  startToCloseTimeout: '24h',
  heartbeatTimeout: '5m',
  retry: { maximumAttempts: 4, initialInterval: '30s', maximumInterval: '5m', backoffCoefficient: 2 },
});

// Apply resumes committed records through its identity ledger. Heartbeats
// detect a lost worker promptly; the workflow budget covers all three attempts.
const MIGRATION_APPLY_JOB = 'migration_apply';
const migrationApplyActivities = proxyActivities<Pick<typeof activities, 'executeJobHandler'>>({
  startToCloseTimeout: '4h',
  heartbeatTimeout: '2m',
  retry: { maximumAttempts: 3, initialInterval: '1m', maximumInterval: '2m', backoffCoefficient: 2 },
});

// A Salesbuildr sync stops itself after 20 minutes and leaves a cursor, so 30
// is a backstop rather than the limit it normally meets. Cancellation reaches an
// activity with a heartbeat, and the SDK sends those at most every 80% of the
// heartbeat timeout, so the timeout is short: 30 seconds stops a cancelled run,
// and finds a lost worker, within that. The second attempt resumes from the
// cursor.
const SALESBUILDR_SYNC_JOB = 'salesbuildr-sync';
const salesbuildrSyncActivities = proxyActivities<Pick<typeof activities, 'executeJobHandler'>>({
  startToCloseTimeout: '30m',
  heartbeatTimeout: '30s',
  retry: { maximumAttempts: 2, initialInterval: '30s', maximumInterval: '1m', backoffCoefficient: 2 },
});

// A tenant export reads one snapshot, copies its files and writes the package
// in this worker. Two hours is room for the largest package (1 GiB) at a slow
// store; the heartbeat notices a lost worker long before that. An attempt that
// was lost starts over from a new snapshot, so three attempts cover an export
// that meets a rolling deployment twice. Options are not part of a run's
// history: a run started on the older options replays unchanged.
const TENANT_EXPORT_JOB = 'tenant_export';
const tenantExportActivities = proxyActivities<Pick<typeof activities, 'executeJobHandler'>>({
  startToCloseTimeout: '2h',
  heartbeatTimeout: '2m',
  // A cancelled run stays open until the worker has removed the export's files
  // and recorded it as cancelled; closing first would leave it `running`.
  cancellationType: 'WAIT_CANCELLATION_COMPLETED',
  retry: { maximumAttempts: 3, initialInterval: '30s', maximumInterval: '2m', backoffCoefficient: 2 },
});

// Define signals
export const cancelJobSignal = defineSignal<[CancelJobSignal]>('cancelJob');
export const updateProgressSignal = defineSignal<[UpdateProgressSignal]>('updateProgress');

// Define queries
export const getJobStateQuery = defineQuery<GenericJobState>('getJobState');

/**
 * Generic job workflow that wraps any job handler
 *
 * This workflow provides Temporal's durability and observability
 * while executing jobs through the standard handler interface.
 * It allows any registered job handler to be executed as a Temporal
 * workflow, gaining features like:
 * - Automatic retries with configurable backoff
 * - Workflow state queries
 * - Cancellation via signals
 * - Progress tracking
 * - Comprehensive logging and tracing
 */
export async function genericJobWorkflow(
  input: GenericJobInput
): Promise<GenericJobResult> {
  const { jobId, jobName, tenantId, data } = input;

  // Initialize workflow state
  let state: GenericJobState = {
    step: 'initializing',
    progress: 0,
  };

  let cancelled = false;
  let cancelReason = '';

  // Set up signal handlers
  setHandler(cancelJobSignal, (signal: CancelJobSignal) => {
    log.info('Received cancel signal', {
      jobId,
      reason: signal.reason,
      cancelledBy: signal.cancelledBy,
    });
    cancelled = true;
    cancelReason = signal.reason;
    state.step = 'failed';
    state.error = `Cancelled: ${signal.reason}`;
  });

  setHandler(updateProgressSignal, (signal: UpdateProgressSignal) => {
    log.info('Received progress update', {
      jobId,
      progress: signal.progress,
      message: signal.message,
    });
    state.progress = signal.progress;
  });

  // Set up query handler
  setHandler(getJobStateQuery, () => state);

  try {
    log.info('Starting generic job workflow', {
      jobId,
      jobName,
      tenantId,
      workflowId: workflowInfo().workflowId,
    });

    state.startedAt = new Date().toISOString();

    // Check for cancellation
    if (cancelled) {
      throw new Error(`Job cancelled: ${cancelReason}`);
    }

    // Update job status to processing
    state.step = 'executing';
    state.progress = 10;

    // Status/detail tracking is bookkeeping — it must never block the actual
    // job (a broken tracker row once kept handlers from running for 9 days
    // while every run looked green).
    try {
      await activities.updateJobStatus({
        jobId,
        tenantId,
        status: 'processing' as JobStatus,
        metadata: { workflowId: workflowInfo().workflowId },
      });

      // Create a job detail for the execution start
      await activities.createJobDetail({
        jobId,
        tenantId,
        stepName: 'execution_started',
        status: 'processing',
        metadata: {
          jobName,
          workflowId: workflowInfo().workflowId,
          startedAt: state.startedAt,
        },
      });
    } catch (bookkeepingError) {
      log.warn('Job bookkeeping failed before handler execution; continuing', {
        jobId,
        jobName,
        error:
          bookkeepingError instanceof Error
            ? bookkeepingError.message
            : String(bookkeepingError),
      });
    }

    state.progress = 20;

    // Check for cancellation again
    if (cancelled) {
      throw new Error(`Job cancelled: ${cancelReason}`);
    }

    // Execute the job handler
    log.info('Executing job handler', { jobId, jobName });

    const handlerActivities = jobName === KB_ARTICLE_IMPORT_JOB
      ? kbArticleImportActivities
      : jobName === MIGRATION_PREPARE_JOB
        ? migrationPrepareActivities
        : jobName === MIGRATION_PULL_JOB
          ? migrationPullActivities
          : jobName === MIGRATION_APPLY_JOB
            ? migrationApplyActivities
            : jobName === SALESBUILDR_SYNC_JOB
              ? salesbuildrSyncActivities
              : jobName === TENANT_EXPORT_JOB
                ? tenantExportActivities
                : activities;
    const result = await handlerActivities.executeJobHandler({
      jobId,
      jobName,
      tenantId,
      jobExecutionId: workflowInfo().runId,
      data,
    });

    state.progress = 90;

    if (!result.success) {
      throw new Error(result.error || 'Job handler returned failure');
    }

    // Update job status to completed
    state.step = 'completed';
    state.progress = 100;
    state.completedAt = new Date().toISOString();

    try {
      await activities.updateJobStatus({
        jobId,
        tenantId,
        status: 'completed' as JobStatus,
        metadata: {
          workflowId: workflowInfo().workflowId,
          completedAt: state.completedAt,
        },
      });

      // Create a job detail for the execution completion
      await activities.createJobDetail({
        jobId,
        tenantId,
        stepName: 'execution_completed',
        status: 'completed',
        metadata: {
          jobName,
          workflowId: workflowInfo().workflowId,
          completedAt: state.completedAt,
          result: result.result,
        },
      });
    } catch (bookkeepingError) {
      log.warn('Job bookkeeping failed after successful handler run', {
        jobId,
        jobName,
        error:
          bookkeepingError instanceof Error
            ? bookkeepingError.message
            : String(bookkeepingError),
      });
    }

    log.info('Generic job workflow completed successfully', {
      jobId,
      jobName,
      duration: Date.now() - new Date(state.startedAt!).getTime(),
    });

    return {
      success: true,
      jobId,
      result: result.result,
      completedAt: state.completedAt,
    };
  } catch (error) {
    state.step = 'failed';
    state.error = error instanceof Error ? error.message : String(error);
    state.completedAt = new Date().toISOString();

    log.error('Generic job workflow failed', {
      jobId,
      jobName,
      error: state.error,
    });

    // Update job status to failed
    try {
      await activities.updateJobStatus({
        jobId,
        tenantId,
        status: 'failed' as JobStatus,
        error: state.error,
        metadata: {
          workflowId: workflowInfo().workflowId,
          failedAt: state.completedAt,
        },
      });

      // Create a job detail for the failure
      await activities.createJobDetail({
        jobId,
        tenantId,
        stepName: 'execution_failed',
        status: 'failed',
        metadata: {
          jobName,
          workflowId: workflowInfo().workflowId,
          error: state.error,
          failedAt: state.completedAt,
        },
      });
    } catch (updateError) {
      log.error('Failed to update job status on error', {
        jobId,
        updateError: updateError instanceof Error ? updateError.message : String(updateError),
      });
    }

    // Fail the workflow so the run is visible as FAILED in Temporal (returning
    // a failure-shaped result showed every broken run as COMPLETED, which hid
    // a multi-day outage). ApplicationFailure closes the run cleanly — the
    // wedged-in-Running hazard only applies to non-Temporal errors, which fail
    // the workflow task and retry forever.
    throw ApplicationFailure.create({
      message: state.error ?? 'Job handler failed',
      type: 'GenericJobFailure',
      nonRetryable: true,
      details: [{ jobId, jobName, completedAt: state.completedAt }],
    });
  }
}
