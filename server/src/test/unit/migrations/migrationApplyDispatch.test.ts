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
  first: vi.fn(),
  whereNull: vi.fn(),
  whereIn: vi.fn(),
  update: vi.fn(),
}));
let jobState = 'ready';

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
  beforeEach(() => {
    vi.clearAllMocks();
    jobState = 'ready';
    mocks.getCurrentUser.mockResolvedValue({ tenant: 'tenant-1', user_id: 'user-1' });
    mocks.hasPermission.mockResolvedValue(true);
    mocks.createTenantKnex.mockResolvedValue({ knex: { fn: { now: () => 'database-now' } } });
    mocks.tenantDb.mockReturnValue({ table: mocks.table });
    mocks.table.mockReturnValue({ where: mocks.where });
    mocks.where.mockReturnValue({ first: mocks.first, update: mocks.update, whereNull: mocks.whereNull, whereIn: mocks.whereIn });
    mocks.whereNull.mockReturnValue({ update: mocks.update });
    mocks.whereIn.mockReturnValue({ first: vi.fn().mockResolvedValue(null) });
    mocks.first.mockImplementation(async () => ({ migration_job_id: 'migration-1', state: jobState, price_book_id: null }));
    mocks.update.mockImplementation(async (values: { state?: string }) => {
      if (values.state) jobState = values.state;
      return 1;
    });
    mocks.initializeJobRunner.mockResolvedValue(undefined);
    mocks.getJobRunner.mockResolvedValue({ scheduleJob: mocks.scheduleJob });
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
      userId: 'user-1',
    });
    expect(mocks.update).toHaveBeenNthCalledWith(1, {
      state: 'queued',
      queued_at: 'database-now',
      updated_at: 'database-now',
    });
    expect(mocks.update).toHaveBeenNthCalledWith(2, {
      job_id: 'runner-job-42',
      updated_at: 'database-now',
    });
  });

  it('leaves the migration unqueued when runner scheduling fails', async () => {
    mocks.scheduleJob.mockRejectedValue(new Error('Temporal unavailable'));

    await expect(executeMigrationJob('migration-1')).rejects.toThrow('Temporal unavailable');

    expect(mocks.scheduleJob).toHaveBeenCalledOnce();
    expect(mocks.update).toHaveBeenNthCalledWith(1, {
      state: 'queued', queued_at: 'database-now', updated_at: 'database-now',
    });
    expect(mocks.update).toHaveBeenNthCalledWith(2, {
      state: 'failed', error: 'Temporal unavailable', updated_at: 'database-now',
    });
  });

  it('does not move a worker-advanced state backwards after scheduling resolves', async () => {
    mocks.scheduleJob.mockImplementation(async () => {
      // The worker starts while scheduleJob is still awaiting its hand-off.
      jobState = 'applying';
      return { jobId: 'runner-job-43', externalId: 'temporal-workflow-43' };
    });

    await expect(executeMigrationJob('migration-1')).resolves.toEqual({ jobId: 'runner-job-43' });

    expect(mocks.update).toHaveBeenNthCalledWith(1, {
      state: 'queued', queued_at: 'database-now', updated_at: 'database-now',
    });
    expect(mocks.update).toHaveBeenNthCalledWith(2, {
      job_id: 'runner-job-43', updated_at: 'database-now',
    });
    expect(mocks.update).not.toHaveBeenCalledWith(expect.objectContaining({ state: 'queued', job_id: 'runner-job-43' }));
    expect(jobState).toBe('applying');
  });

  it('retries a failed ordinary AMP dispatch on the same reviewed job without re-saving configuration', async () => {
    mocks.scheduleJob.mockRejectedValueOnce(new Error('Temporal unavailable'))
      .mockResolvedValueOnce({ jobId: 'runner-job-retry', externalId: 'temporal-retry' });

    await expect(executeMigrationJob('migration-1')).rejects.toThrow('Temporal unavailable');
    expect(jobState).toBe('failed');
    mocks.update.mockClear();

    await expect(executeMigrationJob('migration-1')).resolves.toEqual({ jobId: 'runner-job-retry' });

    expect(mocks.scheduleJob).toHaveBeenCalledTimes(2);
    expect(mocks.update.mock.calls).toEqual([
      [{ state: 'ready', job_id: null, cancel_requested_at: null, error: null, updated_at: 'database-now' }],
      [{ state: 'queued', queued_at: 'database-now', updated_at: 'database-now' }],
      [{ job_id: 'runner-job-retry', updated_at: 'database-now' }],
    ]);
    expect(jobState).toBe('queued');
  });
});
