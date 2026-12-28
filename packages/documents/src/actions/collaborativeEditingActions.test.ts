import { beforeEach, describe, expect, it, vi } from 'vitest';

const persistCollabSnapshot = vi.fn(async () => ({ success: true }));
const yXmlFragmentToProsemirrorJSON = vi.fn(() => ({ type: 'doc', content: [] as unknown[] }));
let userType = 'internal';
const hasPermission = vi.fn(async () => true);
const authorizedDocument = vi.fn(async (): Promise<any> => ({ document_id: 'doc-1', content: '' }));

let fragmentLength = 0;
const connectionDestroy = vi.fn();

vi.mock('@alga-psa/auth', () => ({
  hasPermission,
  withAuth:
    (fn: (user: unknown, ctx: unknown, ...args: any[]) => unknown) =>
    (...args: any[]) =>
      fn({ user_id: 'user-1', user_type: userType }, { tenant: 'tenant-abc' }, ...args),
}));

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: {} }),
  withTransaction: async (_knex: unknown, callback: (trx: unknown) => unknown) => callback({}),
}));
vi.mock('./documentActions', () => ({ getAuthorizedDocumentById: authorizedDocument }));
vi.mock('@shared/lib/documentAuthorization', () => ({
  isDocumentFieldRedacted: (document: object, field: string) => !Object.prototype.hasOwnProperty.call(document, field),
}));
vi.mock('@shared/lib/documentRoomToken', () => ({
  DOCUMENT_ROOM_TOKEN_TTL_SECONDS: 300,
  signDocumentRoomToken: () => 'signed-room-token',
}));

vi.mock('@alga-psa/ui/editor', () => ({
  createYjsProvider: vi.fn(() => ({
    provider: { synced: true, on: vi.fn(), off: vi.fn() },
    ydoc: { getXmlFragment: vi.fn(() => ({ length: fragmentLength })) },
    destroy: connectionDestroy,
  })),
}));

vi.mock('y-prosemirror', () => ({
  yXmlFragmentToProsemirrorJSON: (...args: any[]) => yXmlFragmentToProsemirrorJSON(...(args as [])),
}));

vi.mock('../lib/collabPersistence', () => ({
  persistCollabSnapshot: (...args: any[]) => persistCollabSnapshot(...(args as [])),
}));

const importAction = async () =>
  (await import('./collaborativeEditingActions')).syncCollabSnapshot as unknown as (
    documentId: string
  ) => Promise<{ success: boolean; message?: string }>;

describe('syncCollabSnapshot', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    persistCollabSnapshot.mockResolvedValue({ success: true });
    hasPermission.mockResolvedValue(true);
    authorizedDocument.mockResolvedValue({ document_id: 'doc-1', content: '' });
  });

  it('refuses to persist an empty room over stored content', async () => {
    fragmentLength = 0;
    const syncCollabSnapshot = await importAction();

    const result = await syncCollabSnapshot('doc-1');

    // The room can be empty because it was never seeded from the database or
    // was evicted; persisting it would wipe block_data (the KB article, images
    // and all). The caller falls back to the browser's editor JSON instead.
    expect(persistCollabSnapshot).not.toHaveBeenCalled();
    expect(result.success).toBe(false);
    expect(connectionDestroy).toHaveBeenCalledTimes(1);
  });

  it('persists the snapshot when the room has content', async () => {
    fragmentLength = 3;
    const doc = { type: 'doc', content: [{ type: 'image', attrs: { src: '/api/documents/view/f1' } }] };
    yXmlFragmentToProsemirrorJSON.mockReturnValueOnce(doc as any);
    const syncCollabSnapshot = await importAction();

    const result = await syncCollabSnapshot('doc-1');

    expect(persistCollabSnapshot).toHaveBeenCalledWith('tenant-abc', 'doc-1', doc, 'signed-room-token');
    expect(result.success).toBe(true);
    expect(connectionDestroy).toHaveBeenCalledTimes(1);
  });

  it('does not persist a snapshot when the authorized projection redacts content', async () => {
    fragmentLength = 3;
    authorizedDocument.mockResolvedValue({ document_id: 'doc-1' });
    const syncCollabSnapshot = await importAction();

    const result = await syncCollabSnapshot('doc-1');

    expect(result).toMatchObject({ success: false, message: expect.stringContaining('Permission denied') });
    expect(persistCollabSnapshot).not.toHaveBeenCalled();
    expect(connectionDestroy).not.toHaveBeenCalled();
  });
});

describe('getDocumentRoomToken', () => {
  it('requires document update access and explicit client visibility for portal users', async () => {
    const { getDocumentRoomToken } = await import('./collaborativeEditingActions');
    const documentId = '00000000-0000-4000-8000-000000000009';
    hasPermission.mockResolvedValue(true);
    authorizedDocument.mockResolvedValueOnce(null);
    expect(await getDocumentRoomToken(documentId)).toHaveProperty('permissionError');
    userType = 'client';
    try {
      authorizedDocument.mockResolvedValueOnce({ document_id: documentId, content: '', is_client_visible: false });
      expect(await getDocumentRoomToken(documentId)).toHaveProperty('permissionError');
      authorizedDocument.mockResolvedValueOnce({ document_id: documentId, content: '', is_client_visible: true });
      expect(await getDocumentRoomToken(documentId)).toMatchObject({ token: 'signed-room-token' });
      expect(authorizedDocument).toHaveBeenLastCalledWith(expect.anything(), 'tenant-abc', expect.anything(), documentId, 'update');
    } finally {
      userType = 'internal';
    }
  });
});
