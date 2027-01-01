export {
  WORKFLOW_RUNTIME_V2_EVENT_SIGNAL,
  WORKFLOW_RUNTIME_V2_HUMAN_TASK_SIGNAL,
  WORKFLOW_RUNTIME_V2_QUOTA_RESUME_SIGNAL,
  WORKFLOW_RUNTIME_V2_TEMPORAL_TASK_QUEUE,
  WORKFLOW_RUNTIME_V2_TEMPORAL_WORKFLOW,
  WORKFLOW_RUNTIME_V2_DEFAULT_EXECUTION_TIMEOUT,
  WORKFLOW_RUNTIME_V2_DEFAULT_RUN_TIMEOUT,
  type WorkflowRuntimeV2TemporalRunInput,
} from './workflowRuntimeV2TemporalContract';

import {
  WORKFLOW_RUNTIME_V2_EVENT_SIGNAL,
  WORKFLOW_RUNTIME_V2_HUMAN_TASK_SIGNAL,
  WORKFLOW_RUNTIME_V2_QUOTA_RESUME_SIGNAL,
  WORKFLOW_RUNTIME_V2_TEMPORAL_TASK_QUEUE,
  WORKFLOW_RUNTIME_V2_TEMPORAL_WORKFLOW,
  WORKFLOW_RUNTIME_V2_DEFAULT_EXECUTION_TIMEOUT,
  WORKFLOW_RUNTIME_V2_DEFAULT_RUN_TIMEOUT,
  type WorkflowRuntimeV2TemporalRunInput,
} from './workflowRuntimeV2TemporalContract';

const DEFAULT_TEMPORAL_ADDRESS = 'temporal-frontend.temporal.svc.cluster.local:7233';
const DEFAULT_TEMPORAL_NAMESPACE = 'default';

const resolveWorkflowRuntimeV2TemporalTimeout = <T extends string>(value: string | undefined, fallback: T): T => {
  return (value?.trim() || fallback) as T;
};

export async function startWorkflowRuntimeV2TemporalRun(
  input: WorkflowRuntimeV2TemporalRunInput,
  options: {
    /** How long to wait for the engine connection; the Temporal client default (10s) when unset. */
    connectTimeoutMs?: number;
  } = {}
): Promise<{ workflowId: string; firstExecutionRunId: string | null }> {
  const temporal = await import('@temporalio/client');
  const connection = await temporal.Connection.connect({
    address: process.env.TEMPORAL_ADDRESS || DEFAULT_TEMPORAL_ADDRESS,
    ...(options.connectTimeoutMs ? { connectTimeout: options.connectTimeoutMs } : {}),
  });
  const client = new temporal.Client({
    connection,
    namespace: process.env.TEMPORAL_NAMESPACE || DEFAULT_TEMPORAL_NAMESPACE,
  });

  const temporalWorkflowId = `workflow-runtime-v2:run:${input.runId}`;
  try {
    const handle = await client.workflow.start(WORKFLOW_RUNTIME_V2_TEMPORAL_WORKFLOW, {
      taskQueue: WORKFLOW_RUNTIME_V2_TEMPORAL_TASK_QUEUE,
      workflowId: temporalWorkflowId,
      // The ID is derived from the run, so a second start of one run must never execute twice.
      workflowIdReusePolicy: 'REJECT_DUPLICATE',
      workflowExecutionTimeout: resolveWorkflowRuntimeV2TemporalTimeout(
        process.env.WORKFLOW_RUNTIME_V2_TEMPORAL_EXECUTION_TIMEOUT,
        WORKFLOW_RUNTIME_V2_DEFAULT_EXECUTION_TIMEOUT
      ),
      workflowRunTimeout: resolveWorkflowRuntimeV2TemporalTimeout(
        process.env.WORKFLOW_RUNTIME_V2_TEMPORAL_RUN_TIMEOUT,
        WORKFLOW_RUNTIME_V2_DEFAULT_RUN_TIMEOUT
      ),
      args: [input],
    });

    return {
      workflowId: temporalWorkflowId,
      firstExecutionRunId: handle.firstExecutionRunId ?? null,
    };
  } catch (error) {
    if ((error as Error | null)?.name === 'WorkflowExecutionAlreadyStartedError') {
      return { workflowId: temporalWorkflowId, firstExecutionRunId: null };
    }
    throw error;
  } finally {
    await connection.close().catch(() => undefined);
  }
}

export async function signalWorkflowRuntimeV2Event(input: {
  runId: string;
  eventId: string;
  eventName: string;
  correlationKey: string | null;
  payload: Record<string, unknown>;
  receivedAt: string;
}): Promise<void> {
  const temporal = await import('@temporalio/client');
  const connection = await temporal.Connection.connect({
    address: process.env.TEMPORAL_ADDRESS || DEFAULT_TEMPORAL_ADDRESS,
  });
  const client = new temporal.Client({
    connection,
    namespace: process.env.TEMPORAL_NAMESPACE || DEFAULT_TEMPORAL_NAMESPACE,
  });

  const temporalWorkflowId = `workflow-runtime-v2:run:${input.runId}`;
  try {
    const handle = client.workflow.getHandle(temporalWorkflowId);
    await handle.signal(WORKFLOW_RUNTIME_V2_EVENT_SIGNAL, {
      eventId: input.eventId,
      eventName: input.eventName,
      correlationKey: input.correlationKey,
      payload: input.payload,
      receivedAt: input.receivedAt,
    });
  } finally {
    await connection.close().catch(() => undefined);
  }
}

export async function signalWorkflowRuntimeV2HumanTask(input: {
  runId: string;
  taskId: string;
  eventName?: string | null;
  payload?: Record<string, unknown> | null;
}): Promise<void> {
  const temporal = await import('@temporalio/client');
  const connection = await temporal.Connection.connect({
    address: process.env.TEMPORAL_ADDRESS || DEFAULT_TEMPORAL_ADDRESS,
  });
  const client = new temporal.Client({
    connection,
    namespace: process.env.TEMPORAL_NAMESPACE || DEFAULT_TEMPORAL_NAMESPACE,
  });

  const temporalWorkflowId = `workflow-runtime-v2:run:${input.runId}`;
  try {
    const handle = client.workflow.getHandle(temporalWorkflowId);
    await handle.signal(WORKFLOW_RUNTIME_V2_HUMAN_TASK_SIGNAL, {
      taskId: input.taskId,
      eventName: input.eventName ?? 'HUMAN_TASK_COMPLETED',
      payload: input.payload ?? {},
    });
  } finally {
    await connection.close().catch(() => undefined);
  }
}

export async function signalWorkflowRuntimeV2QuotaResume(input: {
  runId: string;
  waitId?: string | null;
  reason?: string | null;
  resumedBy?: string | null;
}): Promise<void> {
  const temporal = await import('@temporalio/client');
  const connection = await temporal.Connection.connect({
    address: process.env.TEMPORAL_ADDRESS || DEFAULT_TEMPORAL_ADDRESS,
  });
  const client = new temporal.Client({
    connection,
    namespace: process.env.TEMPORAL_NAMESPACE || DEFAULT_TEMPORAL_NAMESPACE,
  });

  const temporalWorkflowId = `workflow-runtime-v2:run:${input.runId}`;
  try {
    const handle = client.workflow.getHandle(temporalWorkflowId);
    await handle.signal(WORKFLOW_RUNTIME_V2_QUOTA_RESUME_SIGNAL, {
      waitId: input.waitId ?? null,
      reason: input.reason ?? 'quota_available',
      resumedBy: input.resumedBy ?? null,
      resumedAt: new Date().toISOString(),
    });
  } finally {
    await connection.close().catch(() => undefined);
  }
}

export async function cancelWorkflowRuntimeV2TemporalRun(input: {
  runId: string;
}): Promise<void> {
  const temporal = await import('@temporalio/client');
  const connection = await temporal.Connection.connect({
    address: process.env.TEMPORAL_ADDRESS || DEFAULT_TEMPORAL_ADDRESS,
  });
  const client = new temporal.Client({
    connection,
    namespace: process.env.TEMPORAL_NAMESPACE || DEFAULT_TEMPORAL_NAMESPACE,
  });

  const temporalWorkflowId = `workflow-runtime-v2:run:${input.runId}`;
  try {
    const handle = client.workflow.getHandle(temporalWorkflowId);
    await handle.cancel();
  } finally {
    await connection.close().catch(() => undefined);
  }
}
