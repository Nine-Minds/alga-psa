import { afterEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const mocks = vi.hoisted(() => ({
  suspended: vi.fn(async () => false),
  admitted: vi.fn(async () => false),
  publish: vi.fn(),
  wait: vi.fn(async (..._args: any[]) => undefined),
  prepare: vi.fn(async () => undefined),
  pull: vi.fn(async (..._args: any[]) => undefined),
  apply: vi.fn(async (..._args: any[]) => undefined),
  exportTenant: vi.fn(async (..._args: any[]) => undefined),
  heartbeat: vi.fn(),
  cancellation: new AbortController(),
  cancelRequested: false,
  attempt: 1,
}));
vi.mock('@alga-psa/jobs/lib/migrations/transferDispatch', () => ({ admittedTransferDelivery: mocks.admitted }));
vi.mock('@alga-psa/jobs/handlers/migrationApplyHandler', () => ({ handleMigrationApplyJob: mocks.apply }));
vi.mock('@temporalio/activity', () => ({ Context: { current: () => ({
  heartbeat: mocks.heartbeat, cancellationSignal: mocks.cancellation.signal,
  cancellationDetails: { cancelRequested: mocks.cancelRequested },
  info: { taskQueue: 'alga-jobs', workflowNamespace: 'mc3', attempt: mocks.attempt },
}) } }));
vi.mock('@alga-psa/jobs/handlers/tenantExportHandler', () => ({
  handleTenantExportJob: mocks.exportTenant,
  TenantExportInterruptedError: class TenantExportInterruptedError extends Error {},
  WorkspaceExportCancelledError: class WorkspaceExportCancelledError extends Error {},
}));
// The prepare handler runs natively here, so the test stubs it rather than its
// whole graph; what is under test is which side of the boundary it is on.
vi.mock('@alga-psa/jobs/handlers/migrationPrepareHandler', () => ({ handleMigrationPrepareJob: mocks.prepare }));
// Same reason as prepare: the pull runs natively here, and what is under test
// is which side of the execution boundary it is on.
vi.mock('@alga-psa/jobs/handlers/migrationPullHandler', () => ({ handleMigrationPullJob: mocks.pull }));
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
  isTenantSuspended: mocks.suspended,
  getAdminConnection: async () => ({ transaction: async (fn: any) => fn({ raw: vi.fn() }) }),
  tenantDb: () => ({ table: () => ({ where: () => ({
    forUpdate: () => ({ first: async () => ({ metadata: '{}' }) }),
    first: async () => ({ metadata: '{}' }),
    update: async () => 1,
  }) }) }),
}));

import { MigrationApplyInterruptedError } from '@alga-psa/jobs/lib/migrations/apply/interruption';
import { TenantExportInterruptedError, WorkspaceExportCancelledError } from '@alga-psa/jobs/handlers/tenantExportHandler';
import { executeJobHandler, initializeJobHandlersForWorker } from '../job-activities';

describe('migration_apply native Temporal execution', () => {
  afterEach(() => { vi.clearAllMocks(); vi.useRealTimers(); mocks.cancellation = new AbortController(); });
  const input = () => ({ jobName: 'migration_apply', jobId: randomUUID(), tenantId: randomUUID(), jobExecutionId: randomUUID(), data: { userId: randomUUID(), migrationJobId: randomUUID() } });

  it('executes the self-tenanted handler without publishing or waiting on the server', async () => {
    await initializeJobHandlersForWorker();
    const request = input();
    expect(await executeJobHandler(request)).toEqual({ success: true });
    expect(mocks.apply).toHaveBeenCalledWith({ id: request.jobId, data: expect.objectContaining({ ...request.data, tenantId: request.tenantId }) }, { signal: expect.any(AbortSignal) });
    expect(mocks.heartbeat).toHaveBeenCalledOnce();
    expect(mocks.publish).not.toHaveBeenCalled();
    expect(mocks.wait).not.toHaveBeenCalled();
    const source = readFileSync(resolve(__dirname, '../job-activities.ts'), 'utf8');
    expect(source).not.toContain('registerForwardedJobHandler(MIGRATION_APPLY_JOB');
  });

  it('only lets an admitted transfer apply during suspension', async () => {
    await initializeJobHandlersForWorker();
    mocks.suspended.mockResolvedValueOnce(true).mockResolvedValueOnce(true);
    const request = input();
    expect(await executeJobHandler(request)).toMatchObject({ result: { skipped: true } });
    expect(mocks.apply).not.toHaveBeenCalled();
    mocks.admitted.mockResolvedValueOnce(true);
    expect(await executeJobHandler(request)).toEqual({ success: true });
    expect(mocks.apply).toHaveBeenCalledOnce();
  });

  it('heartbeats a long apply and propagates activity cancellation', async () => {
    await initializeJobHandlersForWorker();
    vi.useFakeTimers();
    let finish!: () => void;
    mocks.apply.mockImplementationOnce(async () => new Promise<void>(resolve => { finish = resolve; }));
    const pending = executeJobHandler(input());
    await vi.advanceTimersByTimeAsync(60_001);
    expect(mocks.heartbeat).toHaveBeenCalledTimes(3);
    const signal = mocks.apply.mock.calls[0][1].signal as AbortSignal;
    mocks.cancellation.abort();
    expect(signal.aborted).toBe(true);
    finish();
    await pending;
    const count = mocks.heartbeat.mock.calls.length;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(mocks.heartbeat).toHaveBeenCalledTimes(count);
  });

  it('retries interruptions and returns terminal errors without retrying a failed migration', async () => {
    await initializeJobHandlersForWorker();
    mocks.apply.mockRejectedValueOnce(new MigrationApplyInterruptedError());
    await expect(executeJobHandler(input())).rejects.toBeInstanceOf(MigrationApplyInterruptedError);
    mocks.apply.mockRejectedValueOnce(new Error('terminal domain error'));
    expect(await executeJobHandler(input())).toEqual({ success: false, error: 'terminal domain error' });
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

    // A terminal apply error remains a workflow failure.
    mocks.apply.mockRejectedValueOnce(new Error('terminal apply failure'));
    expect(await executeJobHandler({
      jobName: 'migration_apply',
      jobId,
      tenantId,
      jobExecutionId: randomUUID(),
      data: { tenantId, userId: randomUUID(), migrationJobId: randomUUID() },
    })).toEqual({ success: false, error: 'terminal apply failure' });
  });

  it('removes the forwarded staging job because prepare stages in-process', () => {
    const source = readFileSync(resolve(__dirname, '../job-activities.ts'), 'utf8');
    expect(source).not.toContain('registerForwardedJobHandler(MIGRATION_STAGE_JOB');
    expect(source).not.toContain("const MIGRATION_STAGE_JOB");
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

describe('migration_pull in the Temporal worker', () => {
  afterEach(() => { vi.clearAllMocks(); vi.useRealTimers(); });

  const pullInput = (phase: 'check' | 'pull') => {
    const tenantId = randomUUID();
    return {
      jobName: 'migration_pull',
      jobId: randomUUID(),
      tenantId,
      jobExecutionId: randomUUID(),
      data: { tenantId, userId: randomUUID(), migrationJobId: randomUUID(), phase },
    };
  };

  it('runs natively, never forwarded to a web pod, and heartbeats with the job', async () => {
    await initializeJobHandlersForWorker();
    const request = pullInput('pull');

    expect(await executeJobHandler(request)).toEqual({ success: true });
    expect(mocks.pull).toHaveBeenCalledOnce();
    expect(mocks.pull.mock.calls[0]).toEqual([request.jobId, expect.objectContaining({
      tenantId: request.tenantId,
      migrationJobId: request.data.migrationJobId,
      phase: 'pull',
    })]);
    // A pull is outbound traffic to a customer-named address: it must leave
    // from this worker, not from a web pod (FR23/NFR2).
    expect(mocks.publish).not.toHaveBeenCalled();
    expect(mocks.wait).not.toHaveBeenCalled();
    expect(mocks.heartbeat).toHaveBeenCalledWith(expect.objectContaining({
      migrationJobId: request.data.migrationJobId, phase: 'pull',
    }));

    const source = readFileSync(resolve(__dirname, '../job-activities.ts'), 'utf8');
    expect(source).not.toContain('registerForwardedJobHandler(MIGRATION_PULL_JOB');
    // The web server registers the handler only for Community's pg-boss; in
    // Enterprise nothing can reach it, because only forwarded job names are
    // executed server-side.
    expect(source).toContain('selfTenantedJobHandlers.add(MIGRATION_PULL_JOB)');
  });

  it('heartbeats a long pull so a lost worker is noticed, and stops when it ends', async () => {
    await initializeJobHandlersForWorker();
    vi.useFakeTimers();
    let finish!: () => void;
    mocks.pull.mockImplementationOnce(async () => new Promise<void>(resolve => { finish = resolve; }));
    const pending = executeJobHandler(pullInput('pull'));
    await vi.advanceTimersByTimeAsync(60_001);
    expect(mocks.heartbeat).toHaveBeenCalledTimes(3);
    finish();
    await pending;
    const count = mocks.heartbeat.mock.calls.length;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(mocks.heartbeat).toHaveBeenCalledTimes(count);
  });

  it('lets a retryable pull failure reach the activity retry policy, which is how it resumes', async () => {
    await initializeJobHandlersForWorker();
    mocks.pull.mockRejectedValueOnce(new Error('The source did not answer in time'));
    await expect(executeJobHandler(pullInput('pull'))).rejects.toThrow('The source did not answer in time');
  });
});

describe('tenant_export in the Temporal worker', () => {
  afterEach(() => {
    vi.clearAllMocks();
    vi.useRealTimers();
    mocks.cancellation = new AbortController();
    mocks.cancelRequested = false;
    mocks.attempt = 1;
  });
  const input = () => ({ jobName: 'tenant_export', jobId: randomUUID(), tenantId: randomUUID(), jobExecutionId: randomUUID(), data: { userId: randomUUID(), exportJobId: randomUUID() } });
  const host = () => mocks.exportTenant.mock.calls[0][1] as { signal: AbortSignal; restart: boolean };

  it('runs here without publishing to the server or waiting for it', async () => {
    await initializeJobHandlersForWorker();
    const request = input();
    expect(await executeJobHandler(request)).toEqual({ success: true });
    expect(mocks.exportTenant).toHaveBeenCalledExactlyOnceWith(
      { id: request.jobId, data: expect.objectContaining({ ...request.data, tenantId: request.tenantId }) },
      { signal: expect.any(AbortSignal), restart: false });
    expect(mocks.publish).not.toHaveBeenCalled();
    expect(mocks.wait).not.toHaveBeenCalled();
  });

  it('skips a suspended tenant like any other job', async () => {
    await initializeJobHandlersForWorker();
    mocks.suspended.mockResolvedValueOnce(true);
    expect(await executeJobHandler(input())).toMatchObject({ result: { skipped: true, reason: 'tenant_suspended' } });
    expect(mocks.exportTenant).not.toHaveBeenCalled();
  });

  it('heartbeats while it runs and tells a later attempt to start over', async () => {
    await initializeJobHandlersForWorker();
    vi.useFakeTimers();
    mocks.attempt = 2;
    let finish!: () => void;
    mocks.exportTenant.mockImplementationOnce(async () => new Promise<void>(resolve => { finish = resolve; }));
    const pending = executeJobHandler(input());
    await vi.advanceTimersByTimeAsync(60_001);
    expect(mocks.heartbeat).toHaveBeenCalledTimes(3);
    expect(host().restart).toBe(true);
    finish();
    await pending;
    const count = mocks.heartbeat.mock.calls.length;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(mocks.heartbeat).toHaveBeenCalledTimes(count);
  });

  it.each([
    ['a cancelled workflow ends the export', true, WorkspaceExportCancelledError],
    ['a worker shutdown ends only this attempt', false, TenantExportInterruptedError],
  ] as const)('%s', async (_name, cancelRequested, reason) => {
    await initializeJobHandlersForWorker();
    mocks.cancelRequested = cancelRequested;
    let finish!: () => void;
    mocks.exportTenant.mockImplementationOnce(async () => new Promise<void>(resolve => { finish = resolve; }));
    const pending = executeJobHandler(input());
    await vi.waitFor(() => expect(mocks.exportTenant).toHaveBeenCalled());
    mocks.cancellation.abort();
    expect(host().signal.reason).toBeInstanceOf(reason);
    finish();
    await pending;
  });

  it('retries an interrupted attempt and reports a failed export without retrying it', async () => {
    await initializeJobHandlersForWorker();
    mocks.exportTenant.mockRejectedValueOnce(new TenantExportInterruptedError());
    await expect(executeJobHandler(input())).rejects.toBeInstanceOf(TenantExportInterruptedError);
    mocks.exportTenant.mockRejectedValueOnce(new Error('too large'));
    expect(await executeJobHandler(input())).toEqual({ success: false, error: 'too large' });
  });
});
