import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

import type { Knex } from 'knex';
import type { IDocument } from '@alga-psa/types';

vi.mock('@alga-psa/storage/StorageService', () => {
  return {
    StorageService: {
      validateFileUpload: vi.fn(),
      uploadFile: vi.fn(),
    },
  };
});

vi.mock('@alga-psa/documents/lib/documentPermissions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/documents/lib/documentPermissions')>()),
  // Target policy is exercised by documentAssociationCrossClient.integration.test.ts.
  areDocumentUploadTargetsAuthorized: vi.fn(async () => true),
  canUploadDocument: vi.fn(async () => true),
}));

vi.mock('@shared/lib/documentProductReadScope', () => ({
  applyDocumentProductReadScope: vi.fn(),
}));
vi.mock('../lib/documentPermissions', () => ({
  canReadDocument: vi.fn(async () => true),
  canReadTicketDocuments: vi.fn(async () => true),
  canUploadDocument: vi.fn(async () => true),
}));
vi.mock('../../../../packages/documents/src/lib/documentPermissions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../packages/documents/src/lib/documentPermissions')>()),
  areDocumentUploadTargetsAuthorized: vi.fn(async () => true),
  canUploadDocument: vi.fn(async () => true),
}));

vi.mock('@shared/lib/documentAuthorization', () => ({
  isDocumentFieldRedacted: (document: object, field: string) => !Object.prototype.hasOwnProperty.call(document, field),
  authorizeAndRedactDocumentsForAction: async (_trx: unknown, _tenant: string, _user: unknown, documents: unknown[]) => documents,
}));

// The client-scope create gate needs a real connection; its decisions are covered by the T008 integration test.
const isDocumentAssociationCreateAllowedMock = vi.hoisted(() => vi.fn());
vi.mock('@alga-psa/authorization/recordCreateAuthorization', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  isDocumentAssociationCreateAllowed: isDocumentAssociationCreateAllowedMock,
}));

vi.mock('@shared/lib/meetingDocumentAdmission', () => ({
  admitMeetingDocumentsForBrowser: async (_trx: unknown, _tenant: string, _user: unknown, documents: unknown[]) => ({ documents }),
}));

vi.mock('../cache/CacheFactory', () => ({
  CacheFactory: { getPreviewCache: () => ({ delete: vi.fn(async () => undefined) }) },
}));

vi.mock('@alga-psa/db', () => ({
  tenantDb: (conn: any, tenant: string) => ({
    table: (tableExpr: string) => {
      const builder = conn(tableExpr);
      if (tableExpr === 'external_files') builder.tenant = tenant;
      if (!builder || typeof builder.where !== 'function') {
        return builder;
      }
      const aliasMatch = /\bas\s+([A-Za-z0-9_]+)\s*$/i.exec(tableExpr.trim());
      const tenantColumn = aliasMatch ? `${aliasMatch[1]}.tenant` : 'tenant';
      return {
        ...builder,
        where: (criteria: any, ...rest: any[]) =>
          criteria && typeof criteria === 'object' && !Array.isArray(criteria)
            ? builder.where({ [tenantColumn]: tenant, ...criteria })
            : builder.where(criteria, ...rest),
      };
    },
    scoped: (t: string) => conn(t),
    subquery: (t: string) => conn(t),
    parentScopedTable: (t: string) => conn(t),
    unscoped: (t: string) => conn(t),
    tenantJoin: (q: any, t: string, _l?: any, _r?: any, o: any = {}) =>
      o?.type === 'left' ? (q.leftJoin?.(t) ?? q) : (q.join?.(t) ?? q),
    tenantJoinSubquery: (q: any, sub: any, _l?: any, _r?: any, o: any = {}) =>
      o?.type === 'left' ? (q.leftJoin?.(sub) ?? q) : (q.join?.(sub) ?? q),
    tenantWhereColumn: (q: any) => q,
  }),
  createTenantKnex: vi.fn(),
  withTransaction: vi.fn(),
  runWithTenant: vi.fn((_tenant: string, callback: () => unknown) => callback()),
}));

vi.mock('@alga-psa/auth', () => {
  const getCurrentUser = vi.fn();
  const hasPermission = vi.fn();
  return {
    getCurrentUser,
    hasPermission,
    checkMultiplePermissions: async (user: unknown, checks: { resource: string; action: string }[]) =>
      Promise.all(checks.map(async ({ resource, action }) =>
        ({ resource, action, granted: Boolean(await hasPermission(user, resource, action)) }))),
    withAuth: (action: any) => async (...args: any[]) => {
      const user = await getCurrentUser();
      if (!user) {
        throw new Error('User not authenticated');
      }
      return action(user, { tenant: user.tenant }, ...args);
    },
  };
});

vi.mock('@alga-psa/documents/models/documentAssociation', () => ({
  default: {
    create: vi.fn(),
  },
}));

vi.mock('uuid', () => ({
  v4: vi.fn(),
}));

vi.mock('@alga-psa/documents/lib/documentPreviewJob', () => ({
  scheduleDocumentPreviews: vi.fn(async () => true),
}));

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishWorkflowEvent: vi.fn().mockResolvedValue(undefined),
  publishEvent: vi.fn().mockResolvedValue(undefined),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));

import { StorageService } from '@alga-psa/storage/StorageService';
import { createTenantKnex } from '@alga-psa/db';
import { withTransaction } from '@alga-psa/db';
import { getCurrentUser, hasPermission } from '@alga-psa/auth';
import DocumentAssociation from '@alga-psa/documents/models/documentAssociation';
import { v4 as uuidv4 } from 'uuid';
import { scheduleDocumentPreviews } from '@alga-psa/documents/lib/documentPreviewJob';
import * as documentActions from '@alga-psa/documents/actions/documentActions';

const cast = vi.mocked;
const getDocumentTypeIdSpy = vi.spyOn(documentActions, 'getDocumentTypeId');

describe('uploadDocument', () => {
  const validateFileUploadMock = cast(StorageService.validateFileUpload);
  const uploadFileMock = cast(StorageService.uploadFile);
  const createTenantKnexMock = cast(createTenantKnex);
  const withTransactionMock = cast(withTransaction);
  const getCurrentUserMock = cast(getCurrentUser);
  const hasPermissionMock = cast(hasPermission);
  const documentAssociationCreateMock = cast(DocumentAssociation.create);
  const uuidMock = cast(uuidv4);
  const scheduleDocumentPreviewsMock = cast(scheduleDocumentPreviews);

  let knexStub: ReturnType<typeof createKnexStub>;

  beforeEach(() => {
    knexStub = createKnexStub();

    uuidMock.mockReturnValue('doc-123');
    createTenantKnexMock.mockResolvedValue({ tenant: 'tenant-123', knex: knexStub.fn });
    withTransactionMock.mockImplementation(async (_knex: Knex, callback) => callback(knexStub.trx));
    getCurrentUserMock.mockResolvedValue({ user_id: 'user-1', tenant: 'tenant-123' });
    hasPermissionMock.mockResolvedValue(true);
    isDocumentAssociationCreateAllowedMock.mockResolvedValue(true);
    documentAssociationCreateMock.mockResolvedValue({ association_id: 'assoc-1' } as any);
    validateFileUploadMock.mockResolvedValue(undefined);
    uploadFileMock.mockResolvedValue({
      file_id: 'file-123',
      storage_path: '/docs/file-123',
      mime_type: 'image/png',
      file_size: Buffer.byteLength('hello world'),
    } as any);
    getDocumentTypeIdSpy.mockResolvedValue({
      typeId: 'type-xyz',
      isShared: false,
    });
  });

  afterEach(() => {
    vi.clearAllMocks();
    getDocumentTypeIdSpy.mockReset();
  });

  it('persists document metadata, associations, and schedules preview generation', async () => {
    const formData = new FormData();
    const file = new File([Buffer.from('hello world')], 'example.png', { type: 'image/png' });
    formData.set('file', file);

    const result = await documentActions.uploadDocument(formData, {
      userId: 'user-1',
      ticketId: 'ticket-42',
    });

    expect(result.success).toBe(true);

    expect(validateFileUploadMock).toHaveBeenCalledWith('tenant-123', 'image/png', file.size);
    expect(uploadFileMock).toHaveBeenCalledWith(
      'tenant-123',
      expect.any(Buffer),
      'example.png',
      expect.objectContaining({
        mime_type: 'image/png',
        uploaded_by_id: 'user-1',
      }),
    );

    expect(knexStub.inserts).toHaveLength(1);
    const insertedDocument = knexStub.inserts[0] as IDocument;
    expect(insertedDocument.document_id).toEqual(expect.any(String));
    expect(insertedDocument.file_id).toBe('file-123');
    expect(insertedDocument.mime_type).toBe('image/png');
    expect(insertedDocument.file_size).toBe(file.size);

    expect(documentAssociationCreateMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        document_id: insertedDocument.document_id,
        entity_id: 'ticket-42',
        entity_type: 'ticket',
      }),
    );

    // Previews are scheduled (not generated) after commit; the request never writes preview columns.
    expect(scheduleDocumentPreviewsMock).toHaveBeenCalledWith('tenant-123', insertedDocument.document_id, 'user-1');
    expect(knexStub.updateArgs).toEqual([]);
  });

  it('T004: persists the resolved storage MIME instead of the upload declaration', async () => {
    uploadFileMock.mockResolvedValueOnce({
      file_id: 'file-123', storage_path: '/docs/file-123', mime_type: 'image/png', file_size: 7,
    } as any);
    const formData = new FormData();
    formData.set('file', new File(['fixture'], 'image.png', { type: 'application/octet-stream' }));

    const result = await documentActions.uploadDocument(formData, { userId: 'user-1' });
    expect(result.success).toBe(true);
    expect(knexStub.inserts).toEqual([expect.objectContaining({ mime_type: 'image/png', file_size: 7 })]);
  });

  it('asks the create gate about the ticket it associates with, and writes nothing when it is refused', async () => {
    isDocumentAssociationCreateAllowedMock.mockResolvedValue(false);
    const formData = new FormData();
    formData.set('file', new File([Buffer.from('hello world')], 'example.png', { type: 'image/png' }));

    const result = await documentActions.uploadDocument(formData, { userId: 'user-1', ticketId: 'ticket-out-of-scope' });

    expect(isDocumentAssociationCreateAllowedMock).toHaveBeenCalledWith(
      knexStub.trx,
      expect.objectContaining({
        tenant: 'tenant-123',
        targets: [{ entityType: 'ticket', entityId: 'ticket-out-of-scope' }],
      }),
    );
    expect(result).toMatchObject({ permissionError: expect.stringContaining('Cannot associate documents') });
    expect(knexStub.inserts).toHaveLength(0);
    expect(documentAssociationCreateMock).not.toHaveBeenCalled();
  });

  it('rejects a comment attachment before upload when the user cannot write to project tasks', async () => {
    hasPermissionMock.mockImplementation(async (_user, resource) => resource !== 'project_task');
    const formData = new FormData();
    formData.set('file', new File(['image'], 'example.png', { type: 'image/png' }));
    formData.set('commentAttachmentDraft', 'true');

    const result = await documentActions.uploadDocument(formData, { userId: 'user-1', projectTaskId: 'task-42' });

    expect(result).toMatchObject({ success: false });
    expect(uploadFileMock).not.toHaveBeenCalled();
    expect(knexStub.inserts).toHaveLength(0);
  });

  it('keeps the existing thumbnail reference when updateDocument receives a client supplied reference', async () => {
    const existingDocument = {
      tenant: 'tenant-123',
      document_id: 'doc-existing',
      document_name: 'Before',
      content: null,
      thumbnail_file_id: 'trusted-thumbnail',
      created_by: 'user-1',
      is_client_visible: false,
    };
    knexStub.documents.push(existingDocument);

    await documentActions.updateDocument('doc-existing', {
      document_name: 'After',
      thumbnail_file_id: 'attacker-file',
    } as Partial<IDocument>);

    expect(knexStub.updateArgs).toHaveLength(1);
    expect(knexStub.updateArgs[0]).toMatchObject({ document_name: 'After' });
    expect(knexStub.updateArgs[0]).not.toHaveProperty('thumbnail_file_id');
    expect(existingDocument).toMatchObject({
      document_name: 'After',
      thumbnail_file_id: 'trusted-thumbnail',
    });
  });

  it('does not persist any generated references when a derivative has invalid provenance', async () => {
    const thumbnailRecord = knexStub.externalFileRows.find(({ file_id }) => file_id === 'thumb-123')!;
    thumbnailRecord.metadata = { context: 'document_thumbnail', source_document_id: 'another-document' };

    const formData = new FormData();
    formData.set('file', new File([Buffer.from('hello world')], 'example.png', { type: 'image/png' }));

    const result = await documentActions.uploadDocument(formData, { userId: 'user-1' });

    expect(result.success).toBe(true);
    expect(knexStub.inserts).toHaveLength(1);
    expect(knexStub.updateArgs).toEqual([]);
    expect(knexStub.documents[0]).not.toHaveProperty('thumbnail_file_id');
    expect(knexStub.documents[0]).not.toHaveProperty('preview_file_id');
  });

  it('prefers the ticket attachments system folder when it exists', async () => {
    knexStub.folderRows.push(
      {
        tenant: 'tenant-123',
        entity_id: 'ticket-42',
        entity_type: 'ticket',
        folder_path: '/Tickets',
      },
      {
        tenant: 'tenant-123',
        entity_id: 'ticket-42',
        entity_type: 'ticket',
        folder_path: '/Tickets/Attachments',
      },
    );

    const formData = new FormData();
    const file = new File([Buffer.from('hello world')], 'example.png', { type: 'image/png' });
    formData.set('file', file);

    const result = await documentActions.uploadDocument(formData, {
      userId: 'user-1',
      ticketId: 'ticket-42',
    });

    expect(result.success).toBe(true);
    expect((knexStub.inserts[0] as IDocument).folder_path).toBe('/Tickets/Attachments');
  });

  it('initializes ticket default folders and stores uploads in attachments when folders were not created yet', async () => {
    knexStub.defaultFolderRows.push(
      {
        tenant: 'tenant-123',
        entity_type: 'ticket',
        folder_name: 'Tickets',
        folder_path: '/Tickets',
        is_client_visible: false,
        sort_order: 0,
      },
      {
        tenant: 'tenant-123',
        entity_type: 'ticket',
        folder_name: 'Attachments',
        folder_path: '/Tickets/Attachments',
        is_client_visible: false,
        sort_order: 1,
      },
    );

    const formData = new FormData();
    const file = new File([Buffer.from('hello world')], 'example.png', { type: 'image/png' });
    formData.set('file', file);

    const result = await documentActions.uploadDocument(formData, {
      userId: 'user-1',
      ticketId: 'ticket-42',
    });

    expect(result.success).toBe(true);
    expect(knexStub.folderRows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          entity_id: 'ticket-42',
          entity_type: 'ticket',
          folder_path: '/Tickets',
        }),
        expect.objectContaining({
          entity_id: 'ticket-42',
          entity_type: 'ticket',
          folder_path: '/Tickets/Attachments',
        }),
      ]),
    );
    expect((knexStub.inserts[0] as IDocument).folder_path).toBe('/Tickets/Attachments');
  });

  it('throws when validation fails before upload', async () => {
    validateFileUploadMock.mockRejectedValue(new Error('invalid file'));

    const formData = new FormData();
    const file = new File([Buffer.from('bad')], 'malware.exe', { type: 'application/octet-stream' });
    formData.set('file', file);

    await expect(documentActions.uploadDocument(formData, {
      userId: 'user-1',
    })).rejects.toThrow('invalid file');
    expect(uploadFileMock).not.toHaveBeenCalled();
    expect(scheduleDocumentPreviewsMock).not.toHaveBeenCalled();
  });
});

function createKnexStub() {
  const inserts: any[] = [];
  const updateArgs: any[] = [];
  const whereArgs: any[] = [];
  const folderRows: any[] = [];
  const defaultFolderRows: any[] = [];
  const externalFileRows = [
    { tenant: 'tenant-123', is_deleted: false, file_id: 'thumb-123', metadata: { context: 'document_thumbnail', source_document_id: 'doc-123' } },
    { tenant: 'tenant-123', is_deleted: false, file_id: 'preview-456', metadata: { context: 'document_preview', source_document_id: 'doc-123' } },
  ];
  const documents: any[] = [];

  const documentsBuilder: any = {
    insert: vi.fn(async (record: any) => {
      inserts.push(record);
      documents.push({ ...record });
    }),
    where: vi.fn((conditions: any) => {
      whereArgs.push(conditions);
      return documentsBuilder;
    }),
    modify: vi.fn(() => documentsBuilder),
    first: vi.fn(async () => documents[0] ?? null),
    update: vi.fn(async (payload: any) => {
      updateArgs.push(payload);
      if (documents[0]) Object.assign(documents[0], payload);
    }),
  };

  const documentTypesBuilder = {
    where: vi.fn((_conditions: any) => ({
      first: vi.fn(async () => ({ type_id: 'type-xyz' })),
    })),
  };

  const sharedDocumentTypesBuilder = {
    where: vi.fn((_conditions: any) => ({
      first: vi.fn(async () => null),
    })),
  };

  const externalFilesBuilder: any = {
    tenant: null as string | null,
    filters: {} as Record<string, unknown>,
    requestedIds: [] as string[],
    where: vi.fn((conditions: Record<string, unknown>) => {
      Object.assign(externalFilesBuilder.filters, conditions);
      return externalFilesBuilder;
    }),
    whereIn: vi.fn((_column: string, fileIds: string[]) => {
      externalFilesBuilder.requestedIds = fileIds;
      return externalFilesBuilder;
    }),
    select: vi.fn(async () => externalFileRows.filter((row) =>
      row.tenant === externalFilesBuilder.tenant
      && Object.entries(externalFilesBuilder.filters).every(([key, value]) => (row as any)[key] === value)
      && externalFilesBuilder.requestedIds.includes(row.file_id))),
  };

  const defaultBuilder = {
    insert: vi.fn(),
    where: vi.fn(() => ({
      first: vi.fn(async () => null),
      update: vi.fn(async () => undefined),
    })),
  };

  const createDocumentFoldersBuilder = () => {
    const filters: Array<{ column: string; value: any }> = [];
    let orderByColumn: string | null = null;
    let orderByDirection: 'asc' | 'desc' = 'asc';

    const applyFilters = () => {
      const filteredRows = folderRows.filter((row) =>
        filters.every(({ column, value }) => row[column] === value),
      );

      if (!orderByColumn) {
        return filteredRows;
      }

      return [...filteredRows].sort((left, right) => {
        const leftValue = left[orderByColumn];
        const rightValue = right[orderByColumn];
        if (leftValue === rightValue) {
          return 0;
        }

        const comparison = leftValue < rightValue ? -1 : 1;
        return orderByDirection === 'asc' ? comparison : comparison * -1;
      });
    };

    const builder: any = {
      insert: vi.fn((records: any | any[]) => {
        const rows = Array.isArray(records) ? records : [records];
        folderRows.push(...rows);
        return { onConflict: () => ({ ignore: async () => undefined }) };
      }),
      where: vi.fn((column: any, value?: any) => {
        if (typeof column === 'object' && column !== null) {
          for (const [key, entryValue] of Object.entries(column)) {
            filters.push({ column: key, value: entryValue });
          }
        } else {
          filters.push({ column, value });
        }
        return builder;
      }),
      andWhere: vi.fn((column: string, value: any) => {
        filters.push({ column, value });
        return builder;
      }),
      orderBy: vi.fn((column: string, direction: 'asc' | 'desc' = 'asc') => {
        orderByColumn = column;
        orderByDirection = direction;
        return builder;
      }),
      select: vi.fn(() => builder),
      first: vi.fn(async () => applyFilters()[0] ?? null),
      then: (resolve: (value: any[]) => unknown) => Promise.resolve(resolve(applyFilters())),
    };

    return builder;
  };

  const createDefaultDocumentFoldersBuilder = () => {
    const filters: Array<{ column: string; value: any }> = [];
    const orderByColumns: Array<{ column: string; direction: 'asc' | 'desc' }> = [];

    const applyFilters = () => {
      const filteredRows = defaultFolderRows.filter((row) =>
        filters.every(({ column, value }) => row[column] === value),
      );

      return [...filteredRows].sort((left, right) => {
        for (const { column, direction } of orderByColumns) {
          const leftValue = left[column];
          const rightValue = right[column];
          if (leftValue === rightValue) {
            continue;
          }

          const comparison = leftValue < rightValue ? -1 : 1;
          return direction === 'asc' ? comparison : comparison * -1;
        }

        return 0;
      });
    };

    const builder: any = {
      where: vi.fn((column: any, value?: any) => {
        if (typeof column === 'object' && column !== null) {
          for (const [key, entryValue] of Object.entries(column)) {
            filters.push({ column: key, value: entryValue });
          }
        } else {
          filters.push({ column, value });
        }
        return builder;
      }),
      andWhere: vi.fn((column: string, value: any) => {
        filters.push({ column, value });
        return builder;
      }),
      orderBy: vi.fn((column: string, direction: 'asc' | 'desc' = 'asc') => {
        orderByColumns.push({ column, direction });
        return builder;
      }),
      select: vi.fn(() => builder),
      first: vi.fn(async () => applyFilters()[0] ?? null),
      insert: vi.fn(async (records: any | any[]) => {
        const rows = Array.isArray(records) ? records : [records];
        defaultFolderRows.push(...rows);
      }),
      then: (resolve: (value: any[]) => unknown) => Promise.resolve(resolve(applyFilters())),
    };

    return builder;
  };

  const knexFn = vi.fn((table: string) => {
    if (table === 'documents') return documentsBuilder;
    if (table === 'document_folders') return createDocumentFoldersBuilder();
    if (table === 'document_default_folders') return createDefaultDocumentFoldersBuilder();
    if (table === 'document_types') return documentTypesBuilder;
    if (table === 'shared_document_types') return sharedDocumentTypesBuilder;
    if (table === 'external_files') return externalFilesBuilder;
    return defaultBuilder;
  });
  knexFn.fn = { now: () => new Date() };

  const trx = ((table: string) => knexFn(table)) as unknown as Knex.Transaction;

  return {
    fn: knexFn as unknown as Knex,
    trx,
    inserts,
    updateArgs,
    whereArgs,
    folderRows,
    defaultFolderRows,
    documents,
    externalFileRows,
  };
}

async function flushMicrotasks() {
  await new Promise(resolve => setImmediate(resolve));
}
