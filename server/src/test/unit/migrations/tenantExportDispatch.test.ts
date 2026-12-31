import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  create: vi.fn(), release: vi.fn(), link: vi.fn(), initialize: vi.fn(), runner: vi.fn(), schedule: vi.fn(), active: vi.fn(), reconcile: vi.fn(), target: vi.fn(),
}));
const knex = vi.hoisted(() => ({ transaction: async (work: (trx: unknown) => unknown) => work({}) }));
vi.mock('@alga-psa/db', () => ({
  registerTenantTables: () => undefined,
  getTenantTableScope: () => undefined,
  createTenantKnex: async () => ({ knex }),
  tenantDb: () => ({ table: () => ({ forShare: () => ({ first: mocks.target }) }) }),
}));
vi.mock('@alga-psa/user-composition/actions', () => ({
  getCurrentUser: async () => ({ tenant: 'tenant-a', user_id: 'operator', user_type: 'internal' }),
}));
vi.mock('@alga-psa/auth', () => ({ hasPermission: async () => true }));
vi.mock('@/lib/jobs/initializeJobRunner', () => ({ initializeJobRunner: mocks.initialize }));
vi.mock('@/lib/jobs/JobRunnerFactory', () => ({ getJobRunner: mocks.runner }));
vi.mock('@alga-psa/jobs/lib/migrations/tenantExportJob', () => ({
  TenantExportJobRepository: class {
    create = mocks.create;
    releaseUnscheduled = mocks.release;
    linkRunner = mocks.link;
    active = mocks.active;
  },
  TenantExportSlotTakenError: class extends Error {},
  reconcileTenantExportRunnerFailure: mocks.reconcile,
  toTenantExportView: (record: unknown) => record,
}));

const { startTenantExport } = await import('@/lib/migrations/tenantExportActions');

describe('tenant export dispatch rollback', () => {
  beforeEach(() => {
    Object.values(mocks).forEach(mock => mock.mockReset());
    mocks.create.mockResolvedValue({ exportJobId: 'export-1' });
    mocks.runner.mockResolvedValue({ scheduleJob: mocks.schedule });
    mocks.schedule.mockResolvedValue({ jobId: 'runner-1' });
  });

  it.each(['initialize', 'runner', 'schedule'] as const)('releases the queued slot when %s fails and permits retry', async stage => {
    mocks[stage].mockRejectedValueOnce(new Error(`${stage} unavailable`));
    await expect(startTenantExport({ formats: ['amp'], includeFiles: true })).rejects.toThrow(`${stage} unavailable`);
    expect(mocks.release).toHaveBeenCalledExactlyOnceWith('export-1');
    expect(mocks.link).not.toHaveBeenCalled();
    if (stage !== 'schedule') expect(mocks.schedule).not.toHaveBeenCalled();

    await expect(startTenantExport({ formats: ['amp'], includeFiles: true })).resolves.toEqual({ exportJobId: 'export-1' });
    expect(mocks.link).toHaveBeenCalledWith('export-1', 'runner-1');
    expect(mocks.release).toHaveBeenCalledTimes(1);
  });

  it('recovers an export whose worker died before asking for its slot', async () => {
    mocks.active.mockResolvedValueOnce({ exportJobId: 'lost-export' });
    await startTenantExport({ formats: ['amp'], includeFiles: false });
    expect(mocks.reconcile).toHaveBeenCalledExactlyOnceWith(knex, 'tenant-a', 'lost-export');
    expect(mocks.reconcile.mock.invocationCallOrder[0]).toBeLessThan(mocks.create.mock.invocationCallOrder[0]);
  });

  it('takes no slot while the tenant is held for a full import', async () => {
    mocks.target.mockResolvedValue({ suspended_reason: 'amp_tenant_import' });
    await expect(startTenantExport({ formats: ['amp'], includeFiles: true })).resolves.toEqual({ error: 'TENANT_IMPORT_ACTIVE' });
    expect(mocks.create).not.toHaveBeenCalled();
    expect(mocks.schedule).not.toHaveBeenCalled();
  });

  it('retains a successfully dispatched slot', async () => {
    await startTenantExport({ formats: ['csv'], includeFiles: false });
    expect(mocks.schedule).toHaveBeenCalledWith('tenant_export', expect.objectContaining({ tenantId: 'tenant-a', exportJobId: 'export-1' }));
    expect(mocks.link).toHaveBeenCalledWith('export-1', 'runner-1');
    expect(mocks.release).not.toHaveBeenCalled();
  });
});
