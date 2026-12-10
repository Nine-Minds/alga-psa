import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  createTenantKnex: vi.fn(),
  tenantDb: vi.fn(),
  getCurrentUser: vi.fn(),
  hasPermission: vi.fn(),
  initializeJobRunner: vi.fn(),
  getJobRunner: vi.fn(),
  scheduleJob: vi.fn(),
  table: vi.fn(),
  where: vi.fn(),
  update: vi.fn(),
}));

vi.mock('@alga-psa/db', async importOriginal => ({
  ...await importOriginal<any>(),
  createTenantKnex: mocks.createTenantKnex,
  tenantDb: mocks.tenantDb,
}));
vi.mock('@alga-psa/user-composition/actions', () => ({ getCurrentUser: mocks.getCurrentUser }));
vi.mock('@alga-psa/auth', () => ({ hasPermission: mocks.hasPermission }));
vi.mock('@/lib/jobs/initializeJobRunner', () => ({ initializeJobRunner: mocks.initializeJobRunner }));
vi.mock('@/lib/jobs/JobRunnerFactory', () => ({ getJobRunner: mocks.getJobRunner }));

import { executeMigrationJob } from '../../../lib/migrations/migrationActions';

describe('executeMigrationJob dispatch', () => {
  let row: Record<string, unknown>;
  let unresolvedConflict: Record<string, unknown> | undefined;

  beforeEach(() => {
    vi.resetAllMocks();
    row = { migration_job_id: 'migration-1', state: 'ready', job_id: null, queued_at: null };
    unresolvedConflict = undefined;
    mocks.getCurrentUser.mockResolvedValue({ tenant: 'tenant-1', user_id: 'user-1' });
    mocks.hasPermission.mockResolvedValue(true);
    mocks.createTenantKnex.mockResolvedValue({ knex: { fn: { now: () => 'database-now' } } });
    mocks.tenantDb.mockReturnValue({ table: mocks.table });
    mocks.table.mockImplementation((tableName: string) => {
      if (tableName === 'migration_staged_records') {
        return {
          where: (filters: Record<string, unknown>) => ({
            first: async () =>
              filters.planned_outcome === 'conflict' ? unresolvedConflict : undefined,
          }),
        };
      }
      return { where: mocks.where };
    });
    mocks.where.mockImplementation((filters: Record<string, unknown>) => ({
      first: async () => ({ ...row }),
      update: async (values: Record<string, unknown>) => {
        mocks.update(values);
        if (!Object.entries(filters).every(([key, value]) => row[key] === value)) return 0;
        Object.assign(row, values);
        return 1;
      },
    }));
    mocks.initializeJobRunner.mockResolvedValue(undefined);
    mocks.getJobRunner.mockResolvedValue({ scheduleJob: mocks.scheduleJob });
  });

  it('rejects dispatch when unresolved reconciliation conflicts remain', async () => {
    unresolvedConflict = { migration_staged_record_id: 'staged-conflict-1' };

    await expect(executeMigrationJob('migration-1')).rejects.toThrow(
      'All reconciliation conflicts must be resolved before running the migration.'
    );

    expect(mocks.scheduleJob).not.toHaveBeenCalled();
    expect(row.state).toBe('ready');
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
    expect(row).toMatchObject({ state: 'queued', job_id: 'runner-job-42', queued_at: expect.any(Date) });
    expect(mocks.tenantDb).toHaveBeenCalledWith(expect.anything(), 'tenant-1');
  });

  it('restores the ready migration when runner scheduling fails', async () => {
    mocks.scheduleJob.mockRejectedValue(new Error('Temporal unavailable'));

    await expect(executeMigrationJob('migration-1')).rejects.toThrow('Temporal unavailable');

    expect(mocks.scheduleJob).toHaveBeenCalledOnce();
    expect(row).toMatchObject({ state: 'ready', job_id: null, queued_at: null });
  });

  it('queues before dispatch and preserves a fast worker completion', async () => {
    mocks.scheduleJob.mockImplementation(async () => {
      expect(row.state).toBe('queued');
      row.state = 'completed';
      return { jobId: 'fast-worker-job' };
    });

    await expect(executeMigrationJob('migration-1')).resolves.toEqual({ jobId: 'fast-worker-job' });

    expect(row).toMatchObject({ state: 'completed', job_id: 'fast-worker-job' });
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
    expect(row).toMatchObject({ state: 'queued', job_id: 'single-job' });
  });

  it('does not reset a worker state when dispatch reports an error after starting it', async () => {
    mocks.scheduleJob.mockImplementation(async () => {
      row.state = 'applying';
      throw new Error('Dispatch acknowledgement failed');
    });

    await expect(executeMigrationJob('migration-1')).rejects.toThrow('Dispatch acknowledgement failed');

    expect(row.state).toBe('applying');
  });

  it('restores readiness when scheduling returns no job id', async () => {
    mocks.scheduleJob.mockResolvedValue({});

    await expect(executeMigrationJob('migration-1')).rejects.toThrow('without returning a job id');

    expect(row).toMatchObject({ state: 'ready', job_id: null, queued_at: null });
  });

  it('does not overwrite a newer run when the old dispatch returns late', async () => {
    mocks.scheduleJob.mockImplementation(async () => {
      row.queued_at = new Date((row.queued_at as Date).getTime() + 1);
      row.job_id = 'newer-run';
      return { jobId: 'older-run' };
    });

    await executeMigrationJob('migration-1');

    expect(row.job_id).toBe('newer-run');
  });

  it('does not restore readiness if linking a dispatched job fails', async () => {
    mocks.scheduleJob.mockImplementation(async () => {
      mocks.where.mockReturnValue({ update: async () => { throw new Error('Database unavailable'); } });
      return { jobId: 'dispatched-job' };
    });

    await expect(executeMigrationJob('migration-1')).rejects.toThrow('Database unavailable');

    expect(row.state).toBe('queued');
  });
});
