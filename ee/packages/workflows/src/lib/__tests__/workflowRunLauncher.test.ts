import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
  workflowGetByIdMock,
  listByWorkflowMock,
  getByTriggerFireKeyMock,
  workflowRunUpdateMock,
  getRunByIdMock,
  startRunMock,
  initializeWorkflowRuntimeV2Mock,
  startWorkflowRuntimeV2TemporalRunMock,
  evaluateWorkflowAutoPauseMock,
} = vi.hoisted(() => ({
  workflowGetByIdMock: vi.fn(),
  listByWorkflowMock: vi.fn(),
  getByTriggerFireKeyMock: vi.fn(),
  workflowRunUpdateMock: vi.fn(),
  getRunByIdMock: vi.fn(),
  startRunMock: vi.fn(),
  initializeWorkflowRuntimeV2Mock: vi.fn(),
  startWorkflowRuntimeV2TemporalRunMock: vi.fn(),
  evaluateWorkflowAutoPauseMock: vi.fn(),
}));

vi.mock('@alga-psa/workflows/persistence', () => ({
  WorkflowDefinitionModelV2: {
    getById: workflowGetByIdMock,
  },
  WorkflowDefinitionVersionModelV2: {
    listByWorkflow: listByWorkflowMock,
    getByWorkflowAndVersion: vi.fn(),
  },
  WorkflowRunModelV2: {
    getByTriggerFireKey: getByTriggerFireKeyMock,
    update: workflowRunUpdateMock,
    getById: getRunByIdMock,
    create: vi.fn(),
  },
  evaluateWorkflowAutoPause: evaluateWorkflowAutoPauseMock,
}));

vi.mock('@alga-psa/workflows/runtime/core', () => ({
  WorkflowRuntimeV2: class {
    startRun = startRunMock;
  },
  getSchemaRegistry: () => ({
    has: () => false,
  }),
  initializeWorkflowRuntimeV2: initializeWorkflowRuntimeV2Mock,
}));

vi.mock('../workflowRuntimeV2Temporal', () => ({
  startWorkflowRuntimeV2TemporalRun: startWorkflowRuntimeV2TemporalRunMock,
}));

import {
  INTERACTIVE_ENGINE_CONNECT_TIMEOUT_MS,
  classifyWorkflowRunLaunchFailure,
  isWorkflowRunLaunchError,
  launchPublishedWorkflowRun,
  WorkflowRunStartPendingError,
} from '../workflowRunLauncher';

describe('workflowRunLauncher', () => {
  beforeEach(() => {
    workflowGetByIdMock.mockReset();
    listByWorkflowMock.mockReset();
    getByTriggerFireKeyMock.mockReset();
    workflowRunUpdateMock.mockReset();
    startRunMock.mockReset();
    initializeWorkflowRuntimeV2Mock.mockReset();
    startWorkflowRuntimeV2TemporalRunMock.mockReset();
    evaluateWorkflowAutoPauseMock.mockReset();
    evaluateWorkflowAutoPauseMock.mockResolvedValue({ paused: false });

    workflowGetByIdMock.mockResolvedValue({
      workflow_id: 'wf-1',
      tenant: 'tenant-1',
      is_paused: false,
      concurrency_limit: null,
      payload_schema_ref: null,
    });
    listByWorkflowMock.mockResolvedValue([
      {
        version: 3,
        definition_json: {
          trigger: {
            type: 'event',
            eventName: 'TICKET_CREATED',
          },
        },
      },
    ]);
    getByTriggerFireKeyMock.mockResolvedValue(null);
    startRunMock.mockResolvedValue('run-1');
    startWorkflowRuntimeV2TemporalRunMock.mockResolvedValue({
      workflowId: 'workflow-runtime-v2:run:run-1',
      firstExecutionRunId: 'temporal-run-1',
    });
  });

  it('always starts the Temporal workflow and records the Temporal ids', async () => {
    const result = await launchPublishedWorkflowRun({} as any, {
      workflowId: 'wf-1',
      tenantId: 'tenant-1',
      payload: { ticketId: 'ticket-1' },
      eventType: 'TICKET_CREATED',
    });

    expect(initializeWorkflowRuntimeV2Mock).toHaveBeenCalled();
    expect(startRunMock).toHaveBeenCalledWith(
      {} as any,
      expect.objectContaining({
        workflowId: 'wf-1',
        tenantId: 'tenant-1',
      }),
    );
    expect(startWorkflowRuntimeV2TemporalRunMock).toHaveBeenCalledWith(
      expect.objectContaining({ runId: 'run-1', workflowId: 'wf-1', workflowVersion: 3 }),
      { connectTimeoutMs: undefined },
    );
    expect(workflowRunUpdateMock).toHaveBeenCalledWith({} as any, 'run-1', {
      temporal_workflow_id: 'workflow-runtime-v2:run:run-1',
      temporal_run_id: 'temporal-run-1',
    }, 'tenant-1');
    expect(result).toEqual({
      runId: 'run-1',
      workflowVersion: 3,
      created: true,
    });
  });

  it('passes an interactive start\'s engine connect deadline to the Temporal client', async () => {
    await launchPublishedWorkflowRun({} as any, {
      workflowId: 'wf-1',
      tenantId: 'tenant-1',
      payload: {},
      engineConnectTimeoutMs: INTERACTIVE_ENGINE_CONNECT_TIMEOUT_MS,
    });

    expect(INTERACTIVE_ENGINE_CONNECT_TIMEOUT_MS).toBeLessThanOrEqual(5000);
    expect(startWorkflowRuntimeV2TemporalRunMock).toHaveBeenCalledWith(
      expect.objectContaining({ runId: 'run-1' }),
      { connectTimeoutMs: INTERACTIVE_ENGINE_CONNECT_TIMEOUT_MS },
    );
  });

  // Unscoped workflow_id / trigger_fire_key lookups fan out to every Citus shard
  // and open internal connections; the launcher must route them to the
  // definition's tenant.
  it('scopes version and fire-key lookups to the workflow tenant', async () => {
    await launchPublishedWorkflowRun({} as any, {
      workflowId: 'wf-1',
      tenantId: 'tenant-1',
      payload: {},
      triggerType: 'date',
      triggerFireKey: 'date:wf-1:fire',
    });

    expect(listByWorkflowMock).toHaveBeenCalledWith({} as any, 'wf-1', 'tenant-1');
    expect(getByTriggerFireKeyMock).toHaveBeenCalledWith({} as any, 'date:wf-1:fire', 'tenant-1');
  });

  it('returns the existing run for a repeated date fire key', async () => {
    getByTriggerFireKeyMock.mockResolvedValue({ run_id: 'existing-run', workflow_version: 3 });

    const result = await launchPublishedWorkflowRun({} as any, {
      workflowId: 'wf-1',
      tenantId: 'tenant-1',
      payload: { occursOn: '2026-09-23' },
      triggerType: 'date',
      triggerFireKey: 'date:wf-1:client.anniversary:client-1:2026-09-23:0',
    });

    expect(result).toEqual({ runId: 'existing-run', workflowVersion: 3, created: false });
    expect(startRunMock).not.toHaveBeenCalled();
    expect(startWorkflowRuntimeV2TemporalRunMock).not.toHaveBeenCalled();
  });

  it('ignores the retired engine-selection env flag', async () => {
    process.env.WORKFLOW_RUNTIME_V2_ENABLE_TEMPORAL_POLLING = 'false';
    try {
      await launchPublishedWorkflowRun({} as any, {
        workflowId: 'wf-1',
        tenantId: 'tenant-1',
        payload: { ticketId: 'ticket-1' },
        eventType: 'TICKET_CREATED',
      });
    } finally {
      delete process.env.WORKFLOW_RUNTIME_V2_ENABLE_TEMPORAL_POLLING;
    }

    expect(startWorkflowRuntimeV2TemporalRunMock).toHaveBeenCalled();
  });

  it('marks the run FAILED and rethrows when the Temporal start fails', async () => {
    startWorkflowRuntimeV2TemporalRunMock.mockRejectedValue(new Error('temporal unreachable'));

    await expect(
      launchPublishedWorkflowRun({} as any, {
        workflowId: 'wf-1',
        tenantId: 'tenant-1',
        payload: { ticketId: 'ticket-1' },
        eventType: 'TICKET_CREATED',
      }),
    ).rejects.toThrow('temporal unreachable');

    expect(workflowRunUpdateMock).toHaveBeenCalledWith(
      {} as any,
      'run-1',
      expect.objectContaining({
        status: 'FAILED',
        error_json: expect.objectContaining({
          message: 'temporal unreachable',
          stage: 'launch',
        }),
      }),
      'tenant-1',
    );
    // The failed run has to be counted towards auto-pause on failure.
    expect(evaluateWorkflowAutoPauseMock).toHaveBeenCalledWith(
      {} as any,
      'tenant-1',
      'wf-1',
      { triggeredByRunId: 'run-1' },
    );
  });

  it('rethrows a WorkflowRunLaunchError carrying the failed run id and an engine-unavailable reason', async () => {
    startWorkflowRuntimeV2TemporalRunMock.mockRejectedValue(new Error('Failed to connect before the deadline'));

    const error = await launchPublishedWorkflowRun({} as any, {
      workflowId: 'wf-1',
      tenantId: 'tenant-1',
      payload: { ticketId: 'ticket-1' },
      eventType: 'TICKET_CREATED',
    }).catch((caught: unknown) => caught);

    expect(isWorkflowRunLaunchError(error)).toBe(true);
    expect(error).toMatchObject({
      runId: 'run-1',
      reason: 'runtime_unavailable',
      message: 'Failed to connect before the deadline',
    });
  });
});

describe('classifyWorkflowRunLaunchFailure', () => {
  it('separates unreachable-engine errors from other launch failures', () => {
    expect(classifyWorkflowRunLaunchFailure(new Error('14 UNAVAILABLE: No connection established'))).toBe('runtime_unavailable');
    expect(classifyWorkflowRunLaunchFailure(new Error('getaddrinfo ENOTFOUND temporal-frontend'))).toBe('runtime_unavailable');
    expect(classifyWorkflowRunLaunchFailure(new Error('Workflow type not registered'))).toBe('launch_failed');
    expect(classifyWorkflowRunLaunchFailure('unexpected')).toBe('launch_failed');
  });
});

describe('resumeExistingRun', () => {
  const lock = vi.fn();
  const knex = {
    transaction: (work: (trx: unknown) => Promise<unknown>) => work({ raw: lock }),
  } as any;
  const request = {
    workflowId: 'wf-1',
    tenantId: 'tenant-1',
    payload: {},
    triggerFireKey: 'service-request:sub-1',
    resumeExistingRun: true,
  };
  const unstarted = { run_id: 'run-9', workflow_version: 2, status: 'RUNNING', temporal_workflow_id: null };

  beforeEach(() => {
    lock.mockReset().mockResolvedValue({ rows: [{ locked: true }] });
    workflowGetByIdMock.mockReset();
    getByTriggerFireKeyMock.mockReset().mockResolvedValue(unstarted);
    getRunByIdMock.mockReset().mockResolvedValue(unstarted);
    startRunMock.mockReset();
    workflowRunUpdateMock.mockReset();
    evaluateWorkflowAutoPauseMock.mockReset().mockResolvedValue({ paused: false });
    startWorkflowRuntimeV2TemporalRunMock.mockReset().mockResolvedValue({
      workflowId: 'workflow-runtime-v2:run:run-9',
      firstExecutionRunId: null,
    });
  });

  it('starts an unstarted run without re-checking pause or concurrency, keeping the recorded engine run id', async () => {
    await expect(launchPublishedWorkflowRun(knex, request)).resolves.toEqual({
      runId: 'run-9',
      workflowVersion: 2,
      created: false,
    });

    expect(workflowGetByIdMock).not.toHaveBeenCalled();
    expect(startRunMock).not.toHaveBeenCalled();
    expect(startWorkflowRuntimeV2TemporalRunMock).toHaveBeenCalledTimes(1);
    expect(workflowRunUpdateMock).toHaveBeenCalledWith(
      expect.anything(),
      'run-9',
      { temporal_workflow_id: 'workflow-runtime-v2:run:run-9' },
      'tenant-1',
    );
  });

  it('leaves a run another attempt is starting untouched', async () => {
    lock.mockResolvedValue({ rows: [{ locked: false }] });

    await expect(launchPublishedWorkflowRun(knex, request)).rejects.toBeInstanceOf(WorkflowRunStartPendingError);

    expect(startWorkflowRuntimeV2TemporalRunMock).not.toHaveBeenCalled();
    expect(workflowRunUpdateMock).not.toHaveBeenCalled();
  });

  it('does not start a run again when another attempt recorded it first', async () => {
    getRunByIdMock.mockResolvedValue({ ...unstarted, temporal_workflow_id: 'workflow-runtime-v2:run:run-9' });

    await launchPublishedWorkflowRun(knex, request);

    expect(startWorkflowRuntimeV2TemporalRunMock).not.toHaveBeenCalled();
  });

  it('does not fail a resumed run while the engine cannot be reached', async () => {
    startWorkflowRuntimeV2TemporalRunMock.mockRejectedValue(new Error('14 UNAVAILABLE: No connection established'));

    await expect(launchPublishedWorkflowRun(knex, request)).rejects.toMatchObject({
      name: 'WorkflowRunStartPendingError',
      runId: 'run-9',
    });

    expect(workflowRunUpdateMock).not.toHaveBeenCalled();
    expect(evaluateWorkflowAutoPauseMock).not.toHaveBeenCalled();
  });

  it('fails a resumed run the engine refuses', async () => {
    startWorkflowRuntimeV2TemporalRunMock.mockRejectedValue(new Error('Workflow type not registered'));

    await expect(launchPublishedWorkflowRun(knex, request)).rejects.toMatchObject({
      name: 'WorkflowRunLaunchError',
      runId: 'run-9',
    });

    expect(workflowRunUpdateMock).toHaveBeenCalledWith(
      expect.anything(),
      'run-9',
      expect.objectContaining({ status: 'FAILED' }),
      'tenant-1',
    );
    expect(evaluateWorkflowAutoPauseMock).toHaveBeenCalled();
  });

  it('is ignored by callers that do not set it: the existing run is returned as is', async () => {
    workflowGetByIdMock.mockResolvedValue({ workflow_id: 'wf-1', tenant: 'tenant-1', is_paused: false });
    listByWorkflowMock.mockResolvedValue([{ version: 3, definition_json: {} }]);

    await launchPublishedWorkflowRun(knex, { ...request, resumeExistingRun: undefined });

    expect(startWorkflowRuntimeV2TemporalRunMock).not.toHaveBeenCalled();
    expect(lock).not.toHaveBeenCalled();
  });
});
