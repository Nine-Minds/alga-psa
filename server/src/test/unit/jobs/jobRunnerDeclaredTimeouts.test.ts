/**
 * A handler's declared `timeoutMs` has to reach the thing that enforces it.
 *
 * `migration_prepare` declares four hours, and both runners used to ignore it:
 * Temporal terminated the workflow after a hard-coded hour while the activity
 * kept running and writing to `migration_jobs`, and pg-boss expired the job
 * after its default fifteen minutes and handed the same sources to another
 * worker. Neither can happen without a conversion being cut short or run twice.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const inserted = vi.fn();
const builder: any = {
  where: () => builder,
  orderBy: () => builder,
  first: async () => ({ user_id: 'user-1' }),
  insert: (...args: unknown[]) => { inserted(...args); return builder; },
  returning: async () => [{ job_id: 'job-1' }],
  update: async () => 1,
};
const knexFn: any = () => builder;

vi.mock('@alga-psa/core/logger', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('@alga-psa/db', () => ({
  tenantDb: (conn: any) => ({ table: (table: string) => conn(table) }),
  createTenantKnex: async () => ({ knex: knexFn }),
  runWithTenant: async (_tenant: string, run: () => Promise<unknown>) => run(),
}));
vi.mock('@temporalio/client', () => ({ Client: class {}, Connection: { connect: vi.fn() }, WorkflowHandle: class {} }));
vi.mock('@temporalio/common', () => ({ Duration: {} }));

import { TemporalJobRunner } from '@alga-psa/jobs/runners/TemporalJobRunner';

const FOUR_HOURS_MS = 4 * 60 * 60 * 1000;

function temporalRunner() {
  const start = vi.fn(async () => ({ workflowId: 'wf-1', firstExecutionRunId: 'run-1' }));
  const runner = new (TemporalJobRunner as any)({ workflow: { start } }, { taskQueue: 'q' });
  return { runner, start };
}

describe('declared job timeouts', () => {
  beforeEach(() => {
    inserted.mockClear();
  });

  it('gives a Temporal workflow the handler\'s own timeout when it exceeds an hour', async () => {
    const { runner, start } = temporalRunner();
    await runner.registerHandler({ name: 'migration_prepare', handler: async () => {}, timeoutMs: FOUR_HOURS_MS });

    await runner.scheduleJob('migration_prepare', { tenantId: 'tenant-1' });

    expect(start.mock.calls[0][1]).toMatchObject({ workflowExecutionTimeout: `${FOUR_HOURS_MS}ms` });
  });

  it('uses the native apply retry budget only for Temporal', async () => {
    const { runner, start } = temporalRunner();
    await runner.registerHandler({ name: 'migration_apply', handler: async () => {},
      timeoutMs: 60 * 60 * 1000, workflowExecutionTimeoutMs: 13 * 60 * 60 * 1000 });
    await runner.scheduleJob('migration_apply', { tenantId: 'tenant-1' });
    expect(start.mock.calls[0][1]).toMatchObject({ workflowExecutionTimeout: `${13 * 60 * 60 * 1000}ms` });
  });

  it('leaves every shorter job on the hour it had before', async () => {
    const { runner, start } = temporalRunner();
    await runner.registerHandler({ name: 'invoice_zip', handler: async () => {}, timeoutMs: 10 * 60 * 1000 });

    await runner.scheduleJob('invoice_zip', { tenantId: 'tenant-1' });

    expect(start.mock.calls[0][1]).toMatchObject({ workflowExecutionTimeout: `${60 * 60 * 1000}ms` });
  });
});

describe('pg-boss execution', () => {
  it('runs a handler as the system, whoever scheduled the job', async () => {
    const { PgBossJobRunner } = await import('@/lib/jobs/runners/PgBossJobRunner');
    const { getWriteOrigin, runWithWriteOrigin } = await import('@alga-psa/db/writeOrigin');
    const work = vi.fn(async (..._args: any[]) => undefined);
    const runner = new (PgBossJobRunner as any)(
      { createQueue: vi.fn(async () => undefined), work },
      { updateJobStatus: vi.fn(async () => undefined) },
      {},
    );
    let seen: unknown;
    await runWithWriteOrigin({ kind: 'ui' }, () => runner.registerHandler({ name: 'croquet', handler: async () => { seen = getWriteOrigin(); } }));
    const worker = work.mock.calls[0].at(-1) as (jobs: unknown[]) => Promise<void>;
    await runWithWriteOrigin({ kind: 'ui' }, () => worker([{ id: 'job-1', name: 'croquet', data: { tenantId: 'tenant-1' } }]));
    expect(seen).toEqual({ kind: 'system' });
  });
});

describe('pg-boss expiry', () => {
  it('expires a job no sooner than the handler says, and never sooner than pg-boss would', async () => {
    // The runner is wired to a real PgBoss and a real JobService, so the module
    // is loaded for its send options alone: a long handler carries an explicit
    // expiry, a short one carries nothing and keeps pg-boss's 15-minute default.
    const { PgBossJobRunner } = await import('@/lib/jobs/runners/PgBossJobRunner');
    const send = vi.fn(async () => 'external-1');
    const runner = new (PgBossJobRunner as any)(
      { createQueue: vi.fn(async () => undefined), send, work: vi.fn(async () => undefined) },
      {},
      {},
    );
    runner.handlers.set('migration_prepare', { name: 'migration_prepare', handler: async () => {}, timeoutMs: FOUR_HOURS_MS });
    runner.handlers.set('invoice_zip', { name: 'invoice_zip', handler: async () => {}, timeoutMs: 10 * 60 * 1000 });
    runner.handlers.set('migration_apply', { name: 'migration_apply', handler: async () => {},
      timeoutMs: 60 * 60 * 1000, workflowExecutionTimeoutMs: 13 * 60 * 60 * 1000 });
    runner.createJobRecord = async () => ({ jobId: 'job-1' });
    runner.updateJobExternalId = async () => undefined;

    await runner.scheduleJob('migration_prepare', { tenantId: 'tenant-1' });
    expect(send.mock.calls[0][2]).toEqual({ expireInSeconds: FOUR_HOURS_MS / 1000 });

    await runner.scheduleJob('invoice_zip', { tenantId: 'tenant-1' });
    expect(send.mock.calls[1][2]).toEqual({});

    await runner.scheduleJob('migration_apply', { tenantId: 'tenant-1' });
    expect(send.mock.calls[2][2]).toEqual({ expireInSeconds: 3600 });
  });
});
