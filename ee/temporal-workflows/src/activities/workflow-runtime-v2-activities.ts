import { encryptActionReplay, decryptActionReplay } from '@alga-psa/shared/workflow/runtime/utils/actionReplayCipher';
import { loadWorkflowReplayKeys, workflowReplayKey } from './workflow-action-replay-keys';
import { buildWorkflowDiagnosticSnapshot } from '@alga-psa/workflows/runtime/utils/redactionUtils';
import { getAdminConnection, retryOnAdminReadOnly } from '@alga-psa/db/admin';
import logger from '@alga-psa/core/logger';
import { getFormValidationService } from '@shared/task-inbox';
import { tenantDb } from '@alga-psa/db';
import { runWithWriteOrigin } from '@alga-psa/db/writeOrigin';
import { isHeldForTenantImport } from '@alga-psa/jobs/lib/migrations/tenantHold';
import {
  WorkflowRuntimeV2,
  workflowDefinitionSchema,
  resolveInputMapping,
  bindLegacyWorkflowTags,
  workflowTagArray,
  resolveExpressionsWithSecrets,
  getActionRegistryV2,
  getNodeTypeRegistry,
  parseActionInput,
  generateIdempotencyKey,
  initializeWorkflowRuntimeV2,
  createSecretResolverFromProvider,
  applyRedactions,
  safeSerialize,
  enforceSnapshotSize,
  type Envelope,
  type InputMapping,
  type SecretResolver,
} from '@alga-psa/workflows/runtime/core';
import type { WorkflowDefinition } from '@alga-psa/workflows/runtime/core';
import { createHash } from 'crypto';
import {
  buildWorkflowRuntimeV2ExpressionContext,
  type WorkflowRuntimeV2ScopeState,
} from '../workflows/workflow-runtime-v2-interpreter.js';
import { createTenantSecretProvider } from '@alga-psa/shared/workflow/secrets';
import {
  WorkflowActionInvocationModelV2,
  WorkflowDefinitionModelV2,
  WorkflowDefinitionVersionModelV2,
  WorkflowRunStepModelV2,
  WorkflowRunSnapshotModelV2,
  WorkflowRunModelV2,
  WorkflowRunWaitModelV2,
  WorkflowTaskModel,
  WorkflowTaskStatus,
  evaluateWorkflowAutoPause,
} from '@alga-psa/workflows/persistence';
import { workflowStepQuotaService } from '@alga-psa/workflows/runtime/core';

const WORKFLOW_RUNTIME_SYSTEM_CATALOG_TENANT = '__workflow_runtime_system_catalog__';
const ACTION_ERROR_JSON_MAX_BYTES = 32 * 1024;
const ACTION_ERROR_SENSITIVE_KEY_PATTERN = /(secret|token|password|api[_-]?key|authorization)/i;

const systemCatalogTenant = (tenantId: string | null | undefined): string => {
  const tenant = String(tenantId ?? '').trim();
  return tenant || WORKFLOW_RUNTIME_SYSTEM_CATALOG_TENANT;
};

/**
 * Enforces the workflow's auto-pause setting after a failed run. Never throws:
 * the run is already recorded, and a pause check is not worth failing it over.
 */
async function applyWorkflowAutoPause(
  knex: Parameters<typeof evaluateWorkflowAutoPause>[0],
  tenant: string | null | undefined,
  workflowId: string,
  runId: string,
): Promise<void> {
  try {
    await evaluateWorkflowAutoPause(knex, tenant, workflowId, { triggeredByRunId: runId });
  } catch (error) {
    logger.warn('Workflow auto-pause evaluation failed', { runId, workflowId, error });
  }
}

/**
 * Loads a run by id, routed to its tenant's shard when the workflow passes the
 * tenant. An unscoped run_id lookup fans out to every Citus shard and opens
 * internal connections against the shared connection budget. A scoped miss
 * falls back to the unscoped lookup so a run is never reported missing.
 */
async function getRunForActivity(
  knex: Parameters<typeof WorkflowRunModelV2.getById>[0],
  runId: string,
  tenantId: string | null | undefined,
) {
  if (tenantId) {
    const run = await WorkflowRunModelV2.getById(knex, runId, tenantId);
    if (run) return run;
  }
  return WorkflowRunModelV2.getById(knex, runId);
}

export async function loadWorkflowRuntimeV2PinnedDefinition(input: {
  runId: string;
  tenantId?: string | null;
  workflowId: string;
  workflowVersion: number;
}): Promise<{ definition: WorkflowDefinition; initialScopes: WorkflowRuntimeV2ScopeState }> {
  const knex = await getAdminConnection();

  const run = await getRunForActivity(knex, input.runId, input.tenantId);
  if (!run) {
    throw new Error(`Run ${input.runId} not found`);
  }

  const definitionRecord = await WorkflowDefinitionVersionModelV2.getByWorkflowAndVersion(
    knex,
    input.workflowId,
    input.workflowVersion,
    run.tenant
  );

  if (!definitionRecord) {
    throw new Error(`Workflow definition ${input.workflowId} v${input.workflowVersion} not found`);
  }

  const expectedDefinitionHash = typeof run.definition_hash === 'string' ? run.definition_hash : null;
  if (expectedDefinitionHash) {
    const actualDefinitionHash = createHash('sha256')
      .update(JSON.stringify(definitionRecord.definition_json ?? null))
      .digest('hex');
    if (actualDefinitionHash !== expectedDefinitionHash) {
      throw new Error(`Pinned workflow definition hash mismatch for ${input.workflowId} v${input.workflowVersion}`);
    }
  }

  return {
    definition: workflowDefinitionSchema.parse(definitionRecord.definition_json),
    initialScopes: {
      payload: isRecord(run.input_json) ? run.input_json : {},
      workflow: {},
      lexical: [],
      meta: {
        ...(typeof run.source_payload_schema_ref === 'string'
          ? { sourcePayloadSchemaRef: run.source_payload_schema_ref }
          : {}),
        ...(typeof run.trigger_mapping_applied === 'boolean'
          ? { triggerMappingApplied: run.trigger_mapping_applied }
          : {}),
      },
      error: null,
      system: {
        runId: input.runId,
        workflowId: input.workflowId,
        workflowVersion: input.workflowVersion,
        tenantId: typeof run.tenant === 'string' ? run.tenant : null,
        definitionHash: typeof run.definition_hash === 'string' ? run.definition_hash : null,
        runtimeSemanticsVersion: typeof run.runtime_semantics_version === 'string'
          ? run.runtime_semantics_version
          : null,
      },
    },
  };
}

export async function completeWorkflowRuntimeV2Run(input: {
  runId: string;
  tenantId?: string | null;
  status: 'SUCCEEDED' | 'FAILED' | 'CANCELED';
}): Promise<void> {
  return retryOnAdminReadOnly(
    async () => {
      const knex = await getAdminConnection();
      const run = await getRunForActivity(knex, input.runId, input.tenantId);
      if (!run) return;
      await WorkflowRunModelV2.update(knex, input.runId, {
        status: input.status,
        node_path: null,
        completed_at: new Date().toISOString(),
      }, run.tenant);
      if (input.status === 'FAILED') {
        // Best effort, after the run row is final: a failing auto-pause check
        // must never leave a finished run looking unfinished.
        await applyWorkflowAutoPause(knex, run.tenant, run.workflow_id, input.runId);
      }
    },
    { logLabel: 'completeWorkflowRuntimeV2Run' }
  );
}

export async function projectWorkflowRuntimeV2StepStart(input: {
  runId: string;
  tenantId?: string | null;
  stepPath: string;
  definitionStepId: string;
}): Promise<{ stepId: string | null; quotaPaused?: boolean }> {
  return retryOnAdminReadOnly(
    async () => {
      const knex = await getAdminConnection();
      const run = await getRunForActivity(knex, input.runId, input.tenantId);
      if (!run) {
        throw new Error(`Run ${input.runId} not found`);
      }

      if (run.tenant) {
        const reservation = await workflowStepQuotaService.reserveStepStart(knex, run.tenant);
        if (!reservation.allowed) {
          const existingWait = await tenantDb(knex, run.tenant).table('workflow_run_waits')
            .where({
              run_id: input.runId,
              step_path: input.stepPath,
              wait_type: 'quota',
              status: 'WAITING',
            })
            .first<{ wait_id: string }>();
          const payload = {
            reason: 'workflow_step_quota_exceeded',
            tenant: reservation.summary.tenant,
            periodStart: reservation.summary.periodStart,
            periodEnd: reservation.summary.periodEnd,
            usedCount: reservation.summary.usedCount,
            effectiveLimit: reservation.summary.effectiveLimit,
            periodSource: reservation.summary.periodSource,
            limitSource: reservation.summary.limitSource,
          };
          if (existingWait) {
            await WorkflowRunWaitModelV2.update(knex, existingWait.wait_id, {
              timeout_at: reservation.summary.periodEnd,
              payload,
            }, run.tenant);
          } else {
            await WorkflowRunWaitModelV2.create(knex, {
              run_id: input.runId,
              tenant: run.tenant ?? undefined,
              step_path: input.stepPath,
              wait_type: 'quota',
              timeout_at: reservation.summary.periodEnd,
              status: 'WAITING',
              payload,
            });
          }

          await WorkflowRunModelV2.update(knex, input.runId, {
            node_path: input.stepPath,
            status: 'WAITING',
            error_json: {
              category: 'QuotaExceeded',
              message: 'Workflow step quota exceeded for current billing period',
              nodePath: input.stepPath,
              at: new Date().toISOString(),
              data: payload,
            },
          }, run.tenant);
          return {
            stepId: null,
            quotaPaused: true,
          };
        }
      }

      const latest = await WorkflowRunStepModelV2.getLatestByRunAndPath(knex, input.runId, input.stepPath, run.tenant);
      const attempt = (latest?.attempt ?? 0) + 1;
      const step = await WorkflowRunStepModelV2.create(knex, {
        run_id: input.runId,
        tenant: run.tenant ?? undefined,
        step_path: input.stepPath,
        definition_step_id: input.definitionStepId,
        status: 'STARTED',
        attempt,
      });
      await WorkflowRunModelV2.update(knex, input.runId, {
        node_path: input.stepPath,
        status: 'RUNNING',
      }, run.tenant);
      return {
        stepId: step.step_id,
      };
    },
    { logLabel: 'projectWorkflowRuntimeV2StepStart' }
  );
}

export async function projectWorkflowRuntimeV2StepCompletion(input: {
  runId: string;
  tenantId?: string | null;
  stepId: string;
  stepPath: string;
  status: 'SUCCEEDED' | 'FAILED' | 'CANCELED';
  errorMessage?: string;
  scopes?: WorkflowRuntimeV2ScopeState;
  snapshot?: Record<string, unknown>;
}): Promise<void> {
  return retryOnAdminReadOnly(
    async () => {
      const knex = await getAdminConnection();
      return knex.transaction(async (trx) => {
        const now = new Date().toISOString();
        const run = await getRunForActivity(trx, input.runId, input.tenantId);
        if (!run) {
          throw new Error(`Step ${input.stepId} does not belong to run ${input.runId} at ${input.stepPath}`);
        }
        const tenant = run.tenant ?? null;
        // Citus row locks must route to one tenant shard. Discover the run
        // first, then verify and lock the step within that run's tenant.
        const step = await tenantDb(trx, '__workflow_step_completion_discovery__')
          .unscoped<{ step_id: string; run_id: string; step_path: string; started_at?: string | null; tenant?: string | null; snapshot_id?: string | null }>(
            'workflow_run_steps',
            'workflow step completion locks the matching step in the verified run tenant'
          )
          .where({ tenant, step_id: input.stepId, run_id: input.runId, step_path: input.stepPath })
          .forUpdate()
          .first();
        if (!step) {
          throw new Error(`Step ${input.stepId} does not belong to run ${input.runId} at ${input.stepPath}`);
        }
        const startedAt = step?.started_at ? new Date(step.started_at).getTime() : Date.now();
        const durationMs = Math.max(Date.now() - startedAt, 0);

        let snapshotId = step.snapshot_id;
        if ((input.snapshot || input.scopes) && !snapshotId) {
          const configuredDays = Number(process.env.WORKFLOW_SNAPSHOT_RETENTION_DAYS ?? 30);
          if (!Number.isFinite(configuredDays) || configuredDays <= 0) throw new Error('Invalid workflow snapshot retention');
          const diagnostic = input.snapshot ?? buildWorkflowDiagnosticSnapshot(input.scopes!);
          const bounded = enforceSnapshotSize(applyRedactions(safeSerialize(diagnostic)), 256 * 1024) as Record<string, unknown>;
          const snapshot = await WorkflowRunSnapshotModelV2.create(trx, {
            tenant, run_id: input.runId, step_path: input.stepPath, envelope_json: bounded,
            size_bytes: Buffer.byteLength(JSON.stringify(bounded), 'utf8'),
          });
          snapshotId = snapshot.snapshot_id;
          // Only prune this run's diagnostic history; completion in one tenant
          // must never remove another tenant's snapshots.
          const expired = await tenantDb(trx, tenant ?? '__legacy_workflow_snapshot_retention__')
            .unscoped('workflow_run_snapshots', 'retention is restricted to the verified run and its tenant')
            .where({ run_id: input.runId, tenant })
            .where('created_at', '<', new Date(Date.now() - configuredDays * 86400000).toISOString())
            .delete().returning('snapshot_id');
          if (expired.length) {
            await tenantDb(trx, tenant ?? '__legacy_workflow_snapshot_retention__')
              .unscoped('workflow_run_steps', 'clear expired snapshot references only in the verified run and tenant')
              .where({ run_id: input.runId, tenant }).whereIn('snapshot_id', expired.map(row => row.snapshot_id))
              .update({ snapshot_id: null });
          }
        }

        await WorkflowRunStepModelV2.update(trx, input.stepId, {
          ...(snapshotId ? { snapshot_id: snapshotId } : {}),
          status: input.status,
          duration_ms: durationMs,
          completed_at: now,
          error_json: input.status === 'FAILED' && input.errorMessage
            ? { message: input.errorMessage }
            : null,
        }, tenant);

        await WorkflowRunModelV2.update(trx, input.runId, {
          status: input.status === 'FAILED'
            ? 'FAILED'
            : input.status === 'CANCELED'
              ? 'CANCELED'
              : 'RUNNING',
          error_json: input.status === 'FAILED' && input.errorMessage
            ? { message: input.errorMessage, nodePath: input.stepPath }
            : null,
        }, tenant);
      });
    },
    { logLabel: 'projectWorkflowRuntimeV2StepCompletion' }
  );
}

export async function projectWorkflowRuntimeV2TimeWaitStart(input: {
  runId: string;
  tenantId?: string | null;
  stepPath: string;
  dueAt: string;
  payload: {
    mode: 'duration' | 'until';
    durationMs: number | null;
    dueAt: string;
  };
}): Promise<{ waitId: string }> {
  return retryOnAdminReadOnly(
    async () => {
      const knex = await getAdminConnection();
      const run = await getRunForActivity(knex, input.runId, input.tenantId);
      const wait = await WorkflowRunWaitModelV2.create(knex, {
        run_id: input.runId,
        tenant: run?.tenant ?? undefined,
        step_path: input.stepPath,
        wait_type: 'time',
        timeout_at: input.dueAt,
        status: 'WAITING',
        payload: input.payload,
      });

      return {
        waitId: wait.wait_id,
      };
    },
    { logLabel: 'projectWorkflowRuntimeV2TimeWaitStart' }
  );
}

export async function projectWorkflowRuntimeV2TimeWaitResolved(input: {
  waitId: string;
  runId: string;
  tenantId?: string | null;
  status: 'RESOLVED' | 'CANCELED';
}): Promise<void> {
  return retryOnAdminReadOnly(
    async () => {
      const knex = await getAdminConnection();
      const now = new Date().toISOString();
      const run = await getRunForActivity(knex, input.runId, input.tenantId);
      await WorkflowRunWaitModelV2.update(knex, input.waitId, {
        status: input.status,
        resolved_at: now,
      }, run?.tenant);
    },
    { logLabel: 'projectWorkflowRuntimeV2TimeWaitResolved' }
  );
}

export async function projectWorkflowRuntimeV2EventWaitStart(input: {
  runId: string;
  tenantId?: string | null;
  stepPath: string;
  eventName: string;
  correlationKey: string | null;
  timeoutAt: string | null;
  payload: {
    eventName: string;
    correlationKey: string | null;
    filters: unknown[];
    timeoutAt: string | null;
  };
}): Promise<{ waitId: string }> {
  return retryOnAdminReadOnly(
    async () => {
      const knex = await getAdminConnection();
      const run = await getRunForActivity(knex, input.runId, input.tenantId);
      const wait = await WorkflowRunWaitModelV2.create(knex, {
        run_id: input.runId,
        tenant: run?.tenant ?? undefined,
        step_path: input.stepPath,
        wait_type: 'event',
        event_name: input.eventName,
        key: input.correlationKey,
        timeout_at: input.timeoutAt,
        status: 'WAITING',
        payload: input.payload,
      });

      return {
        waitId: wait.wait_id,
      };
    },
    { logLabel: 'projectWorkflowRuntimeV2EventWaitStart' }
  );
}

export async function projectWorkflowRuntimeV2EventWaitResolved(input: {
  waitId: string;
  runId: string;
  tenantId?: string | null;
  status: 'RESOLVED' | 'CANCELED';
  matchedEventId?: string | null;
}): Promise<void> {
  return retryOnAdminReadOnly(
    async () => {
      const knex = await getAdminConnection();
      const now = new Date().toISOString();
      const run = await getRunForActivity(knex, input.runId, input.tenantId);
      const waitQuery = run?.tenant
        ? tenantDb(knex, run.tenant).table('workflow_run_waits')
        : tenantDb(knex, '__workflow_event_wait_resolution_discovery__')
          .unscoped(
            'workflow_run_waits',
            'workflow event wait resolution falls back to wait_id lookup when the run tenant is unavailable'
          );
      const existing = await waitQuery.where({ wait_id: input.waitId }).first(['payload']);
      const payload = isRecord(existing?.payload) ? existing.payload : {};
      await WorkflowRunWaitModelV2.update(knex, input.waitId, {
        status: input.status,
        resolved_at: now,
        payload: {
          ...payload,
          matchedEventId: input.matchedEventId ?? null,
          resolvedAt: now,
        },
      }, run?.tenant);
    },
    { logLabel: 'projectWorkflowRuntimeV2EventWaitResolved' }
  );
}

export async function startWorkflowRuntimeV2HumanTaskWait(input: {
  runId: string;
  stepPath: string;
  tenantId: string | null;
  taskType: string;
  title: string;
  description: string | null;
  contextData: Record<string, unknown>;
}): Promise<{
  waitId: string;
  taskId: string;
  eventName: string;
}> {
  return retryOnAdminReadOnly(
    async () => {
      const knex = await getAdminConnection();
      const taskId = await WorkflowTaskModel.createTask(knex, input.tenantId ?? '', {
        execution_id: input.runId,
        task_definition_type: 'system',
        system_task_definition_task_type: input.taskType,
        title: input.title,
        description: input.description ?? '',
        status: WorkflowTaskStatus.PENDING,
        priority: 'medium',
        context_data: input.contextData,
      } as never);

      const formSchema = await resolveTaskFormSchema(knex, input.tenantId, input.taskType);
      const wait = await WorkflowRunWaitModelV2.create(knex, {
        run_id: input.runId,
        tenant: input.tenantId ?? undefined,
        step_path: input.stepPath,
        wait_type: 'human',
        key: taskId,
        event_name: 'HUMAN_TASK_COMPLETED',
        status: 'WAITING',
        payload: {
          taskId,
          contextData: input.contextData,
          formSchema,
          taskType: input.taskType,
        },
      });

      return {
        waitId: wait.wait_id,
        taskId,
        eventName: 'HUMAN_TASK_COMPLETED',
      };
    },
    { logLabel: 'startWorkflowRuntimeV2HumanTaskWait' }
  );
}

export async function resolveWorkflowRuntimeV2HumanTaskWait(input: {
  waitId: string;
  runId: string;
  tenantId?: string | null;
  status: 'RESOLVED' | 'CANCELED';
  payload: Record<string, unknown>;
}): Promise<void> {
  return retryOnAdminReadOnly(
    async () => {
      const knex = await getAdminConnection();
      const now = new Date().toISOString();
      const run = await getRunForActivity(knex, input.runId, input.tenantId);
      const waitQuery = run?.tenant
        ? tenantDb(knex, run.tenant).table('workflow_run_waits')
        : tenantDb(knex, '__workflow_human_wait_resolution_discovery__')
          .unscoped(
            'workflow_run_waits',
            'workflow human wait resolution falls back to wait_id lookup when the run tenant is unavailable'
          );
      const existing = await waitQuery.where({ wait_id: input.waitId }).first(['payload']);
      const currentPayload = isRecord(existing?.payload) ? existing.payload : {};
      await WorkflowRunWaitModelV2.update(knex, input.waitId, {
        status: input.status,
        resolved_at: now,
        payload: {
          ...currentPayload,
          ...input.payload,
          resolvedAt: now,
        },
      }, run?.tenant);
    },
    { logLabel: 'resolveWorkflowRuntimeV2HumanTaskWait' }
  );
}

export async function validateWorkflowRuntimeV2HumanTaskResponse(input: {
  tenantId: string | null;
  taskType: string;
  eventName: string;
  payload: Record<string, unknown>;
}): Promise<void> {
  const isAdminOverride = input.eventName === 'ADMIN_RESUME' || input.payload.__admin_override === true;
  if (isAdminOverride) {
    return;
  }

  const knex = await getAdminConnection();
  const formSchema = await resolveTaskFormSchema(knex, input.tenantId, input.taskType);
  if (!formSchema?.schema || !isRecord(formSchema.schema)) {
    throw {
      category: 'ValidationError',
      message: `Missing form schema for task type ${input.taskType}`,
      nodePath: 'human.task',
      at: new Date().toISOString(),
    };
  }

  const validation = getFormValidationService().validate(
    formSchema.schema as Record<string, unknown>,
    input.payload
  );
  if (!validation.valid) {
    throw {
      category: 'ValidationError',
      message: `Human task response validation failed: ${JSON.stringify(validation.errors ?? [])}`,
      nodePath: 'human.task',
      at: new Date().toISOString(),
    };
  }
}

export async function executeWorkflowRuntimeV2NodeStep(input: {
  runId: string;
  stepPath: string;
  stepId: string;
  tenantId: string | null;
  step: {
    type: string;
    config?: unknown;
  };
  scopes: WorkflowRuntimeV2ScopeState;
}): Promise<{ scopes: WorkflowRuntimeV2ScopeState }> {
  return retryOnAdminReadOnly(async () => {
  initializeWorkflowRuntimeV2();
  const knex = await getAdminConnection();
  const nodeRegistry = getNodeTypeRegistry();
  const nodeType = nodeRegistry.get(input.step.type);
  if (!nodeType) {
    throw new Error(`Unknown node type ${input.step.type}`);
  }

  const parsedConfig = nodeType.configSchema.parse(input.step.config ?? {});
  const env: Envelope = {
    v: 1,
    run: {
      id: input.scopes.system.runId,
      workflowId: input.scopes.system.workflowId,
      workflowVersion: input.scopes.system.workflowVersion,
      startedAt: new Date().toISOString(),
    },
    payload: input.scopes.payload,
    meta: (isRecord(input.scopes.meta) ? input.scopes.meta : {}) as Envelope['meta'],
    vars: input.scopes.workflow,
    error: input.scopes.error ? {
      name: typeof input.scopes.error.name === 'string' ? input.scopes.error.name : undefined,
      message: typeof input.scopes.error.message === 'string' ? input.scopes.error.message : String(input.scopes.error.message ?? ''),
      stack: typeof input.scopes.error.stack === 'string' ? input.scopes.error.stack : undefined,
      nodePath: typeof input.scopes.error.nodePath === 'string' ? input.scopes.error.nodePath : undefined,
      at: typeof input.scopes.error.at === 'string' ? input.scopes.error.at : new Date().toISOString(),
      data: input.scopes.error.data,
    } : undefined,
  };
  const secretResolver = buildWorkflowRuntimeV2SecretResolver(knex, input.tenantId);

  const result = await nodeType.handler(env, parsedConfig, {
    runId: input.runId,
    stepPath: input.stepPath,
    tenantId: input.tenantId,
    nowIso: () => new Date().toISOString(),
    secretResolver,
    actions: {
      call: async (actionId: string, version: number, args: unknown, options?: { idempotencyKey?: string; stepConfig?: unknown }) => {
        return executeActionInvocation({
          knex,
          runId: input.runId,
          stepPath: input.stepPath,
          tenantId: input.tenantId,
          workflowId: input.scopes.system.workflowId,
          actionId,
          version,
          args,
          expressionContext: buildWorkflowRuntimeV2ExpressionContext(input.scopes),
          stepConfig: options?.stepConfig,
          idempotencyKey: options?.idempotencyKey,
        });
      },
    },
    publishWait: async (wait) => {
      throw new Error(`Node step ${input.step.type} attempted to publish unsupported wait type ${wait.type}`);
    },
    resumeEvent: null,
    resumeError: null,
    knex,
  });

  if ('type' in result) {
    throw new Error(`Node step ${input.step.type} returned unsupported control result ${result.type}`);
  }

  return {
    scopes: {
      ...input.scopes,
      payload: isRecord(result.payload) ? result.payload : input.scopes.payload,
      workflow: isRecord(result.vars) ? result.vars : input.scopes.workflow,
      meta: isRecord(result.meta) ? result.meta : (isRecord(input.scopes.meta) ? input.scopes.meta : {}),
      error: result.error && typeof result.error === 'object'
        ? result.error as Record<string, unknown>
        : null,
    },
  };
  }, { logLabel: 'executeWorkflowRuntimeV2NodeStep' });
}

export async function executeWorkflowRuntimeV2ActionStep(input: {
  runId: string;
  stepPath: string;
  stepId: string;
  tenantId: string | null;
  step: {
    type: 'action.call';
    config?: unknown;
  };
  scopes: WorkflowRuntimeV2ScopeState;
}): Promise<{ output: unknown; saveAsPath: string | null }> {
  return retryOnAdminReadOnly(async () => {
  initializeWorkflowRuntimeV2();
  const knex = await getAdminConnection();

  const config = parseActionCallConfig(input.step.config);
  if (!config.actionId || !config.version) {
    throw new Error('action.call config requires actionId and version');
  }

  const expressionContext = buildWorkflowRuntimeV2ExpressionContext(input.scopes);
  const secretResolver = buildWorkflowRuntimeV2SecretResolver(knex, input.tenantId);

  let mapping = (config.inputMapping ?? {}) as InputMapping;
  // The stored definition and its pinned hash stay immutable. Bind only literal
  // entries before resolving any expressions, even on already-running versions.
  if (workflowTagArray(config.actionId, mapping)?.some((tag) => typeof tag === 'string')) {
    const { workflowId, workflowVersion } = input.scopes.system;
    const version = await WorkflowDefinitionVersionModelV2.getByWorkflowAndVersion(
      knex, workflowId, workflowVersion, input.tenantId,
    );
    if (version?.legacy_tag_bindings) {
      mapping = bindLegacyWorkflowTags(config.actionId, mapping, version.legacy_tag_bindings.by_literal);
    }
  }

  const inputRedactionPaths: string[] = [];
  const resolvedInput = await resolveInputMapping(
    mapping,
    {
      expressionContext,
      secretResolver,
      workflowRunId: input.runId,
      redactionPaths: inputRedactionPaths,
    }
  ) ?? {};

  const explicitIdempotency = config.idempotencyKey
    ? await resolveExpressionsWithSecrets(config.idempotencyKey, expressionContext, secretResolver, input.runId)
    : null;
  const output = await executeActionInvocation({
    knex,
    runId: input.runId,
    stepPath: input.stepPath,
    tenantId: input.tenantId,
    workflowId: input.scopes.system.workflowId,
    actionId: config.actionId,
    version: config.version,
    args: resolvedInput,
    inputRedactionPaths,
    expressionContext,
    // Preserve the authored action config for handlers that read action-specific
    // configuration outside inputMapping, such as transform.compose_text outputs.
    stepConfig: input.step.config,
    idempotencyKey: explicitIdempotency === null || explicitIdempotency === undefined
      ? undefined
      : String(explicitIdempotency),
  });

  return {
    output,
    saveAsPath: typeof config.saveAs === 'string' ? config.saveAs : null,
  };
  }, { logLabel: 'executeWorkflowRuntimeV2ActionStep' });
}

export async function startWorkflowRuntimeV2ChildRun(input: {
  parentRunId: string;
  parentStepPath: string;
  tenantId: string | null;
  workflowId: string;
  workflowVersion: number;
  payload: Record<string, unknown>;
}): Promise<{
  childRunId: string;
  rootRunId: string;
  temporalWorkflowId: string;
}> {
  return retryOnAdminReadOnly(
    async () => {
      const knex = await getAdminConnection();
      const parentRun = await getRunForActivity(knex, input.parentRunId, input.tenantId);
  if (!parentRun) {
    throw new Error(`Parent workflow run not found: ${input.parentRunId}`);
  }

  const childTenantId = input.tenantId ?? parentRun.tenant ?? null;
  const childDefinition = await WorkflowDefinitionModelV2.getById(knex, childTenantId ?? '', input.workflowId);
  if (!childDefinition) {
    throw new Error(`Child workflow definition not found: ${input.workflowId}`);
  }

  const definitionVersion = await WorkflowDefinitionVersionModelV2.getByWorkflowAndVersion(
    knex,
    input.workflowId,
    input.workflowVersion,
    childTenantId
  );
  if (!definitionVersion) {
    throw new Error(`Child workflow definition not found: ${input.workflowId}@${input.workflowVersion}`);
  }
  const definitionHash = createHash('sha256')
    .update(JSON.stringify(definitionVersion.definition_json ?? null))
    .digest('hex');

  const runtime = new WorkflowRuntimeV2();
  const rootRunId = parentRun.root_run_id ?? parentRun.run_id;
  const childRunId = await runtime.startRun(knex, {
    workflowId: input.workflowId,
    version: input.workflowVersion,
    payload: input.payload,
    tenantId: childTenantId,
    triggerType: null,
    triggerMetadata: {
      parentRunId: parentRun.run_id,
      rootRunId,
      parentStepPath: input.parentStepPath,
    },
    definitionHash,
    runtimeSemanticsVersion: parentRun.runtime_semantics_version ?? null,
    parentRunId: parentRun.run_id,
    rootRunId,
  });
      await WorkflowRunModelV2.update(knex, childRunId, {
        parent_run_id: parentRun.run_id,
        root_run_id: rootRunId,
      }, childTenantId);

      return {
        childRunId,
        rootRunId,
        temporalWorkflowId: `workflow-runtime-v2:run:${childRunId}`,
      };
    },
    { logLabel: 'startWorkflowRuntimeV2ChildRun' }
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

async function resolveTaskFormSchema(
  knex: Awaited<ReturnType<typeof getAdminConnection>>,
  tenantId: string | null,
  taskType: string
): Promise<{ formId: string; formType: string; schema: Record<string, unknown> | null } | null> {
  if (!taskType) return null;

  // System workflow task and form definitions are global catalogs; tenant-specific definitions are resolved below.
  const systemCatalogDb = tenantDb(knex, systemCatalogTenant(tenantId));
  const systemTask = await systemCatalogDb.table('system_workflow_task_definitions')
    .where({ task_type: taskType })
    .first();
  if (systemTask) {
    const formId = systemTask.form_id as string;
    const formType = systemTask.form_type ?? 'system';
    if (formType === 'system') {
      const form = await systemCatalogDb.table('system_workflow_form_definitions')
        .where({ name: formId })
        .first();
      return {
        formId,
        formType,
        schema: isRecord(form?.json_schema) ? form.json_schema : null,
      };
    }
  }

  if (tenantId) {
    const tenantTask = await tenantDb(knex, tenantId).table('workflow_task_definitions')
      .where({ name: taskType })
      .first();
    if (tenantTask) {
      const formId = tenantTask.form_id as string;
      const formType = tenantTask.form_type ?? 'tenant';
      if (formType === 'tenant') {
        const formSchema = await tenantDb(knex, tenantId).table('workflow_form_schemas')
          .where({ form_id: formId })
          .first();
        return {
          formId,
          formType,
          schema: isRecord(formSchema?.json_schema) ? formSchema.json_schema : null,
        };
      }
    }
  }

  return null;
}

type ActionCallConfig = {
  actionId?: string;
  version?: number;
  inputMapping?: Record<string, unknown>;
  saveAs?: string;
  idempotencyKey?: { $expr?: string };
};

function parseActionCallConfig(config: unknown): ActionCallConfig {
  if (!isRecord(config)) {
    return {};
  }

  return {
    actionId: typeof config.actionId === 'string' ? config.actionId : undefined,
    version: typeof config.version === 'number' ? config.version : undefined,
    inputMapping: isRecord(config.inputMapping) ? config.inputMapping : undefined,
    saveAs: typeof config.saveAs === 'string' ? config.saveAs : undefined,
    idempotencyKey: isRecord(config.idempotencyKey) && typeof config.idempotencyKey.$expr === 'string'
      ? { $expr: config.idempotencyKey.$expr }
      : undefined,
  };
}

function buildWorkflowRuntimeV2SecretResolver(
  knex: Awaited<ReturnType<typeof getAdminConnection>>,
  tenantId: string | null
): SecretResolver {
  if (!tenantId) {
    return {
      async resolve(name: string): Promise<string> {
        throw new Error(`Cannot resolve tenant secret without tenant context: ${name}`);
      },
    };
  }

  const provider = createTenantSecretProvider(knex, tenantId);
  return createSecretResolverFromProvider((name, workflowRunId) => provider.getValue(name, workflowRunId));
}

async function executeActionInvocation(input: {
  knex: Awaited<ReturnType<typeof getAdminConnection>>;
  runId: string;
  stepPath: string;
  tenantId: string | null;
  workflowId: string;
  actionId: string;
  version: number;
  args: unknown;
  inputRedactionPaths?: string[];
  expressionContext: Record<string, unknown>;
  stepConfig?: unknown;
  idempotencyKey?: string;
}): Promise<unknown> {
  const actionRegistry = getActionRegistryV2();
  const action = actionRegistry.get(input.actionId, input.version);
  if (!action) {
    throw new Error(`Unknown action ${input.actionId}@${input.version}`);
  }

  // Before anything is claimed: the step fails, and the run can be started again after the hold.
  if (input.tenantId && await isHeldForTenantImport(input.knex, input.tenantId)) {
    throw new Error('Workflow actions are off until the full import into this workspace is confirmed (TENANT_IMPORT_ACTIVE)');
  }

  // Not a bare schema.parse: a step whose input the schema refuses is the
  // author's mistake to read, and Zod's own sentence names neither the field
  // nor the action.
  const parsedInput = parseActionInput(action, input.args, input.stepPath);
  const rawKey = input.idempotencyKey ?? generateIdempotencyKey(
    input.runId,
    input.stepPath,
    input.actionId,
    input.version,
    parsedInput
  );
  const idempotencyKey = input.tenantId && !rawKey.startsWith(`${input.tenantId}:`)
    ? `${input.tenantId}:${rawKey}`
    : rawKey;

  const existing = await WorkflowActionInvocationModelV2.findByIdempotency(
    input.knex,
    input.actionId,
    input.version,
    idempotencyKey,
    input.tenantId
  );
  if (existing?.status === 'SUCCEEDED') {
    if (existing.replay_output_encrypted) {
      const keys = await loadWorkflowReplayKeys();
      return action.outputSchema.parse(decryptActionReplay(existing.replay_output_encrypted,
        workflowReplayKey(keys, existing.replay_output_encrypted.keyId),
        { tenantId: existing.tenant ?? null, invocationId: existing.invocation_id }));
    }
    return action.outputSchema.parse(existing.output_json ?? {});
  }

  // Fail before effects if the deployment cannot durably store/replay results.
  const replayKeys = await loadWorkflowReplayKeys();
  if (!(await input.knex.schema.hasColumn('workflow_action_invocations', 'replay_output_encrypted'))) {
    throw new Error('Workflow replay storage migration is required before executing an action');
  }

  // Reuse a failed invocation under its stable key. The conditional update
  // allows only one retry to own it; an in-flight invocation is never stolen.
  const invocation = existing
    ? await WorkflowActionInvocationModelV2.claimFailed(input.knex, existing.invocation_id, input.tenantId)
    : await WorkflowActionInvocationModelV2.create(input.knex, {
    run_id: input.runId,
    tenant: input.tenantId ?? undefined,
    step_path: input.stepPath,
    action_id: input.actionId,
    action_version: input.version,
    idempotency_key: idempotencyKey,
    status: 'STARTED',
    attempt: 1,
    input_json: applyRedactions(parsedInput, input.inputRedactionPaths) as Record<string, unknown>,
    started_at: new Date().toISOString(),
  });
  if (!invocation) {
    throw new Error(`Workflow action invocation ${existing?.invocation_id} is already in progress`);
  }

  try {
    const output = await runWithWriteOrigin({ kind: 'workflow', id: input.workflowId }, () => action.handler(parsedInput, {
      runId: input.runId,
      stepPath: input.stepPath,
      stepConfig: input.stepConfig,
      expressionContext: input.expressionContext,
      tenantId: input.tenantId,
      idempotencyKey,
      attempt: invocation.attempt,
      nowIso: () => new Date().toISOString(),
      env: {},
      knex: input.knex,
    }));
    const parsedOutput = action.outputSchema.parse(output);
    await WorkflowActionInvocationModelV2.update(input.knex, invocation.invocation_id, {
      status: 'SUCCEEDED',
      output_json: applyRedactions(parsedOutput) as Record<string, unknown>,
      replay_output_encrypted: {
        ...encryptActionReplay(parsedOutput, workflowReplayKey(replayKeys, replayKeys.activeKeyId),
          { tenantId: input.tenantId ?? null, invocationId: invocation.invocation_id }),
        keyId: replayKeys.activeKeyId,
      },
      completed_at: new Date().toISOString(),
      // A recovered invocation must not retain its previous failure. Only
      // write the optional column when the fetched row proves it exists,
      // preserving workers deployed before the error_json migration.
      ...(existing?.error_json != null ? { error_json: null } : {}),
    }, input.tenantId);
    return parsedOutput;
  } catch (error) {
    const runtimeError = normalizeActionRuntimeError(error, input.stepPath);
    const errorJson = prepareActionInvocationErrorJson(runtimeError);
    const failureUpdate = {
      status: 'FAILED',
      error_message: runtimeError.message,
      completed_at: new Date().toISOString(),
    };
    try {
      await WorkflowActionInvocationModelV2.update(input.knex, invocation.invocation_id, {
        ...failureUpdate,
        error_json: errorJson,
      }, input.tenantId);
    } catch (persistError) {
      // The worker can deploy ahead of the server migration that adds
      // error_json; keep the failure record rather than losing it to 42703.
      if ((persistError as { code?: string } | null)?.code !== '42703') {
        throw persistError;
      }
      await WorkflowActionInvocationModelV2.update(input.knex, invocation.invocation_id, failureUpdate, input.tenantId);
    }
    throw runtimeError;
  }
}

type RuntimeErrorPayload = {
  category: string;
  code?: string;
  message: string;
  details?: unknown;
  nodePath: string;
  at: string;
};

function normalizeActionRuntimeError(error: unknown, stepPath: string): RuntimeErrorPayload {
  if (isRuntimeErrorPayload(error)) {
    return {
      ...error,
      nodePath: typeof error.nodePath === 'string' ? error.nodePath : stepPath,
      at: typeof error.at === 'string' ? error.at : new Date().toISOString(),
    };
  }

  return {
    category: 'ActionError',
    code: 'INTERNAL_ERROR',
    message: error instanceof Error ? error.message : String(error),
    details: error instanceof Error
      ? {
          name: error.name,
          stack: error.stack,
        }
      : { raw: error },
    nodePath: stepPath,
    at: new Date().toISOString(),
  };
}

function isRuntimeErrorPayload(value: unknown): value is RuntimeErrorPayload {
  return value !== null
    && typeof value === 'object'
    && typeof (value as Record<string, unknown>).category === 'string'
    && typeof (value as Record<string, unknown>).message === 'string';
}

function prepareActionInvocationErrorJson(error: RuntimeErrorPayload): Record<string, unknown> {
  const base = redactActionErrorSensitiveValues(
    stripStackProperties(applyRedactions(safeSerializeActionError(error), []))
  ) as RuntimeErrorPayload;
  const prepared: Record<string, unknown> = {
    category: base.category,
    message: base.message,
    nodePath: base.nodePath,
    at: base.at,
  };
  if (typeof base.code === 'string') {
    prepared.code = base.code;
  }
  if ('details' in base && base.details !== undefined) {
    prepared.details = base.details;
  }

  const size = serializedSize(prepared);
  if (size <= ACTION_ERROR_JSON_MAX_BYTES) {
    return prepared;
  }

  const truncated: Record<string, unknown> = {
    ...prepared,
    details: {
      truncated: true,
      size,
      max: ACTION_ERROR_JSON_MAX_BYTES,
    },
  };

  if (serializedSize(truncated) <= ACTION_ERROR_JSON_MAX_BYTES) {
    return truncated;
  }

  const message = typeof truncated.message === 'string' ? truncated.message : String(truncated.message ?? '');
  return {
    ...truncated,
    message: truncateStringToJsonBudget(message, ACTION_ERROR_JSON_MAX_BYTES, truncated),
  };
}

function safeSerializeActionError(error: RuntimeErrorPayload): unknown {
  try {
    return safeSerialize(error);
  } catch {
    return {
      category: error.category,
      code: error.code,
      message: error.message,
      nodePath: error.nodePath,
      at: error.at,
      details: {
        truncated: true,
        reason: 'serialization_failed',
      },
    };
  }
}

function stripStackProperties(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((entry) => stripStackProperties(entry));
  }
  if (!value || typeof value !== 'object') {
    return value;
  }
  const result: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    if (key === 'stack') {
      continue;
    }
    result[key] = stripStackProperties(val);
  }
  return result;
}

function redactActionErrorSensitiveValues(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((entry) => redactActionErrorSensitiveValues(entry));
  }
  if (!value || typeof value !== 'object') {
    return value;
  }
  const result: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    if (ACTION_ERROR_SENSITIVE_KEY_PATTERN.test(key)) {
      result[key] = '[REDACTED]';
      continue;
    }
    result[key] = redactActionErrorSensitiveValues(val);
  }
  return result;
}

function serializedSize(value: unknown): number {
  try {
    return Buffer.byteLength(JSON.stringify(value), 'utf8');
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

// A slice landing between the halves of a surrogate pair yields a lone
// surrogate, which JSON.stringify escapes as \udXXX — and Postgres jsonb
// rejects that, failing the very write that records the failure.
function sliceWithoutSplittingSurrogates(value: string, length: number): string {
  const sliced = value.slice(0, length);
  const lastCode = sliced.charCodeAt(sliced.length - 1);
  return lastCode >= 0xd800 && lastCode <= 0xdbff ? sliced.slice(0, -1) : sliced;
}

function truncateStringToJsonBudget(value: string, maxBytes: number, container: Record<string, unknown>): string {
  const marker = '...[truncated]';
  let available = Math.max(0, maxBytes - serializedSize({ ...container, message: '' }) - marker.length - 2);
  let truncated = `${sliceWithoutSplittingSurrogates(value, available)}${marker}`;
  while (serializedSize({ ...container, message: truncated }) > maxBytes && available > 0) {
    available = Math.floor(available * 0.9);
    truncated = `${sliceWithoutSplittingSurrogates(value, available)}${marker}`;
  }
  return truncated;
}
