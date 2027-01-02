import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Knex } from 'knex';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { AMP_LIMITS, type AmpTable } from '@alga-psa/migration-spec';
import { AmpSqliteReader, validateAmpPackage } from '@alga-psa/migration-sdk';
import { LocalStorageProvider } from '@alga-psa/storage/providers/LocalStorageProvider';
import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { createTenant, createUser } from '../../../test-utils/testDataFactory';

/** The export job against a real database, store and sealing thread: what an attempt leaves behind, and what it carries. */

let db: Knex;
let tenant: string;
let userId: string;
let directory: string;
let storage: LocalStorageProvider;
const upload = vi.hoisted(() => ({ before: undefined as undefined | (() => void | Promise<void>), after: undefined as undefined | (() => void | Promise<void>) }));

vi.mock('@alga-psa/db', async original => ({
  ...await original<typeof import('@alga-psa/db')>(),
  getConnection: async () => db,
  createTenantKnex: async () => ({ knex: db, tenant }),
}));
vi.mock('@alga-psa/storage/StorageProviderFactory', async original => ({
  ...await original<typeof import('@alga-psa/storage/StorageProviderFactory')>(),
  StorageProviderFactory: { createProvider: async () => storage },
}));

import {
  TenantExportInterruptedError,
  WorkspaceExportCancelledError,
  handleTenantExportJob,
} from '@alga-psa/jobs/handlers/tenantExportHandler';
import { TenantExportJobRepository } from '@alga-psa/jobs/lib/migrations/tenantExportJob';
import type { TenantExportFormat } from '@alga-psa/jobs/lib/migrations/types';

const insert = (table: string, row: Record<string, unknown>) => db(table).insert({ tenant, ...row });
const repository = () => new TenantExportJobRepository(db, tenant);
const storedArtifacts = (exportJobId: string) => db('external_files').where({ tenant, is_deleted: false })
  .whereRaw("metadata ->> 'export_job_id' = ?", [exportJobId]);

async function start(formats: TenantExportFormat[] = ['amp']) {
  const record = await repository().create({ requestedBy: userId, formats, includeFiles: false });
  const runner = randomUUID();
  const job = { id: runner, data: { tenantId: tenant, userId, exportJobId: record.exportJobId } } as never;
  return { exportJobId: record.exportJobId, runner, run: (host = {}) => handleTenantExportJob(job, host) };
}

async function readPackage(exportJobId: string): Promise<AmpSqliteReader> {
  const record = (await repository().get(exportJobId))!;
  const file = await db('external_files').where({ tenant, file_id: record.artifacts.find(item => item.kind === 'amp')!.fileId }).first();
  const path = join(directory, `${randomUUID()}.amp`);
  await writeFile(path, await storage.download(file.storage_path));
  expect(validateAmpPackage(path)).toMatchObject({ valid: true });
  return new AmpSqliteReader(path);
}

const ids = { client: randomUUID(), board: randomUUID(), status: randomUUID(), ticket: randomUUID(), thread: randomUUID(), comment: randomUUID() };
const longComment = `${'A log line the customer pasted.\n'.repeat(3400)}THE LAST LINE`;

beforeAll(async () => {
  db = await createTestDbConnection();
  directory = await mkdtemp(join(tmpdir(), 'tenant-export-job-'));
  storage = new LocalStorageProvider({ type: 'local', basePath: join(directory, 'storage'), maxFileSize: 500_000_000, allowedMimeTypes: ['*/*'], retentionDays: 7 });
  const store = storage.upload.bind(storage);
  storage.upload = async (...args: Parameters<typeof store>) => {
    await upload.before?.();
    const result = await store(...args);
    await upload.after?.();
    return result;
  };
  tenant = await createTenant(db, 'Export job');
  userId = await createUser(db, tenant, { username: 'export-owner' });
  await insert('clients', { client_id: ids.client, client_name: 'Customer' });
  await insert('boards', { board_id: ids.board, board_name: 'Service Desk' });
  await insert('statuses', { status_id: ids.status, name: 'Open', status_type: 'ticket', item_type: 'ticket', order_number: 0, board_id: ids.board });
  await insert('tickets', { ticket_id: ids.ticket, ticket_number: 'T-1', title: 'x'.repeat(AMP_LIMITS.textBytes + 10), client_id: ids.client,
    board_id: ids.board, status_id: ids.status, entered_by: userId, entered_at: '2026-01-05T10:00:00Z' });
  await insert('comment_threads', { thread_id: ids.thread, root_comment_id: ids.comment, ticket_id: ids.ticket, is_internal: false, collaboration_audience: 'requester', created_by: userId });
  await insert('comments', { comment_id: ids.comment, ticket_id: ids.ticket, thread_id: ids.thread, user_id: userId, note: longComment, is_internal: false, is_resolution: false });
}, 600_000);

afterEach(() => {
  upload.before = undefined;
  upload.after = undefined;
  vi.unstubAllEnvs();
});
afterAll(async () => {
  if (directory) await rm(directory, { recursive: true, force: true });
  await db?.destroy();
});

describe('an export attempt that does not finish', () => {
  it.each(['before', 'after'] as const)('starts over when its worker stops %s storing an artifact, leaving one artifact and nothing of the first attempt', async moment => {
    const job = await start();
    const shutdown = new AbortController();
    upload[moment] = async () => {
      shutdown.abort(new TenantExportInterruptedError());
      // Let the aborted stream report its error while nothing reads it yet.
      await new Promise(resolve => setTimeout(resolve, 20));
    };
    await expect(job.run({ signal: shutdown.signal })).rejects.toBeInstanceOf(TenantExportInterruptedError);
    expect(await repository().get(job.exportJobId)).toMatchObject({ state: 'running', attempt: 1, artifacts: [] });

    upload[moment] = undefined;
    await job.run({ signal: new AbortController().signal, restart: true });
    const record = (await repository().get(job.exportJobId))!;
    expect(record).toMatchObject({ state: 'completed', attempt: 2 });
    expect(record.artifacts).toHaveLength(1);
    expect(await storedArtifacts(job.exportJobId)).toHaveLength(1);
  }, 120_000);

  it('removes the artifact of an attempt that died without cleaning up, and locks that attempt out', async () => {
    const job = await start(['amp', 'csv']);
    const lost = (await repository().claim(job.exportJobId, job.runner))!;
    const orphan = randomUUID();
    await insert('external_files', { file_id: orphan, file_name: orphan, original_name: 'orphan.amp', mime_type: 'application/zip', file_size: 1,
      storage_path: `${tenant}/${orphan}`, uploaded_by_id: userId,
      metadata: JSON.stringify({ alga_artifact: 'tenant-export', export_job_id: job.exportJobId, artifact_kind: 'amp' }) });
    const fenced = new TenantExportJobRepository(db, tenant, lost.attempt);
    await fenced.recordArtifact(job.exportJobId, { kind: 'amp', fileId: orphan, fileName: 'orphan.amp', size: 1, sha256: '0'.repeat(64) });

    // The lost worker is still running and reports in the middle of its successor.
    upload.after = async () => {
      expect(await fenced.heartbeat(job.exportJobId)).toBe('lost');
      await expect(fenced.recordArtifact(job.exportJobId, { kind: 'amp', fileId: randomUUID(), fileName: 'late.amp', size: 1, sha256: '0'.repeat(64) })).rejects.toThrow();
      await fenced.fail(job.exportJobId, { code: 'UNKNOWN', message: 'late' });
    };
    await job.run({ signal: new AbortController().signal, restart: true });
    const record = (await repository().get(job.exportJobId))!;
    expect(record.state).toBe('completed');
    expect(record.artifacts.map(artifact => artifact.kind).sort()).toEqual(['amp', 'csv']);
    const stored = (await storedArtifacts(job.exportJobId)).map(file => file.file_id).sort();
    expect(stored).toEqual(record.artifacts.map(artifact => artifact.fileId).sort());
    expect(stored).not.toContain(orphan);
  }, 120_000);

  it('does not run a second time for a duplicate delivery that is not a restart', async () => {
    const job = await start();
    await repository().claim(job.exportJobId, job.runner);
    await job.run({ signal: new AbortController().signal });
    expect(await repository().get(job.exportJobId)).toMatchObject({ state: 'running', attempt: 1 });
    await repository().markCancelled(job.exportJobId);
  });

  it.each(['the administrator', 'Temporal'])('ends as cancelled and keeps nothing when %s cancels it', async who => {
    const job = await start(['amp', 'csv']);
    const host = new AbortController();
    upload.after = async () => {
      if (who === 'Temporal') host.abort(new WorkspaceExportCancelledError());
      else await repository().requestCancel(job.exportJobId);
    };
    await job.run({ signal: host.signal });
    expect(await repository().get(job.exportJobId)).toMatchObject({ state: 'cancelled', artifacts: [] });
    expect(await storedArtifacts(job.exportJobId)).toEqual([]);
  }, 120_000);

  it('refuses an export its process has no memory for, says why, and frees the slot', async () => {
    const before = (await readdir(tmpdir())).filter(name => name.startsWith('amp-package-')).length;
    await insert('document_block_content', { content_id: randomUUID(), document_id: await document(), block_data: JSON.stringify([{ text: 'y'.repeat(2_000_000) }]) });
    vi.stubEnv('TENANT_EXPORT_MEMORY_MB', '1');
    const job = await start();
    await expect(job.run({ signal: new AbortController().signal })).rejects.toThrow('of memory');
    const record = (await repository().get(job.exportJobId))!;
    expect(record).toMatchObject({ state: 'failed', errorCode: 'TOO_LARGE', errorValues: { available: 1 } });
    expect(Number(record.errorValues!.required)).toBeGreaterThan(1);
    expect(await repository().active()).toBeNull();
    expect((await readdir(tmpdir())).filter(name => name.startsWith('amp-package-')).length).toBeLessThanOrEqual(before);
    await db('document_block_content').where({ tenant }).delete();
  });
});

async function document(): Promise<string> {
  const id = randomUUID();
  await insert('documents', { document_id: id, document_name: 'Page', user_id: userId, created_by: userId });
  return id;
}

describe('what the package carries', () => {
  it('keeps a 100 KB comment whole, and declares a title it had to shorten', async () => {
    const job = await start();
    await job.run();
    const reader = await readPackage(job.exportJobId);
    const [comment] = reader.allRows('ticket_comments') as Array<{ body: string }>;
    expect(Buffer.byteLength(longComment)).toBeGreaterThan(100_000);
    expect(comment.body).toBe(longComment);
    const [ticket] = reader.allRows('tickets') as Array<{ title: string }>;
    expect(ticket.title).toHaveLength(AMP_LIMITS.textBytes);
    reader.close();
    expect((await repository().get(job.exportJobId))!.exclusions)
      .toContainEqual(expect.objectContaining({ code: 'TEXT_SHORTENED', entity: 'tickets', count: 1, fields: 'title' }));
  }, 120_000);

  // The driver reads a SQL DATE at local midnight, so the process time zone decides whether the day survives.
  it.each(['Pacific/Auckland', 'America/Los_Angeles', 'UTC'])('keeps calendar days when the process runs on %s', async zone => {
    const asset = randomUUID(), software = randomUUID(), project = randomUUID(), status = randomUUID(), rate = randomUUID();
    const previous = process.env.TZ;
    process.env.TZ = zone;
    try {
      expect(Intl.DateTimeFormat().resolvedOptions().timeZone).toBe(zone);
      await insert('asset_type_registry', { type_id: randomUUID(), slug: `kind-${asset}`, name: 'Kind', fields_schema: '[]', is_builtin: true });
      await insert('assets', { asset_id: asset, asset_tag: asset, name: 'Laptop', status: 'active', client_id: ids.client, asset_type: `kind-${asset}` });
      await insert('software_catalog', { software_id: software, name: `App ${software}`, normalized_name: `app ${software}` });
      const firstInstall = randomUUID(), secondInstall = randomUUID();
      await insert('asset_software', { asset_id: asset, software_id: software, install_id: firstInstall, install_key: 'fixture-1', install_date: '2026-03-01', version: '1.0' });
      await insert('asset_software', { asset_id: asset, software_id: software, install_id: secondInstall, install_key: 'fixture-2', install_date: '2026-03-02', version: '2.0' });
      await insert('statuses', { status_id: status, name: `Active ${status}`, status_type: 'project', item_type: 'project', order_number: zone.length });
      await insert('projects', { project_id: project, project_name: 'Dated', client_id: ids.client, status, project_number: project, wbs_code: String(zone.length),
        start_date: '2026-03-01T00:00:00Z', end_date: '2026-03-31T00:00:00Z' });
      await insert('tax_regions', { region_code: zone, region_name: zone });
      await insert('tax_rates', { tax_rate_id: rate, region_code: zone, tax_percentage: 5, start_date: '2026-03-01', currency_code: 'USD' });
      await insert('invoices', { invoice_id: rate, client_id: ids.client, invoice_number: rate, invoice_date: '2026-03-01T00:00:00Z',
        due_date: '2026-03-31T00:00:00Z', total_amount: 0, status: 'draft', currency_code: 'USD', billing_period_start: '2026-03-01', billing_period_end: '2026-04-01' });
      const job = await start();
      await job.run();
      const reader = await readPackage(job.exportJobId);
      const row = (table: string, id: string) =>
        reader.allRows(table as AmpTable).find(item => String(item.source_record_id).includes(id))!;
      expect(row('software_installations', firstInstall)).toMatchObject({ installed_at: '2026-03-01T00:00:00.000Z', version: '1.0' });
      expect(row('software_installations', secondInstall)).toMatchObject({ installed_at: '2026-03-02T00:00:00.000Z', version: '2.0' });
      expect(row('projects', project)).toMatchObject({ starts_on: '2026-03-01', ends_on: '2026-03-31' });
      expect(row('tax_rates', rate).starts_on).toBe('2026-03-01');
      expect(row('invoices', rate)).toMatchObject({ invoice_date: '2026-03-01T00:00:00.000Z', due_date: '2026-03-31T00:00:00.000Z',
        billing_period_start: '2026-03-01', billing_period_end: '2026-04-01' });
      reader.close();
    } finally {
      process.env.TZ = previous;
      if (previous === undefined) delete process.env.TZ;
    }
  }, 120_000);
});
