import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  hasPermission: vi.fn(),
  authorizedDocument: vi.fn(),
  authorizeAssociation: vi.fn(),
  assertEntityAssociationAllowed: vi.fn(),
  documentAssociationCreateAllowed: vi.fn(),
  table: vi.fn(),
  writes: [] as Array<{ table: string; operation: string; value: unknown; tenant: string }>,
  contentReads: 0,
  content: null as any,
  redactedFields: [] as string[],
  targetExists: true,
}));

vi.mock('@alga-psa/auth', () => ({
  hasPermission: mocks.hasPermission,
  withAuth: (action: Function) => action,
}));

vi.mock('@alga-psa/auth/lib/meetingDocumentActor', () => ({
  resolveMeetingDocumentBrowserActor: vi.fn(),
}));

vi.mock('@shared/lib/documentAccess', () => ({
  getAuthorizedDocumentById: mocks.authorizedDocument,
}));

vi.mock('@shared/lib/documentAuthorization', () => ({
  canAuthorizeDocumentAssociation: mocks.authorizeAssociation,
  isDocumentFieldRedacted: (document: object, field: string) => !Object.prototype.hasOwnProperty.call(document, field),
}));

vi.mock('@alga-psa/authorization/recordCreateAuthorization', () => ({
  isDocumentAssociationCreateAllowed: mocks.documentAssociationCreateAllowed,
}));

vi.mock('@alga-psa/documents/lib/entityAssociationPolicy', () => ({
  assertEntityAssociationAllowed: mocks.assertEntityAssociationAllowed,
}));

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: { fn: { now: () => 'now' } } }),
  withTransaction: async (_knex: unknown, callback: (trx: any) => unknown) => callback({ fn: { now: () => 'now' } }),
  tenantDb: (_connection: unknown, tenant: string) => ({
    table: (tableName: string) => {
      const query: any = {
        where: () => query,
        select: () => query,
        first: async () => tableName === 'document_block_content'
          ? (mocks.contentReads++, mocks.content)
          : tableName === 'tickets' || tableName === 'clients' || tableName === 'contacts' || tableName === 'contact_groups' || tableName === 'assets' || tableName === 'project_tasks' || tableName === 'client_contracts'
            ? (mocks.targetExists ? { exists: true } : undefined)
            : undefined,
        insert: (value: unknown) => {
          mocks.writes.push({ table: tableName, operation: 'insert', value, tenant });
          const inserted: any = {
            returning: async () => [{ content_id: 'new-content', block_data: (value as any)?.block_data, version_id: (value as any)?.version_id }],
            then: (resolve: (value: unknown) => unknown) => Promise.resolve([{ content_id: 'new-content' }]).then(resolve),
          };
          return inserted;
        },
        update: (value: unknown) => {
          mocks.writes.push({ table: tableName, operation: 'update', value, tenant });
          return {
            returning: async () => [{ content_id: 'content-1', block_data: (value as any)?.block_data, version_id: (value as any)?.version_id }],
            then: (resolve: (value: number) => unknown) => Promise.resolve(1).then(resolve),
          };
        },
      };
      return query;
    },
  }),
}));

import { createBlockDocument, getBlockContent, updateBlockContent } from './blockContentActions';

const internalUser = { user_id: 'authenticated-user', tenant: 'tenant-a', user_type: 'internal' } as any;
const portalUser = { user_id: 'portal-user', tenant: 'tenant-a', user_type: 'client', clientId: 'client-a' } as any;
const invoke = (action: any, ...args: any[]) => action(...args);

describe('block content action authorization', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.writes.length = 0;
    mocks.contentReads = 0;
    mocks.redactedFields = [];
    mocks.content = { content_id: 'content-1', block_data: '{"secret":"stored-payload"}' };
    mocks.targetExists = true;
    mocks.hasPermission.mockResolvedValue(true);
    mocks.authorizedDocument.mockImplementation(async () => {
      const authorizedDocument: Record<string, unknown> = {
        document_id: 'document-1', tenant: 'tenant-a', content: 'document content',
      };
      for (const field of mocks.redactedFields) delete authorizedDocument[field];
      return authorizedDocument;
    });
    mocks.authorizeAssociation.mockResolvedValue(true);
    mocks.documentAssociationCreateAllowed.mockResolvedValue(true);
  });

  it('denies reads when the document authorizer rejects an internal user', async () => {
    mocks.authorizedDocument.mockResolvedValue(null);

    const result = await invoke(getBlockContent, internalUser, { tenant: 'tenant-a' }, 'document-1');

    expect(result).toMatchObject({ permissionError: expect.any(String) });
    expect(mocks.writes).toHaveLength(0);
  });

  it('returns block content after RBAC and document relationship authorization succeed', async () => {
    const result = await invoke(getBlockContent, internalUser, { tenant: 'tenant-a' }, 'document-1');

    expect(result).toMatchObject({ content_id: 'content-1', block_data: '{"secret":"stored-payload"}' });
    expect(mocks.authorizedDocument).toHaveBeenCalledWith(expect.anything(), 'tenant-a', internalUser, 'document-1', expect.any(Function));
  });

  it('does not read or disclose stored block content when the authorizer redacts content', async () => {
    mocks.redactedFields = ['content'];

    const result = await invoke(getBlockContent, internalUser, { tenant: 'tenant-a' }, 'document-1');

    expect(result).toBeNull();
    expect(mocks.contentReads).toBe(0);
  });

  it('denies portal reads outside the user client boundary', async () => {
    mocks.authorizedDocument.mockResolvedValue(null);

    const result = await invoke(getBlockContent, portalUser, { tenant: 'tenant-a' }, 'other-client-document');

    expect(result).toMatchObject({ permissionError: expect.any(String) });
  });

  it('denies unauthorized updates, including creation of missing block content, without writes', async () => {
    mocks.authorizedDocument.mockResolvedValue(null);
    mocks.content = null;

    const result = await invoke(updateBlockContent, internalUser, { tenant: 'tenant-a' }, 'private-document', {
      block_data: { changed: true }, user_id: 'spoofed-user',
    });

    expect(result).toMatchObject({ permissionError: expect.any(String) });
    expect(mocks.writes).toHaveLength(0);
  });

  it.each([
    ['empty', ''],
    ['nonempty', '{"body":"replacement"}'],
  ])('denies %s replacement when content is redacted and preserves stored content and metadata', async (_label, block_data) => {
    const originalContent = structuredClone(mocks.content);
    mocks.redactedFields = ['content'];

    const result = await invoke(updateBlockContent, internalUser, { tenant: 'tenant-a' }, 'document-1', {
      block_data, user_id: 'spoofed-user',
    });

    expect(result).toMatchObject({ permissionError: expect.any(String) });
    expect(mocks.writes).toHaveLength(0);
    expect(mocks.content).toEqual(originalContent);
  });

  it('does not create a missing block-content row when content is redacted', async () => {
    mocks.content = null;
    mocks.redactedFields = ['content'];

    const result = await invoke(updateBlockContent, internalUser, { tenant: 'tenant-a' }, 'document-1', {
      block_data: { body: 'must not be inserted' }, user_id: 'spoofed-user',
    });

    expect(result).toMatchObject({ permissionError: expect.any(String) });
    expect(mocks.writes).toHaveLength(0);
    expect(mocks.content).toBeNull();
  });

  it('allows editing when the authorizer permits content, including legitimately empty documents', async () => {
    mocks.authorizedDocument.mockResolvedValue({ document_id: 'document-1', content: '' });

    const result = await invoke(updateBlockContent, internalUser, { tenant: 'tenant-a' }, 'document-1', {
      block_data: '', user_id: 'spoofed-user',
    });

    expect(result).toMatchObject({ content_id: 'content-1', block_data: '' });
    expect(mocks.writes).toContainEqual(expect.objectContaining({ table: 'document_block_content', operation: 'update' }));
  });

  it('denies associations the authenticated user cannot read before creating a document or content', async () => {
    mocks.hasPermission.mockImplementation(async (user: any, resource: string, action: string) =>
      (resource === 'document' && action === 'create') || (resource === 'ticket' && action === 'read')
    );

    const result = await invoke(createBlockDocument, internalUser, { tenant: 'tenant-a' }, {
      document_name: 'Forbidden', block_data: { body: 'secret' }, user_id: 'spoofed-user',
      entityId: 'ticket-outside-access', entityType: 'ticket',
    });

    expect(result).toMatchObject({ permissionError: expect.any(String) });
    expect(mocks.writes).toHaveLength(0);
  });

  it('denies a target record rejected by the document relationship authorizer before writes', async () => {
    mocks.authorizeAssociation.mockResolvedValue(false);

    const result = await invoke(createBlockDocument, internalUser, { tenant: 'tenant-a' }, {
      document_name: 'Forbidden association', block_data: {}, user_id: 'authenticated-user',
      entityId: 'ticket-other-client', entityType: 'ticket',
    });

    expect(result).toMatchObject({ permissionError: expect.any(String) });
    expect(mocks.authorizeAssociation).toHaveBeenCalledWith(expect.anything(), 'tenant-a', internalUser, 'ticket-other-client', 'ticket');
    expect(mocks.writes).toHaveLength(0);
  });

  it('creates authorized content for an existing document and attributes the update to the session user', async () => {
    mocks.content = null;

    const result = await invoke(updateBlockContent, internalUser, { tenant: 'tenant-a' }, 'document-1', {
      block_data: { body: 'saved' }, user_id: 'spoofed-user',
    });

    expect(result).toMatchObject({ content_id: 'new-content' });
    expect(mocks.writes).toContainEqual(expect.objectContaining({
      table: 'document_block_content', operation: 'insert', tenant: 'tenant-a',
    }));
    expect(mocks.writes).toContainEqual(expect.objectContaining({
      table: 'documents', operation: 'update', tenant: 'tenant-a',
      value: expect.objectContaining({ edited_by: 'authenticated-user' }),
    }));
  });

  it('creates an authorized association with authenticated creator attribution', async () => {
    const result = await invoke(createBlockDocument, internalUser, { tenant: 'tenant-a' }, {
      document_name: 'Allowed', block_data: { body: 'note' }, user_id: 'authenticated-user',
      entityId: 'ticket-a', entityType: 'ticket',
    });

    expect(result).toMatchObject({ document_id: expect.any(String), content_id: expect.any(String) });
    expect(mocks.writes.find(write => write.table === 'documents')?.value).toMatchObject({
      user_id: 'authenticated-user', created_by: 'authenticated-user', tenant: 'tenant-a',
    });
    expect(mocks.writes.find(write => write.table === 'document_associations')?.value).toMatchObject({
      entity_id: 'ticket-a', entity_type: 'ticket', tenant: 'tenant-a',
    });
  });

  it('creates a group note only after the group and document authorization checks pass', async () => {
    const result = await invoke(createBlockDocument, internalUser, { tenant: 'tenant-a' }, {
      document_name: 'Group notes', block_data: { body: 'note' }, user_id: 'authenticated-user',
      entityId: 'group-1', entityType: 'contact_group',
    });

    expect(result).toMatchObject({ document_id: expect.any(String), content_id: expect.any(String) });
    expect(mocks.assertEntityAssociationAllowed).toHaveBeenCalledWith(
      expect.anything(), 'tenant-a', internalUser, 'contact_group', 'group-1',
    );
    expect(mocks.documentAssociationCreateAllowed).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      tenant: 'tenant-a', targets: [{ entityType: 'contact_group', entityId: 'group-1' }],
    }));
    expect(mocks.writes.find(write => write.table === 'document_associations')?.value).toMatchObject({
      entity_id: 'group-1', entity_type: 'contact_group', tenant: 'tenant-a',
    });
  });

  it('does not create group notes when document association authorization denies the group', async () => {
    mocks.authorizeAssociation.mockResolvedValue(false);
    const result = await invoke(createBlockDocument, internalUser, { tenant: 'tenant-a' }, {
      document_name: 'Forbidden group notes', block_data: {}, user_id: 'authenticated-user',
      entityId: 'group-1', entityType: 'contact_group',
    });

    expect(result).toMatchObject({ permissionError: expect.any(String) });
    expect(mocks.writes).toHaveLength(0);
  });

  it('rejects unresolved tenant association targets without writes', async () => {
    mocks.targetExists = false;

    const result = await invoke(createBlockDocument, internalUser, { tenant: 'tenant-a' }, {
      document_name: 'Unknown target', block_data: {}, user_id: 'spoofed-user',
      entityId: 'missing-ticket', entityType: 'ticket',
    });

    expect(result).toMatchObject({ permissionError: expect.any(String) });
    expect(mocks.writes).toHaveLength(0);
  });

  it('rejects runtime association types outside the supported authorization map', async () => {
    const result = await invoke(createBlockDocument, internalUser, { tenant: 'tenant-a' }, {
      document_name: 'Unsupported association', block_data: {}, user_id: 'spoofed-user',
      entityId: 'opportunity-1', entityType: 'opportunity' as any,
    });

    expect(result).toMatchObject({ permissionError: expect.any(String) });
    expect(mocks.writes).toHaveLength(0);
  });
});
