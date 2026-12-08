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

const { WorkspaceExportLimitError } = await import('@/lib/migrations/workspaceExport');
const {
  TENANT_EXPORT_HEARTBEAT_MS,
  TENANT_EXPORT_STALE_MINUTES,
  TenantExportArtifactTooLargeError,
  TenantExportJobRepository,
  expireTenantExports,
  tenantExportFailureReason,
} = await import('@/lib/migrations/tenantExportJob');

const SCHEMA = `CREATE TABLE tenant_export_jobs (
  tenant text, export_job_id text DEFAULT (lower(hex(randomblob(16)))), requested_by text, state text,
  formats text, include_files integer, profile text, job_id text, package_id text, progress text,
  row_counts text, exclusions text, artifacts text, error text, error_code text, error_values text,
  queued_at text, started_at text,
  cancel_requested_at text, completed_at text, expires_at text,
  created_at text DEFAULT CURRENT_TIMESTAMP, updated_at text DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (tenant, export_job_id));
CREATE UNIQUE INDEX tenant_export_jobs_active_uk ON tenant_export_jobs (tenant)
  WHERE state IN ('queued', 'running');`;

const ARTIFACTS = [
  { kind: 'amp' as const, fileId: 'file-amp', fileName: 'export.amp', size: 2048, sha256: 'a'.repeat(64) },
  { kind: 'csv' as const, fileId: 'file-csv', fileName: 'export-csv.zip', size: 1024, sha256: 'b'.repeat(64) },
];

let fixture: ReturnType<typeof itilSqliteKnex>;
let repository: InstanceType<typeof TenantExportJobRepository>;

beforeEach(() => {
  deleteSystemArtifact.mockReset();
  deleteSystemArtifact.mockResolvedValue(true);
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
  it('lets exactly one attempt finish the row', async () => {
    const record = await repository.create({ requestedBy: 'user-a', formats: ['amp', 'csv'], includeFiles: true });
    expect(await repository.claim(record.exportJobId, 'runner-1')).toBe(true);
    expect(await complete(record.exportJobId)).toBe(true);
    // A worker whose row was ended elsewhere (a cancel, or recovery calling it
    // lost) learns so here, and deletes its own artifacts instead of leaving
    // them in tenant storage that retention will never sweep.
    expect(await complete(record.exportJobId)).toBe(false);
  });

  it('refuses a second attempt on a row another runner owns', async () => {
    const record = await repository.create({ requestedBy: 'user-a', formats: ['amp'], includeFiles: false });
    expect(await repository.claim(record.exportJobId, 'runner-1')).toBe(true);
    expect(await repository.claim(record.exportJobId, 'runner-2')).toBe(false);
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

  it('keeps no artifact on a cancelled export', async () => {
    const record = await repository.create({ requestedBy: 'user-a', formats: ['amp'], includeFiles: true });
    await repository.claim(record.exportJobId, 'runner-1');
    expect(await repository.requestCancel(record.exportJobId)).toBe(true);
    await repository.markCancelled(record.exportJobId);

    const cancelled = await repository.get(record.exportJobId);
    expect(cancelled?.state).toBe('cancelled');
    expect(cancelled?.artifacts).toEqual([]);
  });
});

describe('retention', () => {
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

  it('treats bytes storage has already lost as deleted', async () => {
    const record = await expiredExport();
    deleteSystemArtifact.mockResolvedValue(false);

    expect(await expireTenantExports(fixture.db as never, 'tenant-a')).toBe(1);
    expect((await repository.get(record.exportJobId))?.state).toBe('expired');
  });
});

describe('a failure a tenant admin can act on', () => {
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

  it('keeps an unrecognised failure readable without a code to translate', () => {
    expect(tenantExportFailureReason(new Error('connect ETIMEDOUT'))).toEqual({
      message: 'connect ETIMEDOUT',
      code: 'UNKNOWN',
    });
    expect(tenantExportFailureReason(new Error('  ')).message).toMatch(/contact support/i);
  });
});
