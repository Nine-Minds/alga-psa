import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  createTenantKnex: vi.fn(),
  tenantDb: vi.fn(),
  getCurrentUser: vi.fn(),
  hasPermission: vi.fn(),
  getPriceBook: vi.fn(),
  preflight: vi.fn(),
  table: vi.fn(),
  where: vi.fn(),
  whereIn: vi.fn(),
  first: vi.fn(),
  update: vi.fn(),
}));

vi.mock('@alga-psa/db', async importOriginal => ({
  ...await importOriginal<any>(),
  createTenantKnex: mocks.createTenantKnex,
  tenantDb: mocks.tenantDb,
}));
vi.mock('@alga-psa/user-composition/actions', () => ({ getCurrentUser: mocks.getCurrentUser }));
vi.mock('@alga-psa/auth', () => ({ hasPermission: mocks.hasPermission }));
vi.mock('@alga-psa/core/server', () => ({ featureFlags: { isEnabled: vi.fn(async () => true) } }));
vi.mock('@alga-psa/billing/lib/catalog/priceBooks', () => ({ getPriceBook: mocks.getPriceBook }));
vi.mock('@/lib/jobs/initializeJobRunner', () => ({ initializeJobRunner: vi.fn() }));
vi.mock('@/lib/jobs/JobRunnerFactory', () => ({ getJobRunner: vi.fn() }));
vi.mock('../../../lib/migrations/MigrationPlanner', () => ({
  MigrationPlanner: class {
    preflight = mocks.preflight;
  },
  parseConfiguration: (raw: unknown) => typeof raw === 'string' ? JSON.parse(raw) : raw ?? {},
}));

import { preflightMigrationJob } from '../../../lib/migrations/migrationActions';

describe('preflightMigrationJob failure recovery', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getCurrentUser.mockResolvedValue({ tenant: 'tenant-1', user_id: 'user-1' });
    mocks.hasPermission.mockResolvedValue(true);
    mocks.createTenantKnex.mockResolvedValue({ knex: { fn: { now: () => 'database-now' }, raw: vi.fn().mockResolvedValue({ rows: [{ token: 'database-now' }] }) } });
    mocks.tenantDb.mockReturnValue({ table: mocks.table });
    mocks.table.mockReturnValue({ where: mocks.where });
    mocks.where.mockReturnValue({ first: mocks.first, update: mocks.update, whereIn: mocks.whereIn, distinct: vi.fn().mockResolvedValue([]) });
    mocks.whereIn.mockReturnValue({ first: vi.fn().mockResolvedValue(undefined) });
    mocks.update.mockImplementation(() => ({
      returning: vi.fn().mockResolvedValue([{ migration_job_id: 'job-1' }]),
    }));
  });

  it('reverts the job out of preflighting and rethrows when the planner fails', async () => {
    mocks.first.mockResolvedValue({ migration_job_id: 'job-1', state: 'ready', updated_at: new Date(), configuration: '{}' });
    mocks.preflight.mockRejectedValue(new Error('remaining connection slots are reserved'));

    await expect(preflightMigrationJob('job-1')).rejects.toThrow('remaining connection slots');

    expect(mocks.update).toHaveBeenNthCalledWith(1, { state: 'preflighting', reviewed_preview_fingerprint: null, reviewed_catalog_snapshot: null, reviewed_impact_snapshot: null, updated_at: 'database-now' });
    expect(mocks.update).toHaveBeenNthCalledWith(2, {
      state: 'needs_configuration',
      preflighted_at: null,
      updated_at: 'database-now',
    });
  });

  it('refuses a job that is actively preflighting', async () => {
    mocks.first.mockResolvedValue({ migration_job_id: 'job-1', state: 'preflighting', updated_at: new Date(), configuration: '{}' });
    await expect(preflightMigrationJob('job-1')).rejects.toThrow('cannot be preflighted');
    expect(mocks.preflight).not.toHaveBeenCalled();
  });

  it('re-runs a job stuck in preflighting past the stale window', async () => {
    mocks.first.mockResolvedValue({
      migration_job_id: 'job-1',
      state: 'preflighting',
      updated_at: new Date(Date.now() - 10 * 60 * 1000),
      configuration: '{}',
    });
    mocks.preflight.mockResolvedValue({ state: 'ready', issues: [], plan: [], preflightedAt: 'now' });

    await expect(preflightMigrationJob('job-1')).resolves.toMatchObject({ state: 'ready' });
    expect(mocks.preflight).toHaveBeenCalledOnce();
  });
  it('re-preflights an unpublished failed price book without clearing its durable ledger', async () => {
    mocks.first.mockResolvedValue({
      migration_job_id: 'job-retry', price_book_id: 'book-1', price_book_currency_code: 'USD', state: 'failed', job_id: 'runner-attempt-previous', updated_at: new Date(),
      configuration: JSON.stringify({ priceBook: { priceBookId: 'book-1', effectiveDate: '2027-01-01', currency: 'USD' } }),
    });
    mocks.getPriceBook.mockResolvedValue({ price_book_id: 'book-1', status: 'draft', effective_date: '2027-01-01' });
    mocks.preflight.mockResolvedValue({ state: 'ready', issues: [], plan: [], preflightedAt: 'now' });

    await expect(preflightMigrationJob('job-retry')).resolves.toMatchObject({ state: 'ready' });

    expect(mocks.update).toHaveBeenNthCalledWith(1, {
      state: 'needs_configuration', job_id: null, preflighted_at: null, cancel_requested_at: null,
      error: null, updated_at: 'database-now',
    });
    expect(mocks.update).toHaveBeenNthCalledWith(2, { state: 'preflighting', reviewed_preview_fingerprint: null, reviewed_catalog_snapshot: null, reviewed_impact_snapshot: null, updated_at: 'database-now' });
    expect(mocks.preflight).toHaveBeenCalledOnce();
  });

  it('allows a failed dispatch to be preflighted again with its saved configuration', async () => {
    mocks.first.mockResolvedValue({ migration_job_id: 'job-1', state: 'failed', updated_at: new Date(), configuration: '{}' });
    mocks.preflight.mockResolvedValue({ state: 'ready', issues: [], plan: [], preflightedAt: 'now' });
    await expect(preflightMigrationJob('job-1')).resolves.toMatchObject({ state: 'ready' });
    expect(mocks.preflight).toHaveBeenCalledWith('job-1', { reservationUpdatedAt: 'database-now' });
  });
});
