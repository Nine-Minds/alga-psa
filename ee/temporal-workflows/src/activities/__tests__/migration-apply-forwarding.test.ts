import { afterEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const mocks = vi.hoisted(() => ({
  publish: vi.fn(),
  wait: vi.fn(async () => undefined),
  prepare: vi.fn(async () => undefined),
}));
// The prepare handler runs natively here, so the test stubs it rather than its
// whole graph; what is under test is which side of the boundary it is on.
vi.mock('@alga-psa/jobs/handlers/migrationPrepareHandler', () => ({ handleMigrationPrepareJob: mocks.prepare }));
vi.mock('@alga-psa/event-bus/publishers', () => ({ publishEvent: mocks.publish, publishWorkflowEvent: vi.fn(async () => undefined), publishNonCatalogWorkflowEvent: vi.fn(async () => undefined), publishStoredWorkflowEvent: vi.fn(async () => undefined), publishBuiltWorkflowPayload: vi.fn(async () => undefined), publishNonCatalogEventByName: vi.fn(async () => undefined), publishUnregisteredEventType: vi.fn(async () => undefined) }));
vi.mock('@alga-psa/jobs/lib/forwardedJobCompletion', () => ({
  beginForwardedJobExecution: (metadata: Record<string, unknown>, executionId: string) => ({
    ...metadata, serverExecution: { executionId, status: 'queued' },
  }),
  waitForForwardedJobCompletion: mocks.wait,
}));
vi.mock('@alga-psa/jobs/handlers/workflowScheduledRunHandlers', () => ({ workflowOneTimeScheduledRunHandler: vi.fn(), workflowRecurringScheduledRunHandler: vi.fn() }));
vi.mock('@alga-psa/jobs/handlers/extensionScheduledInvocationHandler', () => ({ extensionScheduledInvocationHandler: vi.fn() }));
vi.mock('@alga-psa/jobs/handlers/kbArticleImportHandler', () => ({ KB_ARTICLE_IMPORT_JOB: 'kb-article-import', kbArticleImportHandler: vi.fn() }));
vi.mock('@alga-psa/jobs/runners/TemporalJobRunner', () => ({ TemporalJobRunner: { create: vi.fn() } }));
vi.mock('@alga-psa/workflows/lib/workflowScheduleLifecycle', () => ({ WORKFLOW_ONE_TIME_TRIGGER_JOB: 'workflow-one-time-trigger', WORKFLOW_RECURRING_TRIGGER_JOB: 'workflow-recurring-trigger' }));
vi.mock('@alga-psa/db/admin', () => ({ getAdminConnection: async () => ({ transaction: async (fn: any) => fn({ raw: vi.fn() }) }), withAdminTransactionRetryReadOnly: (fn: any) => fn({ raw: vi.fn() }) }));
vi.mock('@alga-psa/db', async original => ({
  ...await original<any>(),
  isTenantSuspended: async () => false,
  getAdminConnection: async () => ({ transaction: async (fn: any) => fn({ raw: vi.fn() }) }),
  tenantDb: () => ({ table: () => ({ where: () => ({
    forUpdate: () => ({ first: async () => ({ metadata: '{}' }) }),
    first: async () => ({ metadata: '{}' }),
    update: async () => 1,
  }) }) }),
}));

import { EventSchemas } from '@alga-psa/event-schemas';
import { executeJobHandler, initializeJobHandlersForWorker } from '../job-activities';

describe('migration_apply Temporal forwarding', () => {
  afterEach(() => vi.clearAllMocks());

  it('publishes a strict server request with migration identifiers and propagates publication failures', async () => {
    await initializeJobHandlersForWorker();
    const tenantId = randomUUID();
    const userId = randomUUID();
    const migrationJobId = randomUUID();
    const jobId = randomUUID();
    mocks.publish.mockResolvedValue(undefined);

    expect(await executeJobHandler({
      jobName: 'migration_apply',
      jobId,
      tenantId,
      jobExecutionId: randomUUID(),
      data: { tenantId, userId, migrationJobId },
    })).toEqual({ success: true });

    expect(mocks.publish).toHaveBeenCalledOnce();
    expect(mocks.wait).toHaveBeenCalledOnce();
    const [event, options] = mocks.publish.mock.calls[0];
    expect(options).toEqual({ strict: true });
    const validated = EventSchemas.MAINTENANCE_JOB_REQUESTED.parse({
      id: randomUUID(),
      timestamp: new Date().toISOString(),
      ...event,
    });
    expect(validated.payload).toMatchObject({
      tenantId,
      jobId,
      jobName: 'migration_apply',
      data: { tenantId, userId, migrationJobId },
    });

    mocks.publish.mockRejectedValueOnce(new Error('Redis unavailable'));
    expect(await executeJobHandler({
      jobName: 'migration_apply',
      jobId,
      tenantId,
      jobExecutionId: randomUUID(),
      data: { tenantId, userId, migrationJobId },
    })).toEqual({ success: false, error: 'Redis unavailable' });
    expect(mocks.publish).toHaveBeenLastCalledWith(expect.anything(), { strict: true });
    expect(mocks.wait).toHaveBeenCalledOnce();
  });
});

describe('migration_prepare in the Temporal worker', () => {
  afterEach(() => vi.clearAllMocks());

  it('runs natively instead of being forwarded to a web pod', async () => {
    await initializeJobHandlersForWorker();
    const tenantId = randomUUID();
    const userId = randomUUID();
    const migrationJobId = randomUUID();
    const jobId = randomUUID();

    expect(await executeJobHandler({
      jobName: 'migration_prepare',
      jobId,
      tenantId,
      jobExecutionId: randomUUID(),
      data: { tenantId, userId, migrationJobId },
    })).toEqual({ success: true });

    // The worker's own handler ran, and nothing was published: conversion does
    // not travel back to a web pod (FR15).
    expect(mocks.prepare).toHaveBeenCalledOnce();
    expect(mocks.prepare.mock.calls[0]).toEqual([jobId, expect.objectContaining({ tenantId, userId, migrationJobId })]);
    expect(mocks.publish).not.toHaveBeenCalled();
    expect(mocks.wait).not.toHaveBeenCalled();
  });

  it('lets a retryable preparation failure reach the activity retry policy', async () => {
    await initializeJobHandlersForWorker();
    const tenantId = randomUUID();
    const jobId = randomUUID();
    // The handler rethrows only what a second conversion could survive, and
    // declares two attempts for it. A returned `{ success: false }` fails the
    // workflow instead of the activity, so that policy would never apply.
    mocks.prepare.mockRejectedValueOnce(new Error('Migration source file is no longer stored'));

    await expect(executeJobHandler({
      jobName: 'migration_prepare',
      jobId,
      tenantId,
      jobExecutionId: randomUUID(),
      data: { tenantId, userId: randomUUID(), migrationJobId: randomUUID() },
    })).rejects.toThrow('Migration source file is no longer stored');

    // Every other job keeps reporting a failure as a result.
    mocks.publish.mockRejectedValueOnce(new Error('Redis unavailable'));
    expect(await executeJobHandler({
      jobName: 'migration_apply',
      jobId,
      tenantId,
      jobExecutionId: randomUUID(),
      data: { tenantId, userId: randomUUID(), migrationJobId: randomUUID() },
    })).toEqual({ success: false, error: 'Redis unavailable' });
  });

  it('still forwards staging, which writes through the server', async () => {
    await initializeJobHandlersForWorker();
    const tenantId = randomUUID();
    const jobId = randomUUID();
    mocks.publish.mockResolvedValue(undefined);

    expect(await executeJobHandler({
      jobName: 'migration_stage',
      jobId,
      tenantId,
      jobExecutionId: randomUUID(),
      data: { tenantId, migrationJobId: randomUUID(), packageSha256: 'a'.repeat(64) },
    })).toEqual({ success: true });

    expect(mocks.publish).toHaveBeenCalledOnce();
    expect(mocks.publish.mock.calls[0][1]).toEqual({ strict: true });
    expect(mocks.prepare).not.toHaveBeenCalled();
  });

  it('loads the handler from @alga-psa/jobs, not the Next server tree', () => {
    // Running a job here natively means its handler has to be in a horizontal
    // package: this worker is plain Node ESM and the `@/` alias its tsconfig
    // carries points at server/src, which would compile OSS server source into
    // the worker's dist. Asserted on the source because a `@/…` import of the
    // same handler type-checks, passes every other test here, and only shows
    // up in the shipped image.
    const source = readFileSync(resolve(__dirname, '../job-activities.ts'), 'utf8');
    expect(source).toContain("from '@alga-psa/jobs/handlers/migrationPrepareHandler'");
    expect(source).not.toMatch(/from '@\/[^']*migrationPrepareHandler'/);
  });
});
