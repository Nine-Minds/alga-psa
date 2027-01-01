import type { Knex } from 'knex';
import { createHash } from 'crypto';

import logger from '@alga-psa/core/logger';
import {
  WorkflowDefinitionModelV2,
  WorkflowDefinitionVersionModelV2,
  WorkflowRunModelV2,
  evaluateWorkflowAutoPause,
  type WorkflowDefinitionVersionRecord,
} from '@alga-psa/workflows/persistence';
import type { WorkflowRunRecord } from '../persistence/workflowRunModelV2';
import {
  WorkflowRuntimeV2,
  getSchemaRegistry,
  initializeWorkflowRuntimeV2,
} from '@alga-psa/workflows/runtime/core';
import { startWorkflowRuntimeV2TemporalRun } from './workflowRuntimeV2Temporal';
import { WORKFLOW_RUNTIME_V2_SEMANTICS_VERSION } from './workflowRuntimeV2Semantics';
import { workflowTenantTable } from './workflowTenantDb';

const WORKFLOW_RUN_TRIGGER_FIRE_KEY_UNIQUE = 'workflow_runs_trigger_fire_key_unique';

const hashDefinition = (definition: unknown): string | null => {
  try {
    return createHash('sha256').update(JSON.stringify(definition ?? null)).digest('hex');
  } catch {
    return null;
  }
};

export type WorkflowRunLaunchRequest = {
  workflowId: string;
  tenantId: string | null;
  payload: Record<string, unknown>;
  workflowVersion?: number | null;
  triggerType?: 'event' | 'schedule' | 'recurring' | 'date' | null;
  triggerMetadata?: Record<string, unknown> | null;
  triggerFireKey?: string | null;
  eventType?: string | null;
  sourcePayloadSchemaRef?: string | null;
  triggerMappingApplied?: boolean;
  executionKey?: string;
  /**
   * How long to wait for the workflow engine connection. Interactive starts pass
   * INTERACTIVE_ENGINE_CONNECT_TIMEOUT_MS so an unreachable engine is reported in seconds;
   * background triggers keep the client default.
   */
  engineConnectTimeoutMs?: number;
  /**
   * For a caller retrying its own `triggerFireKey`: return the run that key already
   * has before pause and concurrency are checked (the run was admitted once and
   * would otherwise block itself), and start it if the engine never received it.
   * Engine hand-offs of one run are then serialized, and may end in
   * {@link WorkflowRunStartPendingError}.
   */
  resumeExistingRun?: boolean;
};

/** Engine connect deadline for runs someone is waiting on (an in-cluster connect takes well under 1s). */
export const INTERACTIVE_ENGINE_CONNECT_TIMEOUT_MS = 3000;

export type WorkflowRunLaunchResult = {
  runId: string;
  workflowVersion: number;
  created: boolean;
};

type WorkflowRunLaunchFailureRequest = {
  workflowId: string;
  workflowVersion: number;
  tenantId: string | null;
  payload: Record<string, unknown>;
  triggerType?: 'event' | 'schedule' | 'recurring' | 'date' | null;
  triggerMetadata?: Record<string, unknown> | null;
  triggerFireKey?: string | null;
  eventType?: string | null;
  sourcePayloadSchemaRef?: string | null;
  triggerMappingApplied?: boolean;
  definitionHash?: string | null;
  runtimeSemanticsVersion?: string | null;
  message: string;
  details?: unknown;
};

export type WorkflowRunLaunchFailureReason = 'runtime_unavailable' | 'launch_failed';

// Connection-level failures from the Temporal client (gRPC UNAVAILABLE/DEADLINE_EXCEEDED,
// DNS resolution, refused sockets). They mean the workflow engine could not be reached,
// not that the workflow itself is wrong.
const RUNTIME_UNAVAILABLE_PATTERNS: RegExp[] = [
  /failed to connect before the deadline/i,
  /\bUNAVAILABLE\b/,
  /\bDEADLINE_EXCEEDED\b/,
  /\bECONNREFUSED\b/,
  /\bECONNRESET\b/,
  /\bETIMEDOUT\b/,
  /\bENOTFOUND\b/,
  /\bEAI_AGAIN\b/,
  /getaddrinfo/i,
  /name resolution failed/i,
  /no connection established/i,
];

export const classifyWorkflowRunLaunchFailure = (error: unknown): WorkflowRunLaunchFailureReason => {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  return RUNTIME_UNAVAILABLE_PATTERNS.some((pattern) => pattern.test(message))
    ? 'runtime_unavailable'
    : 'launch_failed';
};

/**
 * Thrown when a run record was created but the workflow engine did not accept it.
 * The run is already marked FAILED; `runId` lets callers point people at it.
 * Keeps the underlying error's message so existing callers and logs see the same text.
 */
export class WorkflowRunLaunchError extends Error {
  readonly runId: string;
  readonly workflowVersion: number;
  readonly reason: WorkflowRunLaunchFailureReason;

  constructor(params: { runId: string; workflowVersion: number; cause: unknown }) {
    const causeMessage = params.cause instanceof Error
      ? params.cause.message
      : 'Failed to start Temporal workflow runtime';
    super(causeMessage, { cause: params.cause });
    this.name = 'WorkflowRunLaunchError';
    this.runId = params.runId;
    this.workflowVersion = params.workflowVersion;
    this.reason = classifyWorkflowRunLaunchFailure(params.cause);
  }
}

export const isWorkflowRunLaunchError = (error: unknown): error is WorkflowRunLaunchError =>
  error instanceof WorkflowRunLaunchError;

/**
 * Only for `resumeExistingRun` callers: nobody can say yet whether the engine has
 * the run, because another attempt is handing it over, or an earlier one may have
 * before the engine became unreachable. The run is left as it was; ask again later.
 */
export class WorkflowRunStartPendingError extends Error {
  constructor(readonly runId: string) {
    super('The workflow run has not been confirmed by the engine yet');
    this.name = 'WorkflowRunStartPendingError';
  }
}

async function resolveVersionRecord(
  knex: Knex,
  tenant: string,
  workflowId: string,
  workflowVersion?: number | null
): Promise<WorkflowDefinitionVersionRecord | null> {
  if (workflowVersion) {
    return WorkflowDefinitionVersionModelV2.getByWorkflowAndVersion(knex, workflowId, workflowVersion, tenant);
  }
  const versions = await WorkflowDefinitionVersionModelV2.listByWorkflow(knex, workflowId, tenant);
  return versions[0] ?? null;
}

const isTriggerFireKeyDuplicateError = (error: unknown): boolean => {
  const candidate = error as { code?: string; constraint?: string } | null;
  if (candidate?.code !== '23505' || typeof candidate.constraint !== 'string') {
    return false;
  }
  return (
    candidate.constraint === WORKFLOW_RUN_TRIGGER_FIRE_KEY_UNIQUE ||
    candidate.constraint.startsWith(`${WORKFLOW_RUN_TRIGGER_FIRE_KEY_UNIQUE}_`)
  );
};

export { buildEventTriggerFireKey } from './workflowEventTriggerFireKey';

/**
 * Enforces the workflow's auto-pause setting after a failed run. Never throws:
 * the failure the caller is reporting must not be masked by the pause check.
 */
async function applyWorkflowAutoPause(
  knex: Knex,
  tenantId: string | null | undefined,
  workflowId: string,
  runId: string
): Promise<void> {
  if (!tenantId) return;
  try {
    await evaluateWorkflowAutoPause(knex, tenantId, workflowId, { triggeredByRunId: runId });
  } catch (error) {
    logger.warn('Workflow auto-pause evaluation failed', { runId, workflowId, error });
  }
}

export async function recordFailedWorkflowRunLaunch(
  knex: Knex,
  request: WorkflowRunLaunchFailureRequest
): Promise<WorkflowRunLaunchResult> {
  if (request.triggerFireKey) {
    const existingRun = await WorkflowRunModelV2.getByTriggerFireKey(knex, request.triggerFireKey, request.tenantId);
    if (existingRun) {
      return {
        runId: existingRun.run_id,
        workflowVersion: existingRun.workflow_version,
        created: false,
      };
    }
  }

  const now = new Date().toISOString();
  const run = await WorkflowRunModelV2.create(knex, {
    workflow_id: request.workflowId,
    workflow_version: request.workflowVersion,
    tenant: request.tenantId,
    status: 'FAILED',
    node_path: null,
    input_json: request.payload,
    trigger_type: request.triggerType ?? null,
    trigger_metadata_json: request.triggerMetadata ?? null,
    trigger_fire_key: request.triggerFireKey ?? null,
    event_type: request.eventType ?? null,
    source_payload_schema_ref: request.sourcePayloadSchemaRef ?? null,
    trigger_mapping_applied: request.triggerMappingApplied ?? false,
    definition_hash: request.definitionHash ?? null,
    runtime_semantics_version: request.runtimeSemanticsVersion ?? null,
    error_json: {
      message: request.message,
      stage: 'launch',
      ...(request.details !== undefined ? { details: request.details } : {})
    },
    started_at: now,
    completed_at: now
  });

  await applyWorkflowAutoPause(knex, request.tenantId, request.workflowId, run.run_id);

  return {
    runId: run.run_id,
    workflowVersion: run.workflow_version,
    created: true,
  };
}

type RecordedRun = {
  runId: string;
  tenant: string | null | undefined;
  workflowVersion: number;
  triggerType: 'event' | 'schedule' | 'recurring' | 'date' | null;
};

/**
 * One engine start. Resolves to null once the engine has the run. A refusal marks
 * the run FAILED and is returned, not thrown, so a surrounding transaction commits
 * that mark. `resumed` means an earlier attempt recorded the run.
 */
async function requestEngineStart(
  knex: Knex,
  request: WorkflowRunLaunchRequest,
  run: RecordedRun,
  resumed: boolean
): Promise<WorkflowRunLaunchError | WorkflowRunStartPendingError | null> {
  const { runId, tenant, workflowVersion, triggerType } = run;
  const executionKey = request.executionKey ?? `launch-${request.workflowId}-${Date.now()}`;
  try {
    const temporalStart = await startWorkflowRuntimeV2TemporalRun({
      runId,
      tenantId: request.tenantId ?? null,
      workflowId: request.workflowId,
      workflowVersion,
      triggerType,
      executionKey,
    }, { connectTimeoutMs: request.engineConnectTimeoutMs });
    await WorkflowRunModelV2.update(knex, runId, {
      temporal_workflow_id: temporalStart.workflowId,
      // Absent when the engine already had the run.
      ...(temporalStart.firstExecutionRunId ? { temporal_run_id: temporalStart.firstExecutionRunId } : {}),
    }, tenant);
    return null;
  } catch (error) {
    const launchError = new WorkflowRunLaunchError({ runId, workflowVersion, cause: error });
    if (resumed && launchError.reason === 'runtime_unavailable') {
      return new WorkflowRunStartPendingError(runId);
    }
    await WorkflowRunModelV2.update(knex, runId, {
      status: 'FAILED',
      completed_at: new Date().toISOString(),
      error_json: {
        message: error instanceof Error ? error.message : 'Failed to start Temporal workflow runtime',
        stage: 'launch',
        details: error instanceof Error
          ? { name: error.name, stack: error.stack }
          : { raw: error }
      }
    }, tenant);
    return launchError;
  }
}

/**
 * Lets one attempt at a time hand a run to the engine, so a losing attempt can
 * never mark FAILED a run that another one is starting or has started.
 */
async function requestExclusiveEngineStart(
  knex: Knex,
  request: WorkflowRunLaunchRequest,
  run: RecordedRun,
  resumed: boolean
): Promise<WorkflowRunLaunchError | WorkflowRunStartPendingError | null> {
  return knex.transaction(async (trx) => {
    const { rows } = await trx.raw(
      'SELECT pg_try_advisory_xact_lock(hashtextextended(?, 0)) AS locked',
      [`workflow-run-start:${run.runId}`]
    );
    if (!rows[0].locked) {
      return new WorkflowRunStartPendingError(run.runId);
    }
    const current = await WorkflowRunModelV2.getById(trx, run.runId, run.tenant);
    if (current?.temporal_workflow_id) return null;
    if (current?.status === 'FAILED' || current?.status === 'CANCELED') {
      return new WorkflowRunLaunchError({
        runId: run.runId,
        workflowVersion: run.workflowVersion,
        cause: new Error(`The workflow run already ended as ${current.status}`),
      });
    }
    return requestEngineStart(trx, request, run, resumed);
  });
}

/** Hands a recorded run to the workflow engine; marks it FAILED if the engine will not take it. */
async function startRunInEngine(
  knex: Knex,
  request: WorkflowRunLaunchRequest,
  run: RecordedRun,
  { resumed }: { resumed: boolean }
): Promise<void> {
  const failure = request.resumeExistingRun
    ? await requestExclusiveEngineStart(knex, request, run, resumed)
    : await requestEngineStart(knex, request, run, resumed);
  if (!failure) return;
  if (isWorkflowRunLaunchError(failure)) {
    await applyWorkflowAutoPause(knex, run.tenant, request.workflowId, run.runId);
  }
  throw failure;
}

/** The result for a fire key that already has a run; a resuming caller also starts an unstarted one. */
async function adoptExistingRun(
  knex: Knex,
  request: WorkflowRunLaunchRequest,
  tenant: string | null | undefined,
  existingRun: WorkflowRunRecord
): Promise<WorkflowRunLaunchResult> {
  if (request.resumeExistingRun && existingRun.status === 'RUNNING' && !existingRun.temporal_workflow_id) {
    await startRunInEngine(knex, request, {
      runId: existingRun.run_id,
      tenant,
      workflowVersion: existingRun.workflow_version,
      triggerType: existingRun.trigger_type ?? null,
    }, { resumed: true });
  }
  return {
    runId: existingRun.run_id,
    workflowVersion: existingRun.workflow_version,
    created: false,
  };
}

export async function launchPublishedWorkflowRun(
  knex: Knex,
  request: WorkflowRunLaunchRequest
): Promise<WorkflowRunLaunchResult> {
  initializeWorkflowRuntimeV2();

  if (request.resumeExistingRun && request.triggerFireKey && request.tenantId) {
    const existingRun = await WorkflowRunModelV2.getByTriggerFireKey(knex, request.triggerFireKey, request.tenantId);
    if (existingRun) {
      return adoptExistingRun(knex, request, request.tenantId, existingRun);
    }
  }

  const workflow = await WorkflowDefinitionModelV2.getById(knex, request.tenantId ?? '', request.workflowId);
  if (!workflow) {
    throw new Error('Workflow not found');
  }
  if (workflow.is_paused) {
    throw new Error('Workflow is paused');
  }
  if (workflow.concurrency_limit) {
    const activeCount = await workflowTenantTable(knex, workflow.tenant, 'workflow_runs')
      .where({ workflow_id: request.workflowId })
      .whereIn('status', ['RUNNING', 'WAITING'])
      .count('* as count')
      .first();
    const current = Number((activeCount as { count?: string | number } | undefined)?.count ?? 0);
    if (current >= workflow.concurrency_limit) {
      throw new Error('Workflow concurrency limit reached');
    }
  }

  // Every lookup below is tenant-scoped so Citus routes it to one shard; an
  // unscoped workflow_id/run_id lookup fans out to every shard and opens
  // internal connections against the shared connection budget.
  const tenant = workflow.tenant;

  const versionRecord = await resolveVersionRecord(knex, tenant, request.workflowId, request.workflowVersion);
  if (!versionRecord) {
    throw new Error('Workflow has no published versions');
  }

  const definition = versionRecord.definition_json as Record<string, unknown> | null;
  const definitionHash = hashDefinition(definition);
  const schemaRefFromDefinition = definition?.payloadSchemaRef;
  const schemaRef =
    typeof schemaRefFromDefinition === 'string'
      ? schemaRefFromDefinition
      : (typeof workflow.payload_schema_ref === 'string' ? workflow.payload_schema_ref : null);

  const schemaRegistry = getSchemaRegistry();
  if (schemaRef && schemaRegistry.has(schemaRef)) {
    const validation = schemaRegistry.get(schemaRef).safeParse(request.payload);
    if (!validation.success) {
      await recordFailedWorkflowRunLaunch(knex, {
        workflowId: request.workflowId,
        workflowVersion: versionRecord.version,
        tenantId: request.tenantId,
        payload: request.payload,
        triggerType: request.triggerType ?? null,
        triggerMetadata: request.triggerMetadata ?? null,
        triggerFireKey: request.triggerFireKey ?? null,
        eventType: request.eventType ?? null,
        sourcePayloadSchemaRef: request.sourcePayloadSchemaRef ?? null,
        triggerMappingApplied: request.triggerMappingApplied,
        definitionHash,
        runtimeSemanticsVersion: WORKFLOW_RUNTIME_V2_SEMANTICS_VERSION,
        message: 'Workflow payload failed validation',
        details: {
          issues: validation.error.issues
        }
      });
      throw new Error('Workflow payload failed validation');
    }
  }

  if (request.triggerFireKey) {
    const existingRun = await WorkflowRunModelV2.getByTriggerFireKey(knex, request.triggerFireKey, tenant);
    if (existingRun) {
      return adoptExistingRun(knex, request, tenant, existingRun);
    }
  }

  const runtime = new WorkflowRuntimeV2();
  let runId: string;

  try {
    runId = await runtime.startRun(knex, {
      workflowId: request.workflowId,
      version: versionRecord.version,
      payload: request.payload,
      tenantId: request.tenantId,
      triggerType: request.triggerType ?? null,
      triggerMetadata: request.triggerMetadata ?? null,
      triggerFireKey: request.triggerFireKey ?? null,
      eventType: request.eventType ?? null,
      sourcePayloadSchemaRef: request.sourcePayloadSchemaRef ?? null,
      triggerMappingApplied: Boolean(request.triggerMappingApplied),
      definitionHash,
      runtimeSemanticsVersion: WORKFLOW_RUNTIME_V2_SEMANTICS_VERSION
    });
  } catch (error) {
    if (!request.triggerFireKey || !isTriggerFireKeyDuplicateError(error)) {
      throw error;
    }

    const existingRun = await WorkflowRunModelV2.getByTriggerFireKey(knex, request.triggerFireKey, tenant);
    if (!existingRun) {
      throw error;
    }
    return adoptExistingRun(knex, request, tenant, existingRun);
  }

  await startRunInEngine(knex, request, {
    runId,
    tenant,
    workflowVersion: versionRecord.version,
    triggerType: request.triggerType ?? null,
  }, { resumed: false });

  return {
    runId,
    workflowVersion: versionRecord.version,
    created: true,
  };
}
