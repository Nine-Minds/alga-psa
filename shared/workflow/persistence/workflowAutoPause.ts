import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import WorkflowRunLogModelV2 from './workflowRunLogModelV2';
import type { WorkflowDefinitionRecord } from './workflowDefinitionModelV2';
import type { WorkflowRunRecord } from './workflowRunModelV2';

/** Runs counted when the workflow stores no explicit minimum. */
export const DEFAULT_AUTO_PAUSE_MIN_RUNS = 10;
/** Failure rate used when the workflow stores no usable threshold. */
export const DEFAULT_AUTO_PAUSE_THRESHOLD = 0.5;

/** Terminal statuses that count as a finished run. CANCELED is neither success nor failure. */
const FINISHED_RUN_STATUSES: string[] = ['SUCCEEDED', 'FAILED'];

export type AutoPauseDetails = {
  failureRate: number;
  failedCount: number;
  finishedCount: number;
  threshold: number;
  minRuns: number;
  triggeredByRunId: string | null;
};

export type AutoPauseDecision = {
  shouldPause: boolean;
  failureRate: number;
  threshold: number;
  minRuns: number;
  finishedCount: number;
  failedCount: number;
};

export const resolveAutoPauseMinRuns = (minRuns: number | null | undefined): number => {
  const parsed = Number(minRuns ?? DEFAULT_AUTO_PAUSE_MIN_RUNS);
  if (!Number.isFinite(parsed) || parsed < 1) {
    return DEFAULT_AUTO_PAUSE_MIN_RUNS;
  }
  return Math.floor(parsed);
};

export const resolveAutoPauseThreshold = (threshold: number | string | null | undefined): number => {
  // Postgres `decimal` arrives as a string through node-postgres.
  const parsed = Number(threshold);
  if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 1) {
    return DEFAULT_AUTO_PAUSE_THRESHOLD;
  }
  return parsed;
};

/**
 * Pure threshold check, split out so the arithmetic is unit-testable without a database.
 * A window shorter than `minRuns` is not enough evidence to pause on.
 */
export function computeAutoPauseDecision(params: {
  threshold: number | string | null | undefined;
  minRuns: number | null | undefined;
  finishedCount: number;
  failedCount: number;
}): AutoPauseDecision {
  const threshold = resolveAutoPauseThreshold(params.threshold);
  const minRuns = resolveAutoPauseMinRuns(params.minRuns);
  const finishedCount = Math.max(Number(params.finishedCount) || 0, 0);
  const failedCount = Math.max(Number(params.failedCount) || 0, 0);
  const failureRate = finishedCount > 0 ? failedCount / finishedCount : 0;

  return {
    shouldPause: finishedCount >= minRuns && failureRate >= threshold,
    failureRate,
    threshold,
    minRuns,
    finishedCount,
    failedCount,
  };
}

export type AutoPauseStatePatch = {
  auto_pause_eval_from?: string;
  auto_paused_at?: string | null;
  auto_pause_details?: Record<string, unknown> | null;
};

/**
 * The auto-pause bookkeeping that must accompany every write of `is_paused` or
 * `auto_pause_on_failure` (settings card, toolbar, automation hub, bundle import).
 *
 * Resuming reopens the evaluation window and clears the recorded reason, so the
 * failures that paused the workflow cannot pause it again on the next failure;
 * switching the toggle on opens the window too, so failures that predate the
 * setting never trip it the moment it is enabled.
 */
export function buildAutoPauseStatePatch(params: {
  wasPaused?: boolean | null;
  nextPaused?: boolean | null;
  wasEnabled?: boolean | null;
  nextEnabled?: boolean | null;
  now?: string;
}): AutoPauseStatePatch {
  const isResuming = Boolean(params.wasPaused) && !params.nextPaused;
  const isEnabling = !params.wasEnabled && Boolean(params.nextEnabled);
  if (!isResuming && !isEnabling) {
    return {};
  }

  const evalFrom = params.now ?? new Date().toISOString();
  return isResuming
    ? { auto_pause_eval_from: evalFrom, auto_paused_at: null, auto_pause_details: null }
    : { auto_pause_eval_from: evalFrom };
}

export type EvaluateWorkflowAutoPauseResult = {
  paused: boolean;
  reason?: 'no_tenant' | 'workflow_missing' | 'disabled' | 'already_paused' | 'below_min_runs' | 'below_threshold';
  details?: AutoPauseDetails;
};

/**
 * Enforces the designer's "auto-pause on failure" setting after a run finished FAILED.
 *
 * Looks only at the most recent `minRuns` finished runs, and only at runs started
 * after the last resume (`auto_pause_eval_from`), so resuming a workflow is not
 * undone by the failures that paused it. Every query is tenant-scoped.
 */
export async function evaluateWorkflowAutoPause(
  knex: Knex,
  tenantId: string | null | undefined,
  workflowId: string,
  options: { triggeredByRunId?: string | null } = {}
): Promise<EvaluateWorkflowAutoPauseResult> {
  const tenant = String(tenantId ?? '').trim();
  if (!tenant || !workflowId) {
    return { paused: false, reason: 'no_tenant' };
  }

  const workflow = await tenantDb(knex, tenant)
    .table<WorkflowDefinitionRecord>('workflow_definitions')
    .where({ workflow_id: workflowId })
    .first();
  if (!workflow) {
    return { paused: false, reason: 'workflow_missing' };
  }
  if (!workflow.auto_pause_on_failure) {
    return { paused: false, reason: 'disabled' };
  }
  if (workflow.is_paused) {
    return { paused: false, reason: 'already_paused' };
  }

  const minRuns = resolveAutoPauseMinRuns(workflow.failure_rate_min_runs);
  const evalFrom = workflow.auto_pause_eval_from ?? null;

  const recentRuns = await tenantDb(knex, tenant)
    .table<WorkflowRunRecord>('workflow_runs')
    .where({ workflow_id: workflowId })
    .whereIn('status', FINISHED_RUN_STATUSES)
    .modify((builder) => {
      if (evalFrom) {
        builder.where('started_at', '>=', evalFrom);
      }
    })
    .orderBy('started_at', 'desc')
    .limit(minRuns)
    .select('status');

  const decision = computeAutoPauseDecision({
    threshold: workflow.failure_rate_threshold,
    minRuns: workflow.failure_rate_min_runs,
    finishedCount: recentRuns.length,
    failedCount: recentRuns.filter((run: Pick<WorkflowRunRecord, 'status'>) => run.status === 'FAILED').length,
  });

  if (!decision.shouldPause) {
    return {
      paused: false,
      reason: decision.finishedCount < decision.minRuns ? 'below_min_runs' : 'below_threshold',
    };
  }

  const triggeredByRunId = options.triggeredByRunId ?? null;
  const details: AutoPauseDetails = {
    failureRate: decision.failureRate,
    failedCount: decision.failedCount,
    finishedCount: decision.finishedCount,
    threshold: decision.threshold,
    minRuns: decision.minRuns,
    triggeredByRunId,
  };

  // `is_paused = false` in the predicate keeps concurrent workers from pausing twice.
  const pausedRows = await tenantDb(knex, tenant)
    .table<WorkflowDefinitionRecord>('workflow_definitions')
    .where({ workflow_id: workflowId, is_paused: false })
    .update({
      is_paused: true,
      auto_paused_at: new Date().toISOString(),
      auto_pause_details: details,
      updated_at: new Date().toISOString(),
    })
    .returning('workflow_id');

  if (!pausedRows.length) {
    return { paused: false, reason: 'already_paused' };
  }

  if (triggeredByRunId) {
    // The audit record: auditWorkflowEvent needs an AuthUser, and the temporal
    // worker has none, so the run log carries the explanation.
    await WorkflowRunLogModelV2.create(knex, {
      run_id: triggeredByRunId,
      tenant,
      level: 'WARN',
      message: `Workflow auto-paused: ${decision.failedCount} of ${decision.finishedCount} recent runs failed`,
      context_json: { reason: 'auto_pause_on_failure', ...details },
      source: 'runtime',
    });
  }

  return { paused: true, details };
}
