import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { itilSqliteKnex } from '../../../../../shared/test-utils/itilSqliteKnex';

const state = vi.hoisted(() => ({ db: null as any, preflight: vi.fn(), apply: vi.fn(), locked: false, connect: vi.fn() }));
// The direct-session double executes domain DML through the SQLite fixture.
// Endpoint selection and disconnect lifecycle are covered in migrationApplyLock.test.ts.
vi.mock('pg', async importOriginal => ({
  ...await importOriginal<typeof import('pg')>(),
  Client: class {
    ownsLock = false;
    on() {}
    async connect() { await state.connect(); }
    query(sql: string | { text: string; values: unknown[] }, callback: any) {
      if (typeof sql !== 'string') {
        state.db.client._query({}, { sql: sql.text, bindings: sql.values })
          .then((result: any) => callback(null, result.response), callback);
        return;
      }
      this.ownsLock = !state.locked;
      if (this.ownsLock) state.locked = true;
      return Promise.resolve({ rows: [{ locked: this.ownsLock }] });
    }
    async end() { if (this.ownsLock) state.locked = false; }
  },
}));
vi.mock('@alga-psa/db', async original => ({ ...await original<any>(), runWithTenant: async (_: string, fn: any) => fn(), getConnection: async () => state.db }));
vi.mock('@alga-psa/jobs/lib/migrations/apply/MigrationPlanner', () => ({ MigrationPlanner: class { constructor(db: unknown) { expect(db).not.toBe(state.db); } preflight = state.preflight; } }));
vi.mock('@alga-psa/jobs/lib/migrations/apply/MigrationDomainApplier', () => ({ MigrationDomainApplier: class { constructor(db: unknown) { expect(db).not.toBe(state.db); } applyJob = state.apply; } }));
import { reconcileMigrationRunnerFailure } from '../../../lib/migrations/migrationRunnerRecovery';
import { handleMigrationApplyJob } from '@alga-psa/jobs/handlers/migrationApplyHandler';
import { MigrationApplyInterruptedError } from '@alga-psa/jobs/lib/migrations/apply/interruption';

let fixture: ReturnType<typeof itilSqliteKnex>;
const setConfig = vi.fn((_name: string, value: string, _local: number) => value);
const stamp = '2026-01-01T00:00:00.000Z';
const message = (overrides = {}) => ({ id: 'runner', data: {
  tenantId: 'tenant-a', userId: 'operator', migrationJobId: 'migration', jobServiceId: 'runner',
  migrationQueuedAt: stamp, ...overrides,
} }) as any;
const job = () => state.db('migration_jobs').where({ tenant: 'tenant-a', migration_job_id: 'migration' }).first();
beforeEach(async () => {
  vi.clearAllMocks();
  state.locked = false;
  state.connect.mockReset();
  fixture = itilSqliteKnex(); state.db = fixture.db;
  vi.stubEnv('DB_HOST_ADMIN', 'direct-postgres');
  vi.stubEnv('DB_PORT_ADMIN', '5432');
  fixture.sqlite.function('set_config', setConfig);
  fixture.sqlite.exec(`CREATE TABLE migration_jobs (tenant text, migration_job_id text, state text,
    job_id text, queued_at text, started_at text, completed_at text, updated_at text, preflighted_at text,
    error text, configuration text);
    CREATE TABLE jobs (tenant text, job_id text, status text, metadata text);
    CREATE TABLE migration_job_entities (tenant text, migration_job_id text, state text,
      applied_count integer, skipped_count integer, failed_count integer);
    CREATE TABLE migration_staged_records (tenant text, migration_job_id text, payload text);
    CREATE TABLE migration_identity_mappings (tenant text, migration_job_id text, target_entity_id text);`);
  for (const tenant of ['tenant-a', 'tenant-b']) {
    await state.db('migration_jobs').insert({ tenant, migration_job_id: 'migration', state: 'queued', job_id: 'runner', queued_at: stamp, configuration: '{"board":"saved"}' });
    await state.db('jobs').insert({ tenant, job_id: 'runner', status: 'failed', metadata: JSON.stringify({ error: 'Socket closed unexpectedly', serverExecution: { executionId: 'execution', status: 'queued' } }) });
    await state.db('migration_job_entities').insert({ tenant, migration_job_id: 'migration', state: 'pending', applied_count: 0, skipped_count: 0, failed_count: 0 });
    await state.db('migration_staged_records').insert({ tenant, migration_job_id: 'migration', payload: '{"created_at":"2020-01-01"}' });
    await state.db('migration_identity_mappings').insert({ tenant, migration_job_id: 'migration', target_entity_id: 'retained' });
  }
  state.preflight.mockImplementation(async (_id, options) => {
    expect(options).toEqual({ applying: true });
    expect((await job()).state).toBe('applying');
    return { state: 'ready' };
  });
  state.apply.mockResolvedValue({ failed: 0, cancelled: false });
});
afterEach(async () => {
  try {
    // getConnection returns a shared pool. Handler queries must not seed
    // session context, including on failure, blocked, and stale deliveries.
    // The real domain applier owns transaction-local context separately.
    expect(setConfig).not.toHaveBeenCalled();
  } finally {
    await fixture.close();
    vi.unstubAllEnvs();
  }
});

describe('terminal dispatch reconciliation', () => {
  it('exposes the Redis failure without discarding staging, configuration, or the identity ledger', async () => {
    await reconcileMigrationRunnerFailure(state.db, 'tenant-a', 'migration');
    expect(await job()).toMatchObject({ state: 'failed', error: expect.stringContaining('Socket closed unexpectedly'), configuration: '{"board":"saved"}', preflighted_at: null });
    expect((await state.db('migration_jobs').where({ tenant: 'tenant-b' }).first()).state).toBe('queued');
    expect(await state.db('migration_staged_records')).toHaveLength(2);
    expect(await state.db('migration_identity_mappings')).toHaveLength(2);
    await handleMigrationApplyJob(message());
    expect(state.apply).not.toHaveBeenCalled();
  });
  it.each(['completed', 'ready'])('preserves %s migrations even when a runner failed', async current => {
    await state.db('migration_jobs').where({ tenant: 'tenant-a' }).update({ state: current });
    await reconcileMigrationRunnerFailure(state.db, 'tenant-a', 'migration');
    expect((await job()).state).toBe(current);
  });
  it.each(['uploaded', 'configuring', 'completed', 'ready'])('reads %s without direct database configuration', async current => {
    vi.stubEnv('DB_HOST_ADMIN', '');
    await state.db('migration_jobs').where({ tenant: 'tenant-a' }).update({ state: current });
    await reconcileMigrationRunnerFailure(state.db, 'tenant-a', 'migration');
    expect((await job()).state).toBe(current);
    expect(state.connect).not.toHaveBeenCalled();
  });
  it('does not open a direct connection for an active runner', async () => {
    await state.db('jobs').where({ tenant: 'tenant-a' }).update({ status: 'processing' });
    await reconcileMigrationRunnerFailure(state.db, 'tenant-a', 'migration');
    expect(state.connect).not.toHaveBeenCalled();
  });
  it.each(['missing', 'unavailable'])('keeps reads available when the recovery endpoint is %s', async failure => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      if (failure === 'missing') vi.stubEnv('DB_HOST_ADMIN', '');
      else state.connect.mockRejectedValue(new Error('direct endpoint unavailable'));
      await expect(reconcileMigrationRunnerFailure(state.db, 'tenant-a', 'migration')).resolves.toBeUndefined();
      expect((await job()).state).toBe('queued');
      expect(warning).toHaveBeenCalledOnce();
      // Another eligible job can still recover during the same list read.
      vi.stubEnv('DB_HOST_ADMIN', 'direct-postgres');
      state.connect.mockResolvedValue(undefined);
      await reconcileMigrationRunnerFailure(state.db, 'tenant-b', 'migration');
      expect((await state.db('migration_jobs').where({ tenant: 'tenant-b' }).first()).state).toBe('failed');
    } finally { warning.mockRestore(); }
  });
  it('rechecks eligibility under the lock after the pooled read', async () => {
    state.connect.mockImplementation(async () => {
      await state.db('migration_jobs').where({ tenant: 'tenant-a' }).update({ state: 'completed' });
    });
    await reconcileMigrationRunnerFailure(state.db, 'tenant-a', 'migration');
    expect((await job()).state).toBe('completed');
  });
  it('recovers a dead applying handler even when forwarding metadata still says processing', async () => {
    await state.db('migration_jobs').where({ tenant: 'tenant-a' }).update({ state: 'applying' });
    await state.db('jobs').where({ tenant: 'tenant-a' }).update({ metadata: JSON.stringify({ serverExecution: { status: 'processing' } }) });
    await reconcileMigrationRunnerFailure(state.db, 'tenant-a', 'migration');
    expect(await job()).toMatchObject({ state: 'failed', preflighted_at: null });
    expect(await state.db('migration_identity_mappings')).toHaveLength(2);
  });
  it('does not reconcile an applying handler that still owns the lock', async () => {
    await state.db('migration_jobs').where({ tenant: 'tenant-a' }).update({ state: 'applying' });
    state.locked = true;
    await reconcileMigrationRunnerFailure(state.db, 'tenant-a', 'migration');
    expect((await job()).state).toBe('applying');
    expect(state.locked).toBe(true);
  });
  it('preserves an active forwarded handler and a newer queued runner', async () => {
    await state.db('jobs').where({ tenant: 'tenant-a' }).update({ metadata: JSON.stringify({ serverExecution: { status: 'processing' } }) });
    await reconcileMigrationRunnerFailure(state.db, 'tenant-a', 'migration');
    expect((await job()).state).toBe('queued');
    await state.db('jobs').insert({ tenant: 'tenant-a', job_id: 'new-runner', status: 'processing', metadata: '{}' });
    await state.db('migration_jobs').where({ tenant: 'tenant-a' }).update({ job_id: 'new-runner' });
    await reconcileMigrationRunnerFailure(state.db, 'tenant-a', 'migration');
    expect(await job()).toMatchObject({ state: 'queued', job_id: 'new-runner' });
  });
});

describe('migration handler attempt ownership', () => {
  it('runs successive tenants through dedicated sessions without setting session context', async () => {
    state.preflight.mockResolvedValue({ state: 'ready' });
    await handleMigrationApplyJob(message());
    expect((await state.db('migration_jobs').where({ tenant: 'tenant-b' }).first()).state).toBe('queued');
    await handleMigrationApplyJob(message({ tenantId: 'tenant-b', userId: 'other-operator' }));
    expect((await job()).state).toBe('completed');
    expect((await state.db('migration_jobs').where({ tenant: 'tenant-b' }).first()).state).toBe('completed');
    expect(state.apply.mock.calls).toEqual([['migration', 'operator'], ['migration', 'other-operator']]);
  });
  it('stops a blocked preflight without setting session context', async () => {
    state.preflight.mockResolvedValue({ state: 'blocked' });
    await handleMigrationApplyJob(message());
    expect((await job()).state).toBe('blocked');
    expect(state.apply).not.toHaveBeenCalled();
    expect(state.locked).toBe(false);
  });
  it('claims before preflight, completes, and ignores duplicate delivery', async () => {
    await handleMigrationApplyJob(message());
    expect((await job()).state).toBe('completed');
    await handleMigrationApplyJob(message());
    expect(state.apply).toHaveBeenCalledOnce();
  });
  it('resumes an abandoned applying claim and preserves committed ledger identities', async () => {
    await state.db('migration_jobs').where({ tenant: 'tenant-a' }).update({ state: 'applying', started_at: stamp });
    await handleMigrationApplyJob(message());
    expect(await job()).toMatchObject({ state: 'completed', started_at: stamp });
    expect(state.apply).toHaveBeenCalledOnce();
    expect(await state.db('migration_identity_mappings')).toHaveLength(2);
    expect(state.locked).toBe(false);
  });
  it('excludes concurrent redelivery and reconciliation for the entire apply', async () => {
    state.apply.mockImplementation(async () => {
      await handleMigrationApplyJob(message());
      await reconcileMigrationRunnerFailure(state.db, 'tenant-a', 'migration');
      expect((await job()).state).toBe('applying');
      return { failed: 0, cancelled: false };
    });
    await handleMigrationApplyJob(message());
    expect(state.apply).toHaveBeenCalledOnce();
    expect((await job()).state).toBe('completed');
    expect(state.locked).toBe(false);
  });
  it('releases the lock after a failed apply', async () => {
    state.apply.mockRejectedValue(new Error('apply failed'));
    await expect(handleMigrationApplyJob(message())).rejects.toThrow('apply failed');
    expect(state.locked).toBe(false);
    expect((await job()).state).toBe('failed');
  });
  it('allows a fast worker to claim before the scheduler links its runner', async () => {
    await state.db('migration_jobs').where({ tenant: 'tenant-a' }).update({ job_id: null });
    await handleMigrationApplyJob(message());
    expect(await job()).toMatchObject({ state: 'completed', job_id: 'runner' });
  });
  it.each([{ migrationQueuedAt: '2025-01-01T00:00:00.000Z' }, { jobServiceId: 'old-runner' }])('rejects stale attempt %j before preflight or apply', async overrides => {
    await handleMigrationApplyJob(message(overrides));
    expect(state.preflight).not.toHaveBeenCalled();
    expect(state.apply).not.toHaveBeenCalled();
    expect((await job()).state).toBe('queued');
  });
  it.each([false, true])('late completion (failure=%s) cannot overwrite a newer attempt', async fail => {
    state.apply.mockImplementation(async () => {
      await state.db('migration_jobs').where({ tenant: 'tenant-a' }).update({ state: 'queued', job_id: 'new-runner', queued_at: '2026-02-01' });
      if (fail) throw new Error('old failure');
      return { failed: 0 };
    });
    if (fail) await expect(handleMigrationApplyJob(message())).rejects.toThrow('old failure');
    else await handleMigrationApplyJob(message());
    expect(await job()).toMatchObject({ state: 'queued', job_id: 'new-runner', error: null });
  });
  it('stops before applying if ownership was lost during preflight', async () => {
    state.preflight.mockImplementation(async () => {
      await state.db('migration_jobs').where({ tenant: 'tenant-a' }).update({ state: 'queued', job_id: 'new-runner' });
      return { state: 'ready' };
    });
    await handleMigrationApplyJob(message());
    expect(state.apply).not.toHaveBeenCalled();
  });
});

it('keeps an interrupted native activity applying so its next attempt can resume', async () => {
  state.apply.mockRejectedValueOnce(new MigrationApplyInterruptedError());
  await expect(handleMigrationApplyJob(message(), { signal: new AbortController().signal })).rejects.toBeInstanceOf(MigrationApplyInterruptedError);
  expect((await job()).state).toBe('applying');
  state.apply.mockResolvedValueOnce({ cancelled: false, created: 1, skipped: 2, failed: 0 });
  await handleMigrationApplyJob(message(), { signal: new AbortController().signal });
  expect((await job()).state).toBe('completed');
});
