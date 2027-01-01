import { describe, expect, it, vi, beforeEach } from 'vitest';

const lockedRow = vi.hoisted(() => ({ current: { metadata: null } as { metadata: Record<string, unknown> | null } | undefined }));

// A real AsyncLocalStorage, so a model call can be asked which tenant it ran in.
vi.mock('@alga-psa/db', async () => {
  const { AsyncLocalStorage } = await import('node:async_hooks');
  const tenantContext = new AsyncLocalStorage<string | undefined>();
  return {
    createTenantKnex: vi.fn(),
    runWithTenant: <T>(tenant: string, fn: () => Promise<T>) => tenantContext.run(tenant, fn),
    tenantInContext: () => tenantContext.getStore(),
    withTransaction: vi.fn(async (conn: unknown, run: (trx: unknown) => Promise<unknown>) => run(conn)),
    tenantDb: () => {
      const query = { table: () => query, where: () => query, forUpdate: () => query, first: async () => lockedRow.current };
      return query;
    },
  };
});

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishWorkflowEvent: vi.fn(),
  publishEvent: vi.fn(async () => undefined),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));

vi.mock('../src/config/storage', () => ({
  getProviderConfig: vi.fn(),
  getStorageConfig: vi.fn(),
  validateFileUpload: vi.fn(async () => {}),
  getUploadPolicy: vi.fn(async () => ({ maxFileSize: 1024 * 1024, allowedMimeTypes: ['*/*'] })),
}));

vi.mock('../src/StorageProviderFactory', () => ({
  StorageProviderFactory: {
    createProvider: vi.fn(),
  },
  generateStoragePath: vi.fn(() => 'tenant-1/files/sample.txt'),
}));

vi.mock('../src/models/storage', () => ({
  FileStoreModel: {
    create: vi.fn(),
    findById: vi.fn(),
    softDelete: vi.fn(),
    updateMetadata: vi.fn(),
  },
}));

vi.mock('file-type', () => ({
  fileTypeFromBuffer: vi.fn(async () => undefined),
  supportedMimeTypes: new Set<string>(),
}));

import * as db from '@alga-psa/db';
import { createTenantKnex } from '@alga-psa/db';
import { publishWorkflowEvent } from '@alga-psa/event-bus/publishers';
import { StorageProviderFactory } from '../src/StorageProviderFactory';
import { getProviderConfig, getStorageConfig } from '../src/config/storage';
import { FileStoreModel } from '../src/models/storage';
import { StorageService } from '../src/StorageService';

describe('StorageService.uploadFile workflow events', () => {
  const createTenantKnexMock = vi.mocked(createTenantKnex);
  const publishWorkflowEventMock = vi.mocked(publishWorkflowEvent);
  const createProviderMock = vi.mocked(StorageProviderFactory.createProvider);
  const getStorageConfigMock = vi.mocked(getStorageConfig);
  const getProviderConfigMock = vi.mocked(getProviderConfig);
  const fileCreateMock = vi.mocked(FileStoreModel.create);
  const fileFindByIdMock = vi.mocked(FileStoreModel.findById);
  const fileSoftDeleteMock = vi.mocked(FileStoreModel.softDelete);

  beforeEach(() => {
    publishWorkflowEventMock.mockReset();
    createProviderMock.mockReset();
    getStorageConfigMock.mockReset();
    getProviderConfigMock.mockReset();
    fileCreateMock.mockReset();
    fileFindByIdMock.mockReset();
    fileSoftDeleteMock.mockReset();
    createTenantKnexMock.mockReset();
  });

  it('publishes FILE_UPLOADED after creating the file record', async () => {
    createProviderMock.mockResolvedValue({
      // uploadFile streams into a write session rather than calling upload().
      beginWrite: vi.fn(async () => ({ provider: 'local', path: 'tenant-1/files/sample.txt', partialPath: 'p' })),
      writePart: vi.fn(async (_h: unknown, partNumber: number, _d: unknown, size: number) => ({ partNumber, size, final: true })),
      completeWrite: vi.fn(async () => ({ path: 'tenant-1/files/sample.txt', size: 3, mime_type: 'text/plain' })),
      abortWrite: vi.fn(async () => undefined),
    } as any);

    createTenantKnexMock.mockResolvedValue({ knex: {} } as any);

    fileCreateMock.mockResolvedValue({
      file_id: '14f1fbf4-17d6-4bdc-8d4b-0b2a2ff8f26a',
      original_name: 'sample.txt',
      mime_type: 'text/plain',
      file_size: 3,
      storage_path: 'tenant-1/files/sample.txt',
      uploaded_by_id: 'a836a8b5-3df5-47b1-b49b-9a78f2b1a8a0',
      created_at: '2026-01-24T12:00:00.000Z',
    } as any);

    await StorageService.uploadFile('tenant-1', Buffer.from('abc'), 'sample.txt', {
      mime_type: 'text/plain',
      uploaded_by_id: 'a836a8b5-3df5-47b1-b49b-9a78f2b1a8a0',
    });

    expect(publishWorkflowEventMock).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'DOCUMENT_UPLOADED',
        payload: expect.objectContaining({
          documentId: '14f1fbf4-17d6-4bdc-8d4b-0b2a2ff8f26a',
          uploadedByUserId: 'a836a8b5-3df5-47b1-b49b-9a78f2b1a8a0',
          uploadedAt: '2026-01-24T12:00:00.000Z',
          fileName: 'sample.txt',
          contentType: 'text/plain',
          sizeBytes: 3,
          storageKey: 'tenant-1/files/sample.txt',
        }),
        ctx: expect.objectContaining({ tenantId: 'tenant-1' }),
      })
    );

    expect(publishWorkflowEventMock).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'FILE_UPLOADED',
        payload: expect.objectContaining({
          fileId: '14f1fbf4-17d6-4bdc-8d4b-0b2a2ff8f26a',
          fileName: 'sample.txt',
          contentType: 'text/plain',
          sizeBytes: 3,
          storageKey: 'tenant-1/files/sample.txt',
        }),
        ctx: expect.objectContaining({ tenantId: 'tenant-1' }),
      })
    );
  });

  it('publishes DOCUMENT_DELETED after deleting the file record', async () => {
    getStorageConfigMock.mockResolvedValue({ defaultProvider: 'local' } as any);
    getProviderConfigMock.mockResolvedValue({ type: 'local' } as any);

    const providerDeleteMock = vi.fn(async () => {});
    createProviderMock.mockResolvedValue({ delete: providerDeleteMock } as any);

    createTenantKnexMock.mockResolvedValue({ knex: {}, tenant: 'tenant-1' } as any);

    fileFindByIdMock
      .mockResolvedValueOnce({
        file_id: '14f1fbf4-17d6-4bdc-8d4b-0b2a2ff8f26a',
        original_name: 'sample.txt',
        mime_type: 'text/plain',
        file_size: 3,
        storage_path: 'tenant-1/files/sample.txt',
        uploaded_by_id: 'a836a8b5-3df5-47b1-b49b-9a78f2b1a8a0',
        created_at: '2026-01-24T12:00:00.000Z',
      } as any)
      .mockResolvedValueOnce({
        file_id: '14f1fbf4-17d6-4bdc-8d4b-0b2a2ff8f26a',
        deleted_at: '2026-01-24T12:30:00.000Z',
      } as any);

    fileSoftDeleteMock.mockResolvedValue(undefined as any);

    await StorageService.deleteFile(
      '14f1fbf4-17d6-4bdc-8d4b-0b2a2ff8f26a',
      'a836a8b5-3df5-47b1-b49b-9a78f2b1a8a0'
    );

    expect(publishWorkflowEventMock).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'DOCUMENT_DELETED',
        payload: expect.objectContaining({
          documentId: '14f1fbf4-17d6-4bdc-8d4b-0b2a2ff8f26a',
          deletedByUserId: 'a836a8b5-3df5-47b1-b49b-9a78f2b1a8a0',
          deletedAt: '2026-01-24T12:30:00.000Z',
        }),
        ctx: expect.objectContaining({ tenantId: 'tenant-1' }),
      })
    );

    // Marked by a quote line: nothing is removed, whatever else the file is.
    providerDeleteMock.mockClear();
    fileSoftDeleteMock.mockClear();
    publishWorkflowEventMock.mockClear();
    fileFindByIdMock.mockResolvedValueOnce({ file_id: '14f1fbf4-17d6-4bdc-8d4b-0b2a2ff8f26a', metadata: null } as any);
    lockedRow.current = { metadata: { kept_for_quotes: true } };
    await StorageService.deleteFile('14f1fbf4-17d6-4bdc-8d4b-0b2a2ff8f26a', 'a836a8b5-3df5-47b1-b49b-9a78f2b1a8a0');
    expect(providerDeleteMock).not.toHaveBeenCalled();
    expect(fileSoftDeleteMock).not.toHaveBeenCalled();
    expect(publishWorkflowEventMock).not.toHaveBeenCalled();
  });
});

/**
 * A system artifact (a tenant export package) is deleted by background sweeps
 * that hold no tenant in async context, and `file_stores` reads resolve their
 * tenant from that context alone.
 */
describe('StorageService.deleteSystemArtifact', () => {
  const tenantInContext = (db as unknown as { tenantInContext: () => string | undefined }).tenantInContext;
  const providerDelete = vi.fn(async () => {});

  beforeEach(() => {
    providerDelete.mockClear();
    vi.mocked(FileStoreModel.findById).mockReset();
    vi.mocked(FileStoreModel.softDelete).mockReset();
    vi.mocked(StorageProviderFactory.createProvider).mockResolvedValue({ delete: providerDelete } as any);
    vi.mocked(createTenantKnex).mockResolvedValue({ knex: {}, tenant: 'tenant-1' } as any);
    vi.mocked(publishWorkflowEvent).mockReset();
  });

  it('reads and deletes the row in the tenant it was given, with no caller context', async () => {
    const seen: Array<string | undefined> = [];
    vi.mocked(FileStoreModel.findById).mockImplementation(async () => {
      seen.push(tenantInContext());
      return { file_id: 'file-1', storage_path: 'tenant-1/files/export.amp' } as any;
    });
    vi.mocked(FileStoreModel.softDelete).mockImplementation(async () => {
      seen.push(tenantInContext());
      return {} as any;
    });

    expect(tenantInContext()).toBeUndefined();
    await expect(StorageService.deleteSystemArtifact('tenant-1', 'file-1', 'user-1')).resolves.toBe(true);

    expect(seen).toEqual(['tenant-1', 'tenant-1']);
    expect(providerDelete).toHaveBeenCalledWith('tenant-1/files/export.amp');
    // An artifact was never a document, so its deletion announces nothing.
    expect(publishWorkflowEvent).not.toHaveBeenCalled();
  });

  it('reports a row that is already gone instead of failing the sweep', async () => {
    vi.mocked(FileStoreModel.findById).mockResolvedValue(null as any);

    await expect(StorageService.deleteSystemArtifact('tenant-1', 'file-1', 'user-1')).resolves.toBe(false);
    expect(providerDelete).not.toHaveBeenCalled();
  });
});


describe('tenant export artifacts cannot use generic file access', () => {
  const artifact = {
    file_id: 'export-file', storage_path: 'tenant-1/files/export.amp',
    metadata: { alga_artifact: 'tenant-export', export_job_id: 'export-1', artifact_kind: 'amp' },
  };

  beforeEach(() => {
    vi.mocked(createTenantKnex).mockResolvedValue({ knex: {}, tenant: 'tenant-1' } as any);
    vi.mocked(FileStoreModel.findById).mockResolvedValue(artifact as any);
    vi.mocked(FileStoreModel.softDelete).mockClear();
    vi.mocked(FileStoreModel.updateMetadata).mockClear();
    vi.mocked(StorageProviderFactory.createProvider).mockReset();
    vi.mocked(publishWorkflowEvent).mockClear();
  });

  it.each([
    ['download', () => StorageService.downloadFile('export-file')],
    ['stream', () => new StorageService().getFileReadStream('export-file')],
    ['seekable input', () => StorageService.getSeekableInput('export-file')],
    ['delete', () => StorageService.deleteFile('export-file', 'user-1')],
    ['metadata read', () => StorageService.getFileMetadata('export-file')],
    ['metadata replacement', () => StorageService.updateFileMetadata('export-file', {})],
  ] as const)('refuses %s before accessing storage or changing the row', async (_name, access) => {
    await expect(access()).rejects.toThrow('Tenant export artifacts require the export download route');
    expect(StorageProviderFactory.createProvider).not.toHaveBeenCalled();
    expect(FileStoreModel.softDelete).not.toHaveBeenCalled();
    expect(FileStoreModel.updateMetadata).not.toHaveBeenCalled();
    expect(publishWorkflowEvent).not.toHaveBeenCalled();
  });

  it.each([
    ['wrong job', { ...artifact, metadata: { ...artifact.metadata, export_job_id: 'another-job' } }],
    ['wrong format', { ...artifact, metadata: { ...artifact.metadata, artifact_kind: 'csv' } }],
    ['ordinary file', { ...artifact, metadata: {} }],
    ['missing or other-tenant file', null],
  ])('refuses the export stream for %s', async (_name, file) => {
    vi.mocked(FileStoreModel.findById).mockResolvedValue(file as any);
    await expect(new StorageService().getTenantExportArtifactReadStream('export-file', 'export-1', 'amp'))
      .rejects.toThrow('Export artifact not found');
    expect(StorageProviderFactory.createProvider).not.toHaveBeenCalled();
  });

  it('streams a bound export after route authorization', async () => {
    const { Readable } = await import('node:stream');
    const stream = Readable.from(['package']);
    const getReadStream = vi.fn(async () => stream);
    vi.mocked(StorageProviderFactory.createProvider).mockResolvedValue({ getReadStream } as any);
    expect(await new StorageService().getTenantExportArtifactReadStream('export-file', 'export-1', 'amp')).toBe(stream);
    expect(getReadStream).toHaveBeenCalledWith(artifact.storage_path);
    stream.destroy();
  });

  it('keeps ordinary file downloads available', async () => {
    vi.mocked(FileStoreModel.findById).mockResolvedValue({ ...artifact, metadata: { source: 'document' } } as any);
    const download = vi.fn(async () => Buffer.from('document'));
    vi.mocked(StorageProviderFactory.createProvider).mockResolvedValue({ download } as any);
    expect((await StorageService.downloadFile('document-file')).buffer.toString()).toBe('document');
  });
});
