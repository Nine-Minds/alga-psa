import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import type { Knex } from 'knex';
import { createTestDbConnection } from '../../../test-utils/dbConfig';
import {
  ensureWorkflowScheduleStateTable,
  resetWorkflowRuntimeTables
} from '../helpers/workflowRuntimeV2TestUtils';
import { createTenantKnex, getCurrentTenantId } from '@alga-psa/db';
import { getCurrentUser } from '@alga-psa/auth';
import { updateWorkflowDefinitionMetadataAction } from '@alga-psa/workflows/actions';
import WorkflowDefinitionModelV2 from '@alga-psa/workflows/persistence/workflowDefinitionModelV2';
import WorkflowRunModelV2 from '@alga-psa/workflows/persistence/workflowRunModelV2';
import { evaluateWorkflowAutoPause } from '@alga-psa/workflows/persistence';

vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return {
    ...actual,
    createTenantKnex: vi.fn(),
    getCurrentTenantId: vi.fn(),
    auditLog: vi.fn().mockResolvedValue(undefined)
  };
});

vi.mock('@alga-psa/auth', () => {
  const withAuth = (action: (user: any, ctx: { tenant: string }, ...args: any[]) => Promise<any>) =>
    async (...args: any[]) => action(
      { user_id: userId, tenant: tenantId, roles: [] },
      { tenant: tenantId },
      ...args
    );
  const passthrough = (action: (user: any, ...args: any[]) => Promise<any>) =>
    async (...args: any[]) => action({ user_id: userId, tenant: tenantId, roles: [] }, ...args);
  return {
    withAuth,
    withOptionalAuth: withAuth,
    withAuthCheck: passthrough,
    AuthenticationError: class AuthenticationError extends Error {},
    hasPermission: vi.fn().mockResolvedValue(true),
    checkMultiplePermissions: vi.fn().mockResolvedValue(true),
    getCurrentUser: vi.fn(),
    preCheckDeletion: vi.fn().mockResolvedValue({ canDelete: true, dependencies: [], alternatives: [] })
  };
});

let db: Knex;
let tenantId: string;
let userId: string;

const mockedCreateTenantKnex = vi.mocked(createTenantKnex);
const mockedGetCurrentTenantId = vi.mocked(getCurrentTenantId);
const mockedGetCurrentUser = vi.mocked(getCurrentUser);

const BASE_TIME = Date.parse('2026-12-01T10:00:00.000Z');

async function seedWorkflow(overrides: Record<string, unknown> = {}): Promise<string> {
  const record = await WorkflowDefinitionModelV2.create(db, tenantId, {
    name: 'Auto-pause workflow',
    payload_schema_ref: 'payload.WorkflowEvent.v1',
    draft_definition: { id: uuidv4(), name: 'Auto-pause workflow', version: 1, steps: [] },
    draft_version: 1,
    status: 'draft',
    is_paused: false,
    auto_pause_on_failure: true,
    failure_rate_threshold: 0.5,
    failure_rate_min_runs: 4,
    ...overrides
  });
  return record.workflow_id;
}

/** Seeds finished runs oldest-first so `started_at DESC` ordering is deterministic. */
async function seedRuns(workflowId: string, statuses: string[]): Promise<string[]> {
  const runIds: string[] = [];
  for (const [index, status] of statuses.entries()) {
    const startedAt = new Date(BASE_TIME + index * 60_000).toISOString();
    const run = await WorkflowRunModelV2.create(db, {
      workflow_id: workflowId,
      workflow_version: 1,
      tenant: tenantId,
      status,
      started_at: startedAt,
      completed_at: new Date(BASE_TIME + index * 60_000 + 1_000).toISOString()
    });
    runIds.push(run.run_id);
  }
  return runIds;
}

const getWorkflow = (workflowId: string) => WorkflowDefinitionModelV2.getById(db, tenantId, workflowId);

beforeAll(async () => {
  db = await createTestDbConnection();
  await ensureWorkflowScheduleStateTable(db);
});

beforeEach(async () => {
  await ensureWorkflowScheduleStateTable(db);
  await resetWorkflowRuntimeTables(db);
  tenantId = uuidv4();
  userId = uuidv4();
  mockedCreateTenantKnex.mockImplementation(async () => ({ knex: db, tenant: tenantId }) as any);
  mockedGetCurrentTenantId.mockImplementation(() => tenantId as any);
  mockedGetCurrentUser.mockResolvedValue({ user_id: userId, tenant: tenantId, roles: [] } as any);
});

afterAll(async () => {
  await db.destroy();
});

describe('workflow auto-pause on failure enforcement', () => {
  it('pauses the workflow and records why once the failure rate reaches the threshold', async () => {
    const workflowId = await seedWorkflow();
    const runIds = await seedRuns(workflowId, ['SUCCEEDED', 'FAILED', 'FAILED', 'FAILED']);
    const triggeringRunId = runIds[runIds.length - 1];

    const result = await evaluateWorkflowAutoPause(db, tenantId, workflowId, {
      triggeredByRunId: triggeringRunId
    });

    expect(result.paused).toBe(true);
    const workflow = await getWorkflow(workflowId);
    expect(workflow?.is_paused).toBe(true);
    expect(workflow?.auto_paused_at).toBeTruthy();
    expect(workflow?.auto_pause_details).toMatchObject({
      failedCount: 3,
      finishedCount: 4,
      failureRate: 0.75,
      threshold: 0.5,
      minRuns: 4,
      triggeredByRunId: triggeringRunId
    });

    const log = await db('workflow_run_logs')
      .where({ tenant: tenantId, run_id: triggeringRunId })
      .first();
    expect(log?.message).toBe('Workflow auto-paused: 3 of 4 recent runs failed');
    expect(log?.context_json).toMatchObject({ reason: 'auto_pause_on_failure' });
  });

  it('leaves the workflow running while fewer than the minimum runs have finished', async () => {
    const workflowId = await seedWorkflow();
    const runIds = await seedRuns(workflowId, ['FAILED', 'FAILED', 'FAILED']);

    const result = await evaluateWorkflowAutoPause(db, tenantId, workflowId, {
      triggeredByRunId: runIds[runIds.length - 1]
    });

    expect(result).toMatchObject({ paused: false, reason: 'below_min_runs' });
    const workflow = await getWorkflow(workflowId);
    expect(workflow?.is_paused).toBe(false);
    expect(workflow?.auto_paused_at).toBeNull();
  });

  it('never pauses a workflow whose auto-pause toggle is off', async () => {
    const workflowId = await seedWorkflow({ auto_pause_on_failure: false });
    const runIds = await seedRuns(workflowId, ['FAILED', 'FAILED', 'FAILED', 'FAILED', 'FAILED']);

    const result = await evaluateWorkflowAutoPause(db, tenantId, workflowId, {
      triggeredByRunId: runIds[runIds.length - 1]
    });

    expect(result).toMatchObject({ paused: false, reason: 'disabled' });
    const workflow = await getWorkflow(workflowId);
    expect(workflow?.is_paused).toBe(false);
    expect(workflow?.auto_paused_at).toBeNull();
  });

  it('excludes canceled runs from the evaluation window', async () => {
    const workflowId = await seedWorkflow();
    // Two failures, two successes and two cancellations: canceled runs must not
    // count as failures, so the rate is 0.5 over four finished runs.
    const runIds = await seedRuns(workflowId, ['CANCELED', 'SUCCEEDED', 'CANCELED', 'SUCCEEDED', 'FAILED', 'FAILED']);

    const result = await evaluateWorkflowAutoPause(db, tenantId, workflowId, {
      triggeredByRunId: runIds[runIds.length - 1]
    });

    expect(result.paused).toBe(true);
    expect(result.details).toMatchObject({ failedCount: 2, finishedCount: 4, failureRate: 0.5 });
  });

  it('does not re-pause on the old failures after the workflow is resumed', async () => {
    const workflowId = await seedWorkflow();
    const runIds = await seedRuns(workflowId, ['SUCCEEDED', 'FAILED', 'FAILED', 'FAILED']);
    const triggeringRunId = runIds[runIds.length - 1];

    expect((await evaluateWorkflowAutoPause(db, tenantId, workflowId, {
      triggeredByRunId: triggeringRunId
    })).paused).toBe(true);

    await updateWorkflowDefinitionMetadataAction({ workflowId, isPaused: false });

    const resumed = await getWorkflow(workflowId);
    expect(resumed?.is_paused).toBe(false);
    expect(resumed?.auto_paused_at).toBeNull();
    expect(resumed?.auto_pause_details).toBeNull();
    expect(resumed?.auto_pause_eval_from).toBeTruthy();

    // The same failures are now outside the window, so nothing pauses it again.
    const afterResume = await evaluateWorkflowAutoPause(db, tenantId, workflowId, {
      triggeredByRunId: triggeringRunId
    });
    expect(afterResume).toMatchObject({ paused: false, reason: 'below_min_runs' });
    expect((await getWorkflow(workflowId))?.is_paused).toBe(false);

    // Failures that happen after the resume do pause it again.
    const newRunIds: string[] = [];
    for (let index = 0; index < 4; index += 1) {
      const run = await WorkflowRunModelV2.create(db, {
        workflow_id: workflowId,
        workflow_version: 1,
        tenant: tenantId,
        status: 'FAILED',
        started_at: new Date(Date.now() + index * 1_000).toISOString(),
        completed_at: new Date(Date.now() + index * 1_000 + 500).toISOString()
      });
      newRunIds.push(run.run_id);
    }

    const afterNewFailures = await evaluateWorkflowAutoPause(db, tenantId, workflowId, {
      triggeredByRunId: newRunIds[newRunIds.length - 1]
    });
    expect(afterNewFailures.paused).toBe(true);
    expect(afterNewFailures.details).toMatchObject({ failedCount: 4, finishedCount: 4 });
  });

  it('opens a fresh window when the auto-pause toggle is switched on', async () => {
    const workflowId = await seedWorkflow({ auto_pause_on_failure: false });
    const runIds = await seedRuns(workflowId, ['FAILED', 'FAILED', 'FAILED', 'FAILED']);

    await updateWorkflowDefinitionMetadataAction({
      workflowId,
      autoPauseOnFailure: true,
      failureRateThreshold: 0.5,
      failureRateMinRuns: 4
    });

    const enabled = await getWorkflow(workflowId);
    expect(enabled?.auto_pause_on_failure).toBe(true);
    expect(enabled?.auto_pause_eval_from).toBeTruthy();

    const result = await evaluateWorkflowAutoPause(db, tenantId, workflowId, {
      triggeredByRunId: runIds[runIds.length - 1]
    });

    expect(result).toMatchObject({ paused: false, reason: 'below_min_runs' });
    expect((await getWorkflow(workflowId))?.is_paused).toBe(false);
  });
});
