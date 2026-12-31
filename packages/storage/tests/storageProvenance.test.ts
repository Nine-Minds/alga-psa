import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Readable } from 'node:stream';

vi.mock('@alga-psa/core/secrets', () => ({
  getSecretProviderInstance: vi.fn(async () => ({
    getAppSecret: vi.fn(async () => null),
  })),
}));

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: vi.fn(),
}));

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishWorkflowEvent: vi.fn(),
  publishEvent: vi.fn(async () => undefined),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));

vi.mock('@alga-psa/validation', () => ({
  isValidUUID: vi.fn(() => false),
}));

vi.mock('file-type', () => ({
  fileTypeFromBuffer: vi.fn(async () => undefined),
}));

vi.mock('../src/StorageProviderFactory', () => ({
  StorageProviderFactory: {
    createProvider: vi.fn(),
  },
  generateStoragePath: vi.fn(() => 'tenant-1/files/sample.amp'),
}));

vi.mock('../src/models/storage', () => ({
  FileStoreModel: {
    create: vi.fn(),
    findById: vi.fn(),
    softDelete: vi.fn(),
    updateMetadata: vi.fn(),
  },
}));

import { createTenantKnex } from '@alga-psa/db';
import { StorageProviderFactory } from '../src/StorageProviderFactory';
import { FileStoreModel } from '../src/models/storage';
import { clearCachedStorageConfig } from '../src/config/storage';
import { StorageService } from '../src/StorageService';

const RESTRICTIVE_ALLOWLIST =
  'image/*,application/pdf,text/plain,application/msword,application/vnd.openxmlformats-officedocument.wordprocessingml.document,video/*';

describe('StorageService provenance', () => {
  const createTenantKnexMock = vi.mocked(createTenantKnex);
  const createProviderMock = vi.mocked(StorageProviderFactory.createProvider);
  const fileCreateMock = vi.mocked(FileStoreModel.create);

  beforeEach(() => {
    clearCachedStorageConfig();
    process.env.STORAGE_LOCAL_ALLOWED_MIME_TYPES = RESTRICTIVE_ALLOWLIST;
    delete process.env.STORAGE_LOCAL_MAX_FILE_SIZE;
    delete process.env.STORAGE_DEFAULT_PROVIDER;
    createTenantKnexMock.mockReset();
    createProviderMock.mockReset();
    fileCreateMock.mockReset();
  });

  it('applies the allowlist when no provenance option is given (fail-closed default)', async () => {
    await expect(
      StorageService.uploadStream('tenant-1', Readable.from([Buffer.from('abc')]), 'package.amp', {
        mime_type: 'application/vnd.sqlite3',
        uploaded_by_id: 'user-1',
        size: 3,
      })
    ).rejects.toThrow('File type not allowed');
  });

  it('skips the allowlist for a system artifact', async () => {
    createProviderMock.mockResolvedValue({
      upload: vi.fn(async () => ({
        path: 'tenant-1/files/package.amp',
        size: 3,
        mime_type: 'application/vnd.sqlite3',
      })),
    } as any);
    createTenantKnexMock.mockResolvedValue({ knex: {} } as any);
    fileCreateMock.mockResolvedValue({ file_id: 'file-1' } as any);

    await expect(
      StorageService.uploadStream('tenant-1', Readable.from([Buffer.from('abc')]), 'package.amp', {
        mime_type: 'application/vnd.sqlite3',
        uploaded_by_id: 'user-1',
        size: 3,
        origin: 'system-artifact',
      })
    ).resolves.toMatchObject({ file_id: 'file-1' });

    expect(createProviderMock).toHaveBeenCalled();
  });

  it('passes the declared size through to provider.upload', async () => {
    const upload = vi.fn(async () => ({
      path: 'tenant-1/files/package.amp',
      size: 3,
      mime_type: 'application/vnd.sqlite3',
    }));
    createProviderMock.mockResolvedValue({ upload } as any);
    createTenantKnexMock.mockResolvedValue({ knex: {} } as any);
    fileCreateMock.mockResolvedValue({ file_id: 'file-1' } as any);

    await StorageService.uploadStream('tenant-1', Readable.from([Buffer.from('abc')]), 'package.amp', {
      mime_type: 'application/vnd.sqlite3',
      uploaded_by_id: 'user-1',
      size: 3,
      origin: 'system-artifact',
    });

    expect(upload).toHaveBeenCalledWith(expect.anything(), 'tenant-1/files/sample.amp', {
      mime_type: 'application/vnd.sqlite3',
      size: 3,
    });
  });

  /**
   * The marker that tells product output from tenant content rides on the
   * insert. Written by a second statement, a failure between the two would
   * leave an unmarked artifact row — which a tenant data export would then
   * carry as one of the tenant's own files.
   */
  it('writes the caller’s metadata with the file row itself', async () => {
    createProviderMock.mockResolvedValue({
      upload: vi.fn(async () => ({
        path: 'tenant-1/files/package.amp',
        size: 3,
        mime_type: 'application/vnd.sqlite3',
      })),
    } as any);
    createTenantKnexMock.mockResolvedValue({ knex: {} } as any);
    fileCreateMock.mockResolvedValue({ file_id: 'file-1' } as any);
    const updateMetadataMock = vi.mocked(FileStoreModel.updateMetadata);
    updateMetadataMock.mockClear();

    await StorageService.uploadStream('tenant-1', Readable.from([Buffer.from('abc')]), 'package.amp', {
      mime_type: 'application/vnd.sqlite3',
      uploaded_by_id: 'user-1',
      size: 3,
      origin: 'system-artifact',
      metadata: { alga_artifact: 'tenant-export' },
    });

    expect(fileCreateMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ metadata: { alga_artifact: 'tenant-export' } })
    );
    expect(updateMetadataMock).not.toHaveBeenCalled();
  });
});
