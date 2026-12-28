import { mkdtemp, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { NextRequest } from 'next/server';
import type { Knex } from 'knex';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { tenantDb } from '@alga-psa/db';
import { LocalStorageProvider } from '@alga-psa/storage/providers/LocalStorageProvider';
import { tenantExportArtifactMetadata } from '@alga-psa/storage/productArtifacts';
import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { createTenant, createUser } from '../../../test-utils/testDataFactory';
import { createMockUser, setMockUser, setupCommonMocks } from '../../../test-utils/testMocks';

/**
 * A stored export is a full copy of the tenant in the same file store documents
 * use. Anyone who could create a document could once point it at the export's
 * file id, share that document, and download the tenant: no import_export
 * permission, no expiry, no audit row.
 */

let db: Knex;
let tenantId: string;
let userId: string;
let directory: string;
let provider: LocalStorageProvider;

vi.mock('@alga-psa/db', async original => ({
  ...await original<typeof import('@alga-psa/db')>(),
  getConnection: async () => db,
  createTenantKnex: async () => ({ knex: db, tenant: tenantId }),
}));
vi.mock('@/lib/db/db', () => ({ getConnection: async () => db }));
vi.mock('@alga-psa/storage/StorageProviderFactory', async original => ({
  ...await original<typeof import('@alga-psa/storage/StorageProviderFactory')>(),
  StorageProviderFactory: { createProvider: async () => provider },
}));
vi.mock('@alga-psa/storage', async original => ({
  ...await original<typeof import('@alga-psa/storage')>(),
  StorageProviderFactory: { createProvider: async () => provider },
}));

const ARTIFACT_BYTES = 'every record of this tenant';
const scoped = (table: string) => tenantDb(db, tenantId).table(table);

async function storeFile(bytes: string, metadata: Record<string, unknown> | null): Promise<string> {
  const fileId = randomUUID();
  const content = Buffer.from(bytes);
  const storagePath = `${tenantId}/${fileId}`;
  await provider.upload(Readable.from([content]), storagePath, { size: content.length, mime_type: 'application/zip' });
  await scoped('external_files').insert({
    tenant: tenantId, file_id: fileId, file_name: fileId, original_name: 'file.zip', mime_type: 'application/zip',
    file_size: content.length, storage_path: storagePath, uploaded_by_id: userId,
    metadata: metadata ? JSON.stringify(metadata) : null,
  });
  return fileId;
}

/** A document row written without the action, as one made before the check existed would be. */
async function insertDocument(fileId: string): Promise<string> {
  const documentId = randomUUID();
  await scoped('documents').insert({
    tenant: tenantId, document_id: documentId, document_name: 'Shared file', user_id: userId, created_by: userId,
    file_id: fileId, mime_type: 'application/zip',
  });
  return documentId;
}

async function downloadThroughShare(documentId: string): Promise<{ status: number; body: string }> {
  const { createShareLink } = await import('@alga-psa/documents/actions/shareLinkActions');
  const share = await createShareLink({ documentId, shareType: 'public' }) as { token: string };
  const { GET } = await import('@/app/api/share/[token]/route');
  const response = await GET(new NextRequest(`http://localhost/api/share/${share.token}`), { params: Promise.resolve({ token: share.token }) });
  return { status: response.status, body: await response.text() };
}

beforeAll(async () => {
  db = await createTestDbConnection();
  directory = await mkdtemp(join(tmpdir(), 'export-exposure-'));
  provider = new LocalStorageProvider({ type: 'local', basePath: directory, maxFileSize: 1_000_000, allowedMimeTypes: ['*/*'], retentionDays: 7 });
  tenantId = await createTenant(db, 'Export exposure');
  userId = await createUser(db, tenantId, { username: 'document-user' });
  const user = createMockUser('internal', { user_id: userId, tenant: tenantId });
  setMockUser(user, ['document:create', 'document:read', 'document:update']);
  setupCommonMocks({ tenantId, userId, user, permissionCheck: () => true });
}, 600_000);

afterAll(async () => {
  if (directory) await rm(directory, { recursive: true, force: true });
  await db?.destroy();
});

describe('a stored export cannot be reached as a document', () => {
  const artifact = () => storeFile(ARTIFACT_BYTES, tenantExportArtifactMetadata({ exportJobId: randomUUID(), kind: 'amp' }));

  it.each(['file_id', 'thumbnail_file_id', 'preview_file_id'])('refuses a new document whose %s is an export', async column => {
    const { addDocument } = await import('@alga-psa/documents/actions/documentActions');
    const fileId = await artifact();
    const result = await addDocument({ document_name: 'Mine now', user_id: userId, created_by: userId, order_number: 0, [column]: fileId } as never);
    expect(result).not.toHaveProperty('_id');
    expect(await scoped('documents').where({ [column]: fileId })).toEqual([]);
  });

  it('refuses a migration source by its marker and, for older uploads, by the upload session that stored it', async () => {
    const { addDocument } = await import('@alga-psa/documents/actions/documentActions');
    const marked = await storeFile('source rows', { alga_artifact: 'migration-source' });
    const legacy = await storeFile('older source rows', null);
    await scoped('document_upload_sessions').insert({
      tenant: tenantId, session_id: randomUUID(), uploaded_by: userId, file_id: legacy, purpose: 'migration-source',
      file_name: 'rows.csv', mime_type: 'text/csv', declared_size: 16, write_handle: '{}', storage_path: `${tenantId}/${legacy}`,
      chunk_size: 16, status: 'completed', expires_at: new Date(),
    });
    for (const fileId of [marked, legacy]) {
      expect(await addDocument({ document_name: 'Source', user_id: userId, created_by: userId, order_number: 0, file_id: fileId } as never))
        .not.toHaveProperty('_id');
    }
  });

  it('refuses to copy an export into an existing document', async () => {
    const { replaceDocumentFile } = await import('@alga-psa/documents/actions/documentActions');
    const fileId = await artifact();
    await insertDocument(fileId);
    const ordinary = await storeFile('ordinary bytes', null);
    const target = await insertDocument(ordinary);
    expect(await replaceDocumentFile(target, fileId)).toBeTruthy();
    expect((await scoped('documents').where({ document_id: target }).first()).file_id).toBe(ordinary);
  });

  it('does not stream an export through the share link of a document that already names it', async () => {
    const result = await downloadThroughShare(await insertDocument(await artifact()));
    expect(result.body).not.toContain(ARTIFACT_BYTES);
    expect(result.status).toBe(404);
  });

  it('still creates and shares an ordinary document', async () => {
    const { addDocument } = await import('@alga-psa/documents/actions/documentActions');
    const fileId = await storeFile('ordinary bytes', { uploadedFrom: 'documents' });
    const created = await addDocument({ document_name: 'Runbook', user_id: userId, created_by: userId, order_number: 0, file_id: fileId } as never) as { _id: string };
    expect(created._id).toBeTruthy();
    expect(await downloadThroughShare(created._id)).toEqual({ status: 200, body: 'ordinary bytes' });
  });
  it('reserves provenance fields for generated filing across ordinary document actions', async () => {
    const { addDocument, updateDocument, createDocumentAssociations } = await import('@alga-psa/documents/actions/documentActions');
    const provenance = { generation_key: 'reserved-test-key', generation_sha256: 'a'.repeat(64) };
    const created = await addDocument({
      document_name: 'Original name',
      user_id: userId,
      created_by: userId,
      order_number: 0,
      ...provenance,
    } as never) as { _id: string };
    expect(created._id).toBeTruthy();
    expect(await scoped('documents').where({ document_id: created._id }).first()).toMatchObject({
      generation_key: null,
      generation_sha256: null,
    });
    await updateDocument(created._id, { document_name: 'Edited name', ...provenance } as never);
    expect(await createDocumentAssociations(tenantId, 'tenant', [{ document_id: created._id, ...provenance }] as never))
      .toHaveProperty('permissionError');
    expect(await scoped('documents').where({ document_id: created._id }).first()).toMatchObject({
      document_name: 'Edited name',
      generation_key: null,
      generation_sha256: null,
    });
  });

});
