import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { itilSqliteKnex } from '../../../../../shared/test-utils/itilSqliteKnex';

const deleteSystemArtifact = vi.fn(async (..._args: unknown[]) => true);
const deleteFile = vi.fn(async () => {});
vi.mock('@alga-psa/storage/StorageService', () => ({
  StorageService: {
    deleteSystemArtifact: (...args: unknown[]) => deleteSystemArtifact(...args),
    deleteFile: (...args: unknown[]) => deleteFile(...(args as [])),
  },
}));

const { WorkspaceExportLimitError } = await import('@alga-psa/jobs/lib/migrations/workspaceExport');
const { TenantExportArtifactTooLargeError, tenantExportFailureReason } = await import('@alga-psa/jobs/handlers/tenantExportHandler');
const { TENANT_EXPORT_HEARTBEAT_MS, TENANT_EXPORT_STALE_MINUTES, TenantExportJobRepository, toTenantExportView, TenantExportSlotTakenError, expireTenantExports, reconcileTenantExportRunnerFailure } = await import('@alga-psa/jobs/lib/migrations/tenantExportJob');

const SCHEMA = `CREATE TABLE tenant_export_jobs (
  tenant text, export_job_id text DEFAULT (lower(hex(randomblob(16)))), requested_by text, state text,
  formats text, include_files integer, profile text, job_id text, attempt integer DEFAULT 0, package_id text, progress text,
  row_counts text, exclusions text, artifacts text, error text, error_code text, error_values text,
  queued_at text, started_at text,
  cancel_requested_at text, completed_at text, expires_at text, export_kind text, request text, dismissed_at text,
  created_at text DEFAULT CURRENT_TIMESTAMP, updated_at text DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (tenant, export_job_id));
CREATE UNIQUE INDEX tenant_export_jobs_tenant_active_uk ON tenant_export_jobs (tenant)
  WHERE state IN ('queued', 'running') AND export_kind IS NULL;
CREATE TABLE jobs (tenant text, job_id text, status text);
CREATE TABLE external_files (tenant text, file_id text, metadata text, is_deleted boolean DEFAULT false);`;

const ARTIFACTS = [
  { kind: 'amp' as const, fileId: 'file-amp', fileName: 'export.amp', size: 2048, sha256: 'a'.repeat(64) },
  { kind: 'csv' as const, fileId: 'file-csv', fileName: 'export-csv.zip', size: 1024, sha256: 'b'.repeat(64) },
];

let fixture: ReturnType<typeof itilSqliteKnex>;
let repository: InstanceType<typeof TenantExportJobRepository>;

beforeEach(() => {
  deleteSystemArtifact.mockReset();
  deleteSystemArtifact.mockImplementation(async (tenant, fileId) => {
    fixture.sqlite.prepare('UPDATE external_files SET is_deleted = true WHERE tenant = ? AND file_id = ?').run(tenant, fileId);
    return true;
  });
  deleteFile.mockClear();
  fixture = itilSqliteKnex();
  fixture.sqlite.exec(SCHEMA);
  repository = new TenantExportJobRepository(fixture.db as never, 'tenant-a');
});
afterEach(async () => fixture.close());

const complete = (exportJobId: string) =>
  repository.complete(exportJobId, {
    packageId: 'package-1',
    rowCounts: { tickets: 3 },
    exclusions: [{ reason: 'secret', detail: 'Secrets are never exported.' }],
    artifacts: ARTIFACTS,
    expiresAt: new Date('2030-01-01T00:00:00.000Z'),
  });

const age = (exportJobId: string) =>
  fixture.sqlite
    .prepare('UPDATE tenant_export_jobs SET updated_at = ? WHERE export_job_id = ?')
    .run('2020-01-01 00:00:00', exportJobId);

const row = (exportJobId: string) =>
  fixture.sqlite.prepare('SELECT * FROM tenant_export_jobs WHERE export_job_id = ?').get(exportJobId) as Record<string, string>;

describe('a running export and the recovery that may outlive it', () => {
  it('releases an unscheduled slot but never deletes a claimed worker row', async () => {
    const first = await repository.create({ requestedBy: 'user-a', formats: ['amp'], includeFiles: false });
    await repository.releaseUnscheduled(first.exportJobId);
    expect(await repository.get(first.exportJobId)).toBeNull();
    const retry = await repository.create({ requestedBy: 'user-a', formats: ['amp'], includeFiles: false });
    expect(await repository.claim(retry.exportJobId, 'runner-1')).toMatchObject({ state: 'running', attempt: 1 });
    await repository.releaseUnscheduled(retry.exportJobId);
    expect((await repository.get(retry.exportJobId))?.state).toBe('running');
  });

  it('lets exactly one attempt finish the row', async () => {
    const record = await repository.create({ requestedBy: 'user-a', formats: ['amp', 'csv'], includeFiles: true });
    expect(await repository.claim(record.exportJobId, 'runner-1')).toMatchObject({ state: 'running', attempt: 1 });
    expect(await complete(record.exportJobId)).toBe(true);
    // A worker whose row was ended elsewhere (a cancel, or recovery calling it
    // lost) learns so here, and deletes its own artifacts instead of leaving
    // them in tenant storage that retention will never sweep.
    expect(await complete(record.exportJobId)).toBe(false);
  });

  it('refuses a second attempt on a row another runner owns', async () => {
    const record = await repository.create({ requestedBy: 'user-a', formats: ['amp'], includeFiles: false });
    expect(await repository.claim(record.exportJobId, 'runner-1')).toMatchObject({ state: 'running', attempt: 1 });
    expect(await repository.claim(record.exportJobId, 'runner-2')).toBeNull();
    // Not even as a restart: only the same job may start its own export over.
    expect(await repository.claim(record.exportJobId, 'runner-2', { restart: true })).toBeNull();
    expect(await repository.claim(record.exportJobId, 'runner-1')).toBeNull();
  });

  it('gives a restart its own attempt and stops the one it replaces from touching the row', async () => {
    const record = await repository.create({ requestedBy: 'user-a', formats: ['amp'], includeFiles: false });
    await repository.claim(record.exportJobId, 'runner-1');
    const first = new TenantExportJobRepository(fixture.db as never, 'tenant-a', 1);
    expect(await first.heartbeat(record.exportJobId)).toBe('live');
    expect(await repository.claim(record.exportJobId, 'runner-1', { restart: true })).toMatchObject({ state: 'running', attempt: 2 });

    expect(await first.heartbeat(record.exportJobId)).toBe('lost');
    expect(await first.attemptStatus(record.exportJobId)).toBe('lost');
    await first.fail(record.exportJobId, { code: 'UNKNOWN', message: 'late' });
    await first.markCancelled(record.exportJobId);
    await first.setArtifacts(record.exportJobId, ARTIFACTS);
    await expect(first.recordArtifact(record.exportJobId, ARTIFACTS[0])).rejects.toThrow('Export ended');
    expect(await first.complete(record.exportJobId, { packageId: null, rowCounts: {}, exclusions: [], artifacts: ARTIFACTS, expiresAt: new Date() })).toBe(false);
    expect(await repository.get(record.exportJobId)).toMatchObject({ state: 'running', attempt: 2, artifacts: [] });

    const second = new TenantExportJobRepository(fixture.db as never, 'tenant-a', 2);
    await repository.requestCancel(record.exportJobId);
    expect(await second.heartbeat(record.exportJobId)).toBe('cancel_requested');
  });

  it('never restarts an export that has ended', async () => {
    const record = await repository.create({ requestedBy: 'user-a', formats: ['amp'], includeFiles: false });
    await repository.claim(record.exportJobId, 'runner-1');
    await complete(record.exportJobId);
    expect(await repository.claim(record.exportJobId, 'runner-1', { restart: true })).toBeNull();
  });

  it('keeps file-store and runner identities out of what the browser receives', async () => {
    const record = await repository.create({ requestedBy: 'user-a', formats: ['amp', 'csv'], includeFiles: false });
    await repository.claim(record.exportJobId, 'runner-1');
    await complete(record.exportJobId);
    const view = toTenantExportView((await repository.get(record.exportJobId))!);
    expect(view.artifacts).toHaveLength(2);
    expect(view.artifacts[0]).toEqual({ kind: 'amp', fileName: 'export.amp', size: 2048, sha256: 'a'.repeat(64) });
    expect(JSON.stringify(view)).not.toMatch(/file-amp|file-csv|runner-1/);
  });

  // Nothing is written to the row while an artifact is being built, so the
  // heartbeat is the only thing standing between a slow export and recovery.
  it('touches a running row on a heartbeat and leaves a finished one alone', async () => {
    const record = await repository.create({ requestedBy: 'user-a', formats: ['amp'], includeFiles: true });
    await repository.claim(record.exportJobId, 'runner-1');
    age(record.exportJobId);
    await repository.heartbeat(record.exportJobId);
    expect(row(record.exportJobId).updated_at).not.toBe('2020-01-01 00:00:00');

    await complete(record.exportJobId);
    age(record.exportJobId);
    await repository.heartbeat(record.exportJobId);
    expect(row(record.exportJobId).updated_at).toBe('2020-01-01 00:00:00');
  });

  it('beats the staleness rule by a wide margin', () => {
    expect(TENANT_EXPORT_HEARTBEAT_MS * 4).toBeLessThan(TENANT_EXPORT_STALE_MINUTES * 60_000);
  });
});

describe('what an ended export still says about itself', () => {
  it('keeps the artifact inventory of an expired export and offers no download', async () => {
    const record = await repository.create({ requestedBy: 'user-a', formats: ['amp', 'csv'], includeFiles: true });
    await repository.claim(record.exportJobId, 'runner-1');
    await complete(record.exportJobId);
    await repository.markExpired(record.exportJobId);

    const expired = await repository.get(record.exportJobId);
    expect(expired?.state).toBe('expired');
    expect(expired?.artifacts).toEqual(ARTIFACTS);
    expect(expired?.rowCounts).toEqual({ tickets: 3 });
  });

  it('keeps no artifact on a cancelled export whose bytes were deleted', async () => {
    const record = await repository.create({ requestedBy: 'user-a', formats: ['amp'], includeFiles: true });
    await repository.claim(record.exportJobId, 'runner-1');
    expect(await repository.requestCancel(record.exportJobId)).toBe(true);
    expect(await complete(record.exportJobId)).toBe(false);
    await repository.setArtifacts(record.exportJobId, []);
    await repository.markCancelled(record.exportJobId);

    const cancelled = await repository.get(record.exportJobId);
    expect(cancelled?.state).toBe('cancelled');
    expect(cancelled?.artifacts).toEqual([]);
  });

  /**
   * An artifact's identity used to be written only by `complete()`, and `fail()`
   * blanked the list — so a worker killed between the .amp upload and the CSV
   * phase left a full copy of the tenant's book of business in object storage
   * that no row named and no sweep could find.
   */
  it('names an artifact as soon as its bytes exist, and keeps naming it after a failure', async () => {
    const record = await repository.create({ requestedBy: 'user-a', formats: ['amp', 'csv'], includeFiles: true });
    await repository.claim(record.exportJobId, 'runner-1');
    await repository.recordArtifact(record.exportJobId, ARTIFACTS[0]);

    expect((await repository.get(record.exportJobId))?.artifacts).toEqual([ARTIFACTS[0]]);

    // The pod is restarted mid-CSV; recovery ends the row.
    await repository.fail(record.exportJobId, { message: 'worker lost', code: 'RUNNER_LOST' });
    const failed = await repository.get(record.exportJobId);
    expect(failed?.state).toBe('failed');
    expect(failed?.artifacts).toEqual([ARTIFACTS[0]]);
  });

  it('records each artifact once, even when an attempt stores it again', async () => {
    const record = await repository.create({ requestedBy: 'user-a', formats: ['amp', 'csv'], includeFiles: true });
    await repository.claim(record.exportJobId, 'runner-1');
    await repository.recordArtifact(record.exportJobId, ARTIFACTS[0]);
    await repository.recordArtifact(record.exportJobId, ARTIFACTS[1]);
    await repository.recordArtifact(record.exportJobId, { ...ARTIFACTS[0], size: 4096 });

    expect((await repository.get(record.exportJobId))?.artifacts).toEqual([
      ARTIFACTS[1],
      { ...ARTIFACTS[0], size: 4096 },
    ]);
  });
});

describe('retention', () => {
  const orphan = (exportJobId: string, fileId: string, tenant = 'tenant-a', marker = 'tenant-export') => {
    fixture.sqlite.prepare('INSERT INTO external_files (tenant, file_id, metadata) VALUES (?, ?, ?)')
      .run(tenant, fileId, JSON.stringify({ alga_artifact: marker, export_job_id: exportJobId }));
  };

  it('discovers an interrupted legacy upload with an empty inventory and retries deletion', async () => {
    const record = await repository.create({ requestedBy: 'user-a', formats: ['amp'], includeFiles: true });
    await repository.claim(record.exportJobId, 'runner-1');
    await repository.setArtifacts(record.exportJobId, []);
    orphan(record.exportJobId, 'unlinked');
    orphan(record.exportJobId, 'another-tenant', 'tenant-b');
    orphan(record.exportJobId, 'ordinary-file', 'tenant-a', 'another-artifact');
    expect(await expireTenantExports(fixture.db as never, 'tenant-a')).toBe(0);
    age(record.exportJobId);
    deleteSystemArtifact.mockRejectedValueOnce(new Error('storage unavailable'));
    expect(await expireTenantExports(fixture.db as never, 'tenant-a')).toBe(0);
    expect((await repository.get(record.exportJobId))?.state).toBe('failed');
    deleteSystemArtifact.mockImplementation(async (tenant, fileId) => {
      fixture.sqlite.prepare('UPDATE external_files SET is_deleted = true WHERE tenant = ? AND file_id = ?').run(tenant, fileId);
      return true;
    });
    expect(await expireTenantExports(fixture.db as never, 'tenant-a')).toBe(1);
    expect(deleteSystemArtifact.mock.calls).toEqual([
      ['tenant-a', 'unlinked', 'user-a'], ['tenant-a', 'unlinked', 'user-a'],
    ]);
    expect(await expireTenantExports(fixture.db as never, 'tenant-a')).toBe(0);
  });

  it('discovers files omitted from a completed inventory without deleting before expiry', async () => {
    const record = await repository.create({ requestedBy: 'user-a', formats: ['amp'], includeFiles: true });
    await repository.claim(record.exportJobId, 'runner-1');
    await complete(record.exportJobId);
    orphan(record.exportJobId, 'unlinked');
    expect(await expireTenantExports(fixture.db as never, 'tenant-a')).toBe(0);
    fixture.sqlite.prepare('UPDATE tenant_export_jobs SET expires_at = ? WHERE export_job_id = ?')
      .run('2020-01-01', record.exportJobId);
    expect(await expireTenantExports(fixture.db as never, 'tenant-a')).toBe(1);
    expect(deleteSystemArtifact.mock.calls.map(call => call[1])).toEqual(['file-amp', 'file-csv', 'unlinked']);
    expect((await repository.get(record.exportJobId))?.state).toBe('expired');
    // An old worker may have omitted more than one file, even from expired history.
    orphan(record.exportJobId, 'late-discovered');
    expect(await expireTenantExports(fixture.db as never, 'tenant-a')).toBe(1);
    expect(await expireTenantExports(fixture.db as never, 'tenant-a')).toBe(0);
  });

  const expiredExport = async () => {
    const record = await repository.create({ requestedBy: 'user-a', formats: ['amp', 'csv'], includeFiles: true });
    await repository.claim(record.exportJobId, 'runner-1');
    await repository.complete(record.exportJobId, {
      packageId: 'package-1',
      rowCounts: { tickets: 3 },
      exclusions: [],
      artifacts: ARTIFACTS,
      expiresAt: new Date('2020-06-01T00:00:00.000Z'),
    });
    return record;
  };

  it('deletes the bytes without announcing a document deletion, and is idempotent', async () => {
    const record = await expiredExport();

    expect(await expireTenantExports(fixture.db as never, 'tenant-a')).toBe(1);
    // The tenant is passed, never inherited: this sweep runs with no tenant in
    // async context, and a file row read without one cannot be deleted at all.
    expect(deleteSystemArtifact.mock.calls).toEqual([
      ['tenant-a', 'file-amp', 'user-a'],
      ['tenant-a', 'file-csv', 'user-a'],
    ]);
    // An export artifact was never a document; deleteFile would publish DOCUMENT_DELETED.
    expect(deleteFile).not.toHaveBeenCalled();
    expect((await repository.get(record.exportJobId))?.state).toBe('expired');

    deleteSystemArtifact.mockClear();
    expect(await expireTenantExports(fixture.db as never, 'tenant-a')).toBe(0);
    expect(deleteSystemArtifact).not.toHaveBeenCalled();
  });

  // `expired` is the product's statement that the bytes are gone, and this sweep
  // only ever selects `completed` rows: marking one whose deletion failed would
  // leave a full copy of the book of business in storage with nothing to retry.
  it('keeps a row whose bytes it could not delete, and sweeps it again', async () => {
    const record = await expiredExport();
    deleteSystemArtifact.mockRejectedValueOnce(new Error('storage provider unreachable'));

    expect(await expireTenantExports(fixture.db as never, 'tenant-a')).toBe(0);
    expect((await repository.get(record.exportJobId))?.state).toBe('completed');

    deleteSystemArtifact.mockClear();
    expect(await expireTenantExports(fixture.db as never, 'tenant-a')).toBe(1);
    expect(deleteSystemArtifact.mock.calls.map(call => call[1])).toEqual(['file-amp', 'file-csv']);
    expect((await repository.get(record.exportJobId))?.state).toBe('expired');
  });

  it('leaves an export inside its retention window alone', async () => {
    const record = await repository.create({ requestedBy: 'user-a', formats: ['amp'], includeFiles: true });
    await repository.claim(record.exportJobId, 'runner-1');
    await complete(record.exportJobId); // expires in 2030

    expect(await expireTenantExports(fixture.db as never, 'tenant-a')).toBe(0);
    expect(deleteSystemArtifact).not.toHaveBeenCalled();
    expect((await repository.get(record.exportJobId))?.state).toBe('completed');
  });

  it('treats bytes storage has already lost as deleted', async () => {
    const record = await expiredExport();
    deleteSystemArtifact.mockResolvedValue(false);

    expect(await expireTenantExports(fixture.db as never, 'tenant-a')).toBe(1);
    expect((await repository.get(record.exportJobId))?.state).toBe('expired');
  });

  /**
   * A failed or cancelled export has no `expires_at` to reach: the bytes its
   * dead worker left are partial artifacts nothing can download, so they go on
   * the first sweep instead of staying in storage forever.
   */
  it('sweeps the artifacts a dead worker left on a failed export', async () => {
    const record = await repository.create({ requestedBy: 'user-a', formats: ['amp', 'csv'], includeFiles: true });
    await repository.claim(record.exportJobId, 'runner-1');
    await repository.recordArtifact(record.exportJobId, ARTIFACTS[0]);
    await repository.fail(record.exportJobId, { message: 'worker lost', code: 'RUNNER_LOST' });

    expect(await expireTenantExports(fixture.db as never, 'tenant-a')).toBe(1);
    expect(deleteSystemArtifact.mock.calls).toEqual([['tenant-a', 'file-amp', 'user-a']]);
    const swept = await repository.get(record.exportJobId);
    expect(swept).toMatchObject({ state: 'failed', artifacts: [] });

    deleteSystemArtifact.mockClear();
    expect(await expireTenantExports(fixture.db as never, 'tenant-a')).toBe(0);
    expect(deleteSystemArtifact).not.toHaveBeenCalled();
  });

  it('keeps a failed export’s artifact listed until its bytes are provably gone', async () => {
    const record = await repository.create({ requestedBy: 'user-a', formats: ['csv'], includeFiles: true });
    await repository.claim(record.exportJobId, 'runner-1');
    await repository.recordArtifact(record.exportJobId, ARTIFACTS[1]);
    await repository.markCancelled(record.exportJobId);
    deleteSystemArtifact.mockRejectedValueOnce(new Error('storage provider unreachable'));

    expect(await expireTenantExports(fixture.db as never, 'tenant-a')).toBe(0);
    expect((await repository.get(record.exportJobId))?.artifacts).toEqual([ARTIFACTS[1]]);

    expect(await expireTenantExports(fixture.db as never, 'tenant-a')).toBe(1);
    expect((await repository.get(record.exportJobId))?.artifacts).toEqual([]);
  });

  it('leaves a failed export that stored nothing alone', async () => {
    const record = await repository.create({ requestedBy: 'user-a', formats: ['amp'], includeFiles: true });
    await repository.claim(record.exportJobId, 'runner-1');
    await repository.fail(record.exportJobId, { message: 'connect ETIMEDOUT', code: 'UNKNOWN' });

    expect(await expireTenantExports(fixture.db as never, 'tenant-a')).toBe(0);
    expect(deleteSystemArtifact).not.toHaveBeenCalled();
  });
});

describe('a failure a tenant admin can act on', () => {
  it('redacts legacy unknown diagnostics from repository responses', async () => {
    const record = await repository.create({ requestedBy: 'user-a', formats: ['amp'], includeFiles: true });
    await repository.fail(record.exportJobId, { code: 'UNKNOWN', message: 'postgres://secret@private-host' });
    const result = await repository.get(record.exportJobId);
    expect(result?.error).toMatch(/contact support/i);
    expect(result?.errorValues).toBeNull();
    expect(JSON.stringify(await repository.list())).not.toContain('secret@private-host');
  });

  it('names the artifact, its size and the storage ceiling', () => {
    const failure = tenantExportFailureReason(new TenantExportArtifactTooLargeError('amp', 600_000_000, 524_288_000));
    expect(failure.message).toContain('600000000');
    expect(failure.message).toContain('524288000');
    expect(failure.message).toMatch(/records only/i);
    // And the same failure as a code the screens can state in any language.
    expect(failure).toMatchObject({ code: 'ARTIFACT_TOO_LARGE', values: { kind: 'amp', size: 600_000_000, limit: 524_288_000 } });
  });

  it('carries the limit and the entity of a limit failure', () => {
    const failure = tenantExportFailureReason(new WorkspaceExportLimitError('rowsPerEntity', 'tickets', 500_000));
    expect(failure).toMatchObject({ code: 'LIMIT', values: { limit: 'rowsPerEntity', value: 500_000, entity: 'tickets' } });
  });

  it('stores a code and its values on the row, and clears them on a later attempt', async () => {
    const record = await repository.create({ requestedBy: 'user-a', formats: ['amp'], includeFiles: true });
    await repository.claim(record.exportJobId, 'runner-1');
    await repository.fail(record.exportJobId, {
      message: 'This export stopped reporting progress for more than 20 minutes and was marked failed. Run it again.',
      code: 'NO_PROGRESS',
      values: { minutes: 20 },
    });

    const failed = await repository.get(record.exportJobId);
    expect(failed).toMatchObject({ state: 'failed', errorCode: 'NO_PROGRESS', errorValues: { minutes: 20 } });
    expect(failed?.error).toContain('20 minutes');

    const next = await repository.create({ requestedBy: 'user-a', formats: ['amp'], includeFiles: true });
    await repository.claim(next.exportJobId, 'runner-2');
    expect(await repository.get(next.exportJobId)).toMatchObject({ error: null, errorCode: null, errorValues: null });
  });

  it('stores only a safe fallback for unrecognised failures', () => {
    const failure = tenantExportFailureReason(new Error('connect ETIMEDOUT postgres://secret@private-host'));
    expect(failure.code).toBe('UNKNOWN');
    expect(failure.message).toMatch(/contact support/i);
    expect(JSON.stringify(failure)).not.toMatch(/ETIMEDOUT|secret|private-host/);
    expect(tenantExportFailureReason(new Error('  ')).message).toMatch(/contact support/i);
  });
});

describe('one export at a time, and only this tenant’s', () => {
  // The partial unique index is the slot: two Start requests cannot both insert.
  it('refuses a second queued export and frees the slot once one ends', async () => {
    const first = await repository.create({ requestedBy: 'user-a', formats: ['amp'], includeFiles: true });
    await expect(repository.create({ requestedBy: 'user-b', formats: ['csv'], includeFiles: true })).rejects.toThrow(
      TenantExportSlotTakenError
    );

    await repository.claim(first.exportJobId, 'runner-1');
    await complete(first.exportJobId);
    const second = await repository.create({ requestedBy: 'user-b', formats: ['csv'], includeFiles: true });
    expect(second.exportJobId).not.toBe(first.exportJobId);
  });

  it('never reads or ends another tenant’s export', async () => {
    const mine = await repository.create({ requestedBy: 'user-a', formats: ['amp'], includeFiles: true });
    const other = new TenantExportJobRepository(fixture.db as never, 'tenant-b');

    expect(await other.get(mine.exportJobId)).toBeNull();
    expect(await other.list()).toEqual([]);
    expect(await other.claim(mine.exportJobId, 'runner-x')).toBeNull();
    await other.fail(mine.exportJobId, { message: 'not yours', code: 'UNKNOWN' });
    expect(await other.requestCancel(mine.exportJobId)).toBe(false);

    expect((await repository.get(mine.exportJobId))?.state).toBe('queued');
  });
});

describe('recovery of an export whose worker died', () => {
  const running = async () => {
    const record = await repository.create({ requestedBy: 'user-a', formats: ['amp'], includeFiles: true });
    await repository.claim(record.exportJobId, 'runner-1');
    return record;
  };

  it('leaves a live export alone', async () => {
    const record = await running();
    await reconcileTenantExportRunnerFailure(fixture.db as never, 'tenant-a', record.exportJobId);
    expect((await repository.get(record.exportJobId))?.state).toBe('running');
  });

  it('fails an export that stopped reporting progress, with a code to translate', async () => {
    const record = await running();
    age(record.exportJobId);
    await reconcileTenantExportRunnerFailure(fixture.db as never, 'tenant-a', record.exportJobId);

    const failed = await repository.get(record.exportJobId);
    expect(failed).toMatchObject({ state: 'failed', errorCode: 'NO_PROGRESS', errorValues: { minutes: TENANT_EXPORT_STALE_MINUTES } });
  });

  it('fails an export whose runner row reports a failure', async () => {
    const record = await running();
    fixture.sqlite.prepare('INSERT INTO jobs (tenant, job_id, status) VALUES (?, ?, ?)').run('tenant-a', 'runner-1', 'failed');
    await reconcileTenantExportRunnerFailure(fixture.db as never, 'tenant-a', record.exportJobId);

    expect(await repository.get(record.exportJobId)).toMatchObject({ state: 'failed', errorCode: 'RUNNER_LOST' });
  });
});
