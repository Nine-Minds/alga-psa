import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ORPHANED_QUEUED_DISPATCH_STALE_MS } from '../../../lib/migrations/queuedDispatchGuard';

interface MockJobRow {
  migration_job_id: string;
  source_system?: string;
  stagedType?: string;
  state: string;
  price_book_id: string | null;
  job_id: string | null;
  queued_at: string | null;
  cancel_requested_at: string | null;
  error: string | null;
  updated_at: string | null;
}

const mocks = vi.hoisted(() => ({
  createTenantKnex: vi.fn(),
  tenantDb: vi.fn(),
  getCurrentUser: vi.fn(),
  hasPermission: vi.fn(),
  initializeJobRunner: vi.fn(),
  getJobRunner: vi.fn(),
  scheduleJob: vi.fn(),
  updateCalls: [] as Array<{ where: Record<string, unknown>; values: Record<string, unknown>; matched: boolean }>,
  failNextLinkUpdate: false,
}));

let jobRow: MockJobRow;
let fakeNowMs: number;
let nowSequence: number;
let unresolvedConflict: Record<string, unknown> | undefined;

function nextDbTimestamp(): string {
  nowSequence += 1;
  return new Date(fakeNowMs + nowSequence).toISOString();
}

function makeQueryBuilder(tableName: string) {
  const filters: Array<(row: MockJobRow) => boolean> = [];
  const whereRecord: Record<string, unknown> = {};
  let includeDbNow = false;

  const builder: any = {
    where(arg1: any, arg2?: any, arg3?: any) {
      if (typeof arg1 === 'object' && arg1 !== null) {
        Object.assign(whereRecord, arg1);
        for (const [k, v] of Object.entries(arg1)) {
          filters.push((row) => (row as any)[k] === v);
        }
      } else if (arg3 !== undefined) {
        whereRecord[`${arg1} ${arg2}`] = arg3;
        if (arg2 === '<') filters.push((row) => String((row as any)[arg1] ?? '') < String(arg3));
      }
      return builder;
    },
    whereNull(col: string) {
      whereRecord[`${col}:null`] = true;
      filters.push((row) => (row as any)[col] === null || (row as any)[col] === undefined);
      return builder;
    },
    whereNotNull(col: string) {
      whereRecord[`${col}:notNull`] = true;
      filters.push((row) => (row as any)[col] !== null && (row as any)[col] !== undefined);
      return builder;
    },
    whereIn() {
      return builder;
    },
    async distinct() {
      if (jobRow.stagedType) return [{ entity_type: jobRow.stagedType }];
      return jobRow.source_system === 'connectwise-psa' ? [{ entity_type: 'products' }] : [];
    },
    whereRaw(sql: string, bindings: unknown[] = []) {
      whereRecord[`raw:${sql}`] = bindings;
      if (sql.includes('queued_at < now()')) {
        const staleMs = Number(bindings[0] ?? 0);
        filters.push((row) => {
          if (!row.queued_at) return false;
          return fakeNowMs - new Date(row.queued_at).getTime() > staleMs;
        });
      }
      return builder;
    },
    select(...cols: unknown[]) {
      if (cols.some((c) => typeof c === 'object' && c !== null && (c as any).__raw?.includes('db_now'))) {
        includeDbNow = true;
      }
      return builder;
    },
    async first() {
      if (tableName === 'migration_staged_records') {
        return whereRecord.planned_outcome === 'conflict' ? unresolvedConflict : null;
      }
      if (!filters.every((fn) => fn(jobRow))) return undefined;
      return includeDbNow ? { ...jobRow, db_now: new Date(fakeNowMs).toISOString() } : { ...jobRow };
    },
    update(values: Record<string, unknown>) {
      if (mocks.failNextLinkUpdate && 'job_id' in values) {
        mocks.failNextLinkUpdate = false;
        return Promise.reject(new Error('Database unavailable'));
      }
      const matched = tableName === 'migration_jobs' && filters.every((fn) => fn(jobRow));
      const resolvedValues: Record<string, unknown> = {};
      if (matched) {
        const stamp = nextDbTimestamp();
        for (const [k, v] of Object.entries(values)) {
          resolvedValues[k] = v === 'database-now' ? stamp : v;
        }
        Object.assign(jobRow, resolvedValues);
      }
      mocks.updateCalls.push({ where: { ...whereRecord }, values: { ...values }, matched });
      const count = matched ? 1 : 0;
      const promise: any = Promise.resolve(count);
      promise.returning = async () => (matched ? [{ queued_at: jobRow.queued_at }] : []);
      return promise;
    },
  };
  return builder;
}

vi.mock('@alga-psa/db', async importOriginal => ({
  ...await importOriginal<any>(),
  createTenantKnex: mocks.createTenantKnex,
  tenantDb: mocks.tenantDb,
}));
vi.mock('@alga-psa/user-composition/actions', () => ({ getCurrentUser: mocks.getCurrentUser }));
vi.mock('@alga-psa/auth', () => ({ hasPermission: mocks.hasPermission }));
vi.mock('@/lib/jobs/initializeJobRunner', () => ({ initializeJobRunner: mocks.initializeJobRunner }));
vi.mock('@/lib/jobs/JobRunnerFactory', () => ({ getJobRunner: mocks.getJobRunner }));

import { executeMigrationFromPreflight, executeMigrationJob } from '../../../lib/migrations/migrationActions';

describe('executeMigrationJob dispatch', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.updateCalls.length = 0;
    mocks.failNextLinkUpdate = false;
    unresolvedConflict = undefined;
    fakeNowMs = Date.parse('2026-12-07T12:00:00.000Z');
    nowSequence = 0;
    jobRow = {
      migration_job_id: 'migration-1',
      state: 'ready',
      price_book_id: null,
      job_id: null,
      queued_at: null,
      cancel_requested_at: null,
      error: null,
      updated_at: null,
    };
    mocks.getCurrentUser.mockResolvedValue({ tenant: 'tenant-1', user_id: 'user-1', user_type: 'internal' });
    mocks.hasPermission.mockResolvedValue(true);
    mocks.createTenantKnex.mockResolvedValue({
      knex: {
        fn: { now: () => 'database-now' },
        // The reservation reads its timestamp token before it writes it.
        raw: (sql: string) => ({ __raw: sql, rows: sql.includes('as token') ? [{ token: nextDbTimestamp() }] : [] }),
      },
    });
    mocks.tenantDb.mockReturnValue({ table: (name: string) => makeQueryBuilder(name) });
    mocks.initializeJobRunner.mockResolvedValue(undefined);
    mocks.getJobRunner.mockResolvedValue({ scheduleJob: mocks.scheduleJob });
  });

  it.each([['contracts', 'billing'], ['contracts', 'client'], ['time_entries', 'time_entry']])(
    'checks %s creation without catalog rows before reserving the job', async (type, denied) => {
      jobRow.stagedType = type;
      mocks.hasPermission.mockImplementation(async (_, resource, action) => !(resource === denied && action === 'create'));
      await expect(executeMigrationFromPreflight('migration-1')).resolves.toEqual({ error: `AMP_PERMISSION_DENIED:${denied}:create` });
      expect(mocks.scheduleJob).not.toHaveBeenCalled();
      expect(jobRow.state).toBe('ready');
    },
  );

  it('refuses a portal principal even with both contract creation grants', async () => {
    jobRow.stagedType = 'contracts';
    mocks.getCurrentUser.mockResolvedValue({ tenant: 'tenant-1', user_id: 'user-1', user_type: 'client' });
    await expect(executeMigrationFromPreflight('migration-1')).resolves.toEqual({ error: 'AMP_PERMISSION_DENIED:billing:create' });
    expect(mocks.scheduleJob).not.toHaveBeenCalled();
  });

  it('returns a localizable refusal before scheduling unpriced products without create access', async () => {
    jobRow.source_system = 'connectwise-psa';
    mocks.hasPermission.mockImplementation(async (_, resource, action) => !(resource === 'service' && action === 'create'));
    await expect(executeMigrationFromPreflight('migration-1')).resolves.toEqual({ error: 'CATALOG_CREATE_DENIED' });
    expect(mocks.scheduleJob).not.toHaveBeenCalled();
    expect(jobRow.state).toBe('ready');
  });

  it('rejects dispatch when unresolved reconciliation conflicts remain', async () => {
    unresolvedConflict = { migration_staged_record_id: 'staged-conflict-1' };

    await expect(executeMigrationJob('migration-1')).rejects.toThrow(
      'All reconciliation conflicts must be resolved before running the migration.'
    );

    expect(mocks.scheduleJob).not.toHaveBeenCalled();
    expect(jobRow.state).toBe('ready');
  });

  it('schedules the migration payload and records/returns the runner job ID', async () => {
    mocks.scheduleJob.mockResolvedValue({ jobId: 'runner-job-42', externalId: 'temporal-workflow-42' });

    await expect(executeMigrationJob('migration-1')).resolves.toEqual({ jobId: 'runner-job-42' });

    expect(mocks.initializeJobRunner).toHaveBeenCalledOnce();
    expect(mocks.scheduleJob).toHaveBeenCalledOnce();
    expect(mocks.scheduleJob).toHaveBeenCalledWith('migration_apply', {
      tenantId: 'tenant-1',
      metadata: { user_id: 'user-1', migrationJobId: 'migration-1' },
      migrationJobId: 'migration-1',
      migrationQueuedAt: expect.any(String),
      userId: 'user-1',
    });
    expect(mocks.updateCalls.map((c) => c.values)).toEqual([
      { state: 'queued', queued_at: expect.any(String), started_at: null, completed_at: null, error: null, updated_at: 'database-now' },
      { job_id: 'runner-job-42', updated_at: 'database-now' },
    ]);
    expect(jobRow.job_id).toBe('runner-job-42');
    expect(mocks.tenantDb).toHaveBeenCalledWith(expect.anything(), 'tenant-1');
  });

  it('marks the migration failed when runner scheduling fails', async () => {
    mocks.scheduleJob.mockRejectedValue(new Error('Temporal unavailable'));

    await expect(executeMigrationJob('migration-1')).rejects.toThrow('Temporal unavailable');

    expect(mocks.scheduleJob).toHaveBeenCalledOnce();
    expect(mocks.updateCalls.map((c) => c.values)).toEqual([
      { state: 'queued', queued_at: expect.any(String), started_at: null, completed_at: null, error: null, updated_at: 'database-now' },
      { state: 'failed', error: 'Temporal unavailable', updated_at: 'database-now' },
    ]);
    expect(jobRow.state).toBe('failed');
  });

  it('does not move a worker-advanced state backwards after scheduling resolves', async () => {
    mocks.scheduleJob.mockImplementation(async () => {
      // The worker starts while scheduleJob is still awaiting its hand-off.
      jobRow.state = 'applying';
      return { jobId: 'runner-job-43', externalId: 'temporal-workflow-43' };
    });

    await expect(executeMigrationJob('migration-1')).resolves.toEqual({ jobId: 'runner-job-43' });

    expect(mocks.updateCalls.map((c) => c.values)).toEqual([
      { state: 'queued', queued_at: expect.any(String), started_at: null, completed_at: null, error: null, updated_at: 'database-now' },
      { job_id: 'runner-job-43', updated_at: 'database-now' },
    ]);
    expect(jobRow.state).toBe('applying');
    expect(jobRow.job_id).toBe('runner-job-43');
  });

  it('queues before dispatch and preserves a fast worker completion', async () => {
    mocks.scheduleJob.mockImplementation(async () => {
      expect(jobRow.state).toBe('queued');
      jobRow.state = 'completed';
      return { jobId: 'fast-worker-job' };
    });

    await expect(executeMigrationJob('migration-1')).resolves.toEqual({ jobId: 'fast-worker-job' });

    expect(jobRow).toMatchObject({ state: 'completed', job_id: 'fast-worker-job' });
  });

  it('dispatches only once when two callers read the same ready migration', async () => {
    mocks.scheduleJob.mockResolvedValue({ jobId: 'single-job' });

    const results = await Promise.allSettled([
      executeMigrationJob('migration-1'),
      executeMigrationJob('migration-1'),
    ]);

    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter(result => result.status === 'rejected')).toHaveLength(1);
    expect(mocks.scheduleJob).toHaveBeenCalledOnce();
    expect(jobRow).toMatchObject({ state: 'queued', job_id: 'single-job' });
  });

  it('does not reset a worker state when dispatch reports an error after starting it', async () => {
    mocks.scheduleJob.mockImplementation(async () => {
      jobRow.state = 'applying';
      throw new Error('Dispatch acknowledgement failed');
    });

    await expect(executeMigrationJob('migration-1')).rejects.toThrow('Dispatch acknowledgement failed');

    expect(jobRow.state).toBe('applying');
  });

  it('marks failed when scheduling returns no job id', async () => {
    mocks.scheduleJob.mockResolvedValue({});

    await expect(executeMigrationJob('migration-1')).rejects.toThrow('without returning a job id');

    expect(jobRow.state).toBe('failed');
  });

  it('does not overwrite a newer run when the old dispatch returns late', async () => {
    mocks.scheduleJob.mockImplementation(async () => {
      jobRow.queued_at = new Date(Date.parse(jobRow.queued_at!) + 1).toISOString();
      jobRow.job_id = 'newer-run';
      return { jobId: 'older-run' };
    });

    await executeMigrationJob('migration-1');

    expect(jobRow.job_id).toBe('newer-run');
  });

  it('does not restore readiness if linking a dispatched job fails', async () => {
    mocks.scheduleJob.mockImplementation(async () => {
      mocks.failNextLinkUpdate = true;
      return { jobId: 'dispatched-job' };
    });

    await expect(executeMigrationJob('migration-1')).rejects.toThrow('Database unavailable');

    expect(jobRow.state).toBe('queued');
  });

  it('retries a failed ordinary AMP dispatch on the same reviewed job without re-saving configuration', async () => {
    mocks.scheduleJob.mockRejectedValueOnce(new Error('Temporal unavailable'))
      .mockResolvedValueOnce({ jobId: 'runner-job-retry', externalId: 'temporal-retry' });

    await expect(executeMigrationJob('migration-1')).rejects.toThrow('Temporal unavailable');
    expect(jobRow.state).toBe('failed');
    mocks.updateCalls.length = 0;

    await expect(executeMigrationJob('migration-1')).resolves.toEqual({ jobId: 'runner-job-retry' });

    expect(mocks.scheduleJob).toHaveBeenCalledTimes(2);
    expect(mocks.updateCalls.map((c) => c.values)).toEqual([
      { state: 'ready', job_id: null, cancel_requested_at: null, error: null, updated_at: 'database-now' },
      { state: 'queued', queued_at: expect.any(String), started_at: null, completed_at: null, error: null, updated_at: 'database-now' },
      { job_id: 'runner-job-retry', updated_at: 'database-now' },
    ]);
    expect(jobRow.state).toBe('queued');
    expect(jobRow.job_id).toBe('runner-job-retry');
  });

  it('rejects a concurrent executeMigrationJob while a fresh queued reservation is awaiting scheduleJob', async () => {
    let releaseFirst!: (result: { jobId: string }) => void;
    const firstSchedule = new Promise<{ jobId: string }>((resolve) => { releaseFirst = resolve; });
    mocks.scheduleJob.mockReturnValueOnce(firstSchedule);

    const firstAttempt = executeMigrationJob('migration-1');
    // Flush until scheduleJob is awaited and the fresh queued reservation is committed.
    await vi.waitFor(() => expect(mocks.scheduleJob).toHaveBeenCalledTimes(1));
    expect(jobRow.state).toBe('queued');
    expect(jobRow.job_id).toBeNull();

    // Concurrent Apply immediately sees the fresh reservation and must not reclaim it.
    await expect(executeMigrationJob('migration-1')).rejects.toThrow(/Only a ready job/);
    expect(mocks.scheduleJob).toHaveBeenCalledTimes(1);

    releaseFirst({ jobId: 'runner-first' });
    await expect(firstAttempt).resolves.toEqual({ jobId: 'runner-first' });
    expect(jobRow.job_id).toBe('runner-first');
  });

  it('prevents a failing slow first dispatch from clobbering a newer reclaimed reservation', async () => {
    let rejectFirst!: (err: Error) => void;
    const firstSchedule = new Promise<{ jobId: string }>((_resolve, reject) => { rejectFirst = reject; });
    let releaseSecond!: (result: { jobId: string }) => void;
    const secondSchedule = new Promise<{ jobId: string }>((resolve) => { releaseSecond = resolve; });
    mocks.scheduleJob.mockReturnValueOnce(firstSchedule).mockReturnValueOnce(secondSchedule);

    const firstAttempt = executeMigrationJob('migration-1');
    await vi.waitFor(() => expect(mocks.scheduleJob).toHaveBeenCalledTimes(1));

    // Advance past the staleness window so the second attempt legitimately reclaims the reservation.
    fakeNowMs += ORPHANED_QUEUED_DISPATCH_STALE_MS + 5_000;
    const secondAttempt = executeMigrationJob('migration-1');
    await vi.waitFor(() => expect(mocks.scheduleJob).toHaveBeenCalledTimes(2));

    // The slow first dispatch now fails; its catch must not overwrite the newer queued reservation.
    rejectFirst(new Error('first dispatch timed out'));
    await expect(firstAttempt).rejects.toThrow('first dispatch timed out');
    expect(jobRow.state).toBe('queued');
    expect(jobRow.error).toBeNull();

    releaseSecond({ jobId: 'runner-second' });
    await expect(secondAttempt).resolves.toEqual({ jobId: 'runner-second' });
    expect(jobRow.job_id).toBe('runner-second');
    expect(jobRow.state).toBe('queued');
  });

  it('preserves cancel_requested_at on a queued reservation before job_id is recorded and refuses orphan reclaim', async () => {
    let rejectSchedule!: (err: Error) => void;
    mocks.scheduleJob.mockReturnValueOnce(new Promise((_resolve, reject) => { rejectSchedule = reject; }));

    const attempt = executeMigrationJob('migration-1');
    await vi.waitFor(() => expect(mocks.scheduleJob).toHaveBeenCalledTimes(1));

    // Operator requests cancellation while scheduleJob is still pending.
    const cancelledAt = new Date(fakeNowMs + 500).toISOString();
    jobRow.cancel_requested_at = cancelledAt;

    // Even after the staleness window passes, a cancelled queued job must never be reclaimed.
    fakeNowMs += ORPHANED_QUEUED_DISPATCH_STALE_MS + 5_000;
    await expect(executeMigrationJob('migration-1')).rejects.toThrow(/Only a ready job/);
    expect(jobRow.cancel_requested_at).toBe(cancelledAt);
    expect(mocks.scheduleJob).toHaveBeenCalledTimes(1);

    // When the pending dispatch fails, it transitions to cancelled and preserves cancel_requested_at.
    rejectSchedule(new Error('runner down'));
    await expect(attempt).rejects.toThrow('runner down');
    expect(jobRow.state).toBe('cancelled');
    expect(jobRow.cancel_requested_at).toBe(cancelledAt);
  });

  it('reclaims a stale uncancelled orphaned queued reservation without clearing cancel_requested_at', async () => {
    jobRow.state = 'queued';
    jobRow.job_id = null;
    jobRow.queued_at = new Date(fakeNowMs - ORPHANED_QUEUED_DISPATCH_STALE_MS - 10_000).toISOString();
    mocks.scheduleJob.mockResolvedValue({ jobId: 'runner-recovered' });

    await expect(executeMigrationJob('migration-1')).resolves.toEqual({ jobId: 'runner-recovered' });

    expect(mocks.scheduleJob).toHaveBeenCalledTimes(1);
    expect(mocks.updateCalls[0].values).toEqual({
      state: 'ready',
      job_id: null,
      error: null,
      updated_at: 'database-now',
    });
    expect(mocks.updateCalls[0].values).not.toHaveProperty('cancel_requested_at');
    expect(jobRow.job_id).toBe('runner-recovered');
  });
});
