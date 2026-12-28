import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { itilSqliteKnex } from '../../../../../shared/test-utils/itilSqliteKnex';

const mocks = vi.hoisted(() => ({ connection: vi.fn(), upload: vi.fn(), remove: vi.fn() }));
vi.mock('@alga-psa/db', async importOriginal => ({
  ...await importOriginal<typeof import('@alga-psa/db')>(),
  createTenantKnex: mocks.connection,
  requireTenantId: async () => 'tenant-a',
}));
vi.mock('@alga-psa/storage/StorageProviderFactory', () => ({
  StorageProviderFactory: { createProvider: async () => ({ upload: mocks.upload, delete: mocks.remove }) },
  generateStoragePath: () => 'tenant-a/export.amp',
}));
vi.mock('@alga-psa/storage/config/storage', () => ({
  getUploadPolicy: async () => ({ maxFileSize: 1024 }),
  validateSystemArtifact: async () => undefined,
}));

import { recoverFileUploads } from '@alga-psa/storage/fileUploadTransaction';
import { storeTenantExportArtifact } from '@alga-psa/jobs/handlers/tenantExportHandler';
import { TenantExportJobRepository } from '@alga-psa/jobs/lib/migrations/tenantExportJob';

let fixture: ReturnType<typeof itilSqliteKnex>;
let directory: string;
let repository: TenantExportJobRepository;

beforeEach(async () => {
  fixture = itilSqliteKnex();
  fixture.sqlite.exec(`
    CREATE TABLE tenant_export_jobs (
      tenant text, export_job_id text DEFAULT (lower(hex(randomblob(16)))), requested_by text, state text,
      formats text, include_files integer, profile text, job_id text, attempt integer DEFAULT 0, package_id text, progress text,
      row_counts text, exclusions text, artifacts text, error text, error_code text, error_values text,
      queued_at text, started_at text, cancel_requested_at text, completed_at text, expires_at text,
      created_at text DEFAULT CURRENT_TIMESTAMP, updated_at text DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (tenant, export_job_id));
    CREATE TABLE file_upload_sessions (
      tenant text, session_id text, expires_at text, last_error text, attempts integer DEFAULT 0,
      PRIMARY KEY (tenant, session_id));
    CREATE TABLE file_upload_session_files (
      tenant text, session_id text, file_id text, storage_path text, PRIMARY KEY (tenant, file_id));
    CREATE TABLE external_files (
      tenant text, file_id text, file_name text, original_name text, mime_type text,
      file_size integer, content_sha256 text, storage_path text, uploaded_by_id text, metadata text);
  `);
  mocks.connection.mockResolvedValue({ knex: fixture.db, tenant: 'tenant-a' });
  mocks.remove.mockReset().mockResolvedValue(undefined);
  mocks.upload.mockReset();
  directory = await mkdtemp(join(tmpdir(), 'tenant-export-mc4-'));
  repository = new TenantExportJobRepository(fixture.db, 'tenant-a');
});
afterEach(async () => {
  await fixture.close();
  await rm(directory, { recursive: true, force: true });
});

// This portable SQL fixture verifies ordering and restart recovery, not separate
// PostgreSQL connections, row-lock contention or actual provider crash durability.
describe('export upload ownership', () => {
  it('registers the path before provider bytes, then claims it in the job inventory', async () => {
    const job = await repository.create({ requestedBy: 'user-a', formats: ['amp'], includeFiles: false });
    await repository.claim(job.exportJobId, 'runner-1');
    const path = join(directory, 'export.amp');
    await writeFile(path, 'abc');
    mocks.upload.mockImplementation(async (stream: Readable, storagePath: string, options: { mime_type: string; size: number }) => {
      const ownership = await fixture.db('file_upload_session_files').where({ tenant: 'tenant-a', storage_path: storagePath }).first();
      expect(ownership).toBeTruthy();
      expect(await fixture.db('file_upload_sessions').where({ session_id: ownership.session_id }).first()).toBeTruthy();
      expect((await repository.get(job.exportJobId))?.artifacts).toEqual([]);
      for await (const _chunk of stream) { /* consume as the real provider does */ }
      return { path: storagePath, size: options.size, mime_type: options.mime_type };
    });
    const artifact = await storeTenantExportArtifact({
      knex: fixture.db, tenant: 'tenant-a', userId: 'user-a', record: { exportJobId: job.exportJobId, attempt: 1 },
      kind: 'amp', path, fileName: 'export.amp',
    });
    expect(mocks.upload).toHaveBeenCalledOnce();
    expect(artifact.sha256).toBe(createHash('sha256').update('abc').digest('hex'));
    expect((await repository.get(job.exportJobId))?.artifacts).toEqual([artifact]);
    expect(await fixture.db('file_upload_sessions')).toEqual([]);
    expect(await fixture.db('file_upload_session_files')).toEqual([]);
    expect(await fixture.db('external_files')).toHaveLength(1);
    expect(mocks.remove).not.toHaveBeenCalled();
  });

  const abandoned = async (fileId: string, tenant = 'tenant-a', withMetadata = false) => {
    await fixture.db('file_upload_sessions').insert({ tenant, session_id: fileId, expires_at: '2020-01-01' });
    await fixture.db('file_upload_session_files').insert({ tenant, session_id: fileId, file_id: fileId, storage_path: `${tenant}/${fileId}.amp` });
    if (withMetadata) await fixture.db('external_files').insert({ tenant, file_id: fileId });
  };

  it.each([false, true])('recovers a killed upload independently of file metadata (%s) and job inventory', async withMetadata => {
    await abandoned('interrupted', 'tenant-a', withMetadata);
    await abandoned('foreign', 'tenant-b', true);
    await recoverFileUploads(fixture.db, 'tenant-a');
    expect(mocks.remove.mock.calls).toEqual([['tenant-a/interrupted.amp']]);
    expect(await fixture.db('file_upload_session_files').where({ tenant: 'tenant-a' })).toEqual([]);
    expect(await fixture.db('external_files').where({ tenant: 'tenant-a' })).toEqual([]);
    expect(await fixture.db('file_upload_session_files').where({ tenant: 'tenant-b' })).toHaveLength(1);
    await recoverFileUploads(fixture.db, 'tenant-a');
    expect(mocks.remove).toHaveBeenCalledOnce();
  });

  it('retains recovery ownership after provider deletion fails, then retries', async () => {
    await abandoned('interrupted');
    mocks.remove.mockRejectedValueOnce(new Error('provider unavailable'));
    await recoverFileUploads(fixture.db, 'tenant-a');
    expect(await fixture.db('file_upload_session_files')).toHaveLength(1);
    expect(await fixture.db('file_upload_sessions').first()).toMatchObject({ attempts: 1 });
    await fixture.db('file_upload_sessions').update({ expires_at: '2020-01-01' });
    await recoverFileUploads(fixture.db, 'tenant-a');
    expect(mocks.remove).toHaveBeenCalledTimes(2);
    expect(await fixture.db('file_upload_sessions')).toEqual([]);
  });

  it('does not recover an upload whose lease has not expired', async () => {
    await abandoned('live');
    await fixture.db('file_upload_sessions').update({ expires_at: '2099-01-01' });
    await recoverFileUploads(fixture.db, 'tenant-a');
    expect(mocks.remove).not.toHaveBeenCalled();
    expect(await fixture.db('file_upload_session_files')).toHaveLength(1);
  });

  it('refuses to claim an artifact for a missing, foreign or ended export', async () => {
    const job = await repository.create({ requestedBy: 'user-a', formats: ['amp'], includeFiles: false });
    await repository.claim(job.exportJobId, 'runner-1');
    const artifact = { kind: 'amp' as const, fileId: 'file', fileName: 'export.amp', size: 3, sha256: 'a'.repeat(64) };
    const foreign = new TenantExportJobRepository(fixture.db, 'tenant-b');
    await expect(foreign.recordArtifact(job.exportJobId, artifact)).rejects.toThrow('Export ended');
    await expect(repository.recordArtifact('missing', artifact)).rejects.toThrow('Export ended');
    await repository.fail(job.exportJobId, { code: 'RUNNER_LOST', message: 'worker lost' });
    await expect(repository.recordArtifact(job.exportJobId, artifact)).rejects.toThrow('Export ended');
    expect((await repository.get(job.exportJobId))?.artifacts).toEqual([]);
  });
});
