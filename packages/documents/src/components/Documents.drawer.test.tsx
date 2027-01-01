/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import Documents from './Documents.tsx';
import { syncCollabSnapshot } from '../actions/collaborativeEditingActions';
import { updateBlockContent, createBlockDocument } from '../actions/documentBlockContentActions';
import { getDocumentsByFolder, updateDocument } from '../actions/documentActions';

/** Documents open for reading; the editor starts from the Edit button. */
const openForEditing = async () => {
  fireEvent.click(screen.getByTestId('doc-card'));
  // Promises only, so it also works under fake timers.
  await act(async () => {});
  expect(screen.queryByTestId('collab-editor')).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
  await act(async () => {});
};

const mockRefresh = vi.fn();
const mockReplace = vi.fn();
let mockSearchParams = new URLSearchParams();
let mockRealStorageCards = false;
const mockTranslations: Record<string, string> = {};
const mockFolderTreeView = vi.fn((props: { selectedFolder: string | null; entityId?: string; entityType?: string }) => (
  <div
    data-testid="folder-tree-view"
    data-selected-folder={props.selectedFolder ?? ''}
    data-entity-id={props.entityId ?? ''}
    data-entity-type={props.entityType ?? ''}
  />
));

// DocumentCredentialsSection reaches useFeatureFlag, which calls useSession.
// The drawer is rendered bare here, with no SessionProvider above it.
vi.mock('next-auth/react', () => ({
  useSession: () => ({ data: null, status: 'unauthenticated' }),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({
    refresh: mockRefresh,
    replace: mockReplace,
  }),
  useSearchParams: () => mockSearchParams,
}));

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useFormatters: () => ({ formatDate: String, formatNumber: String }),
  useTranslation: () => ({
    t: (_key: string, options?: Record<string, any> | string) =>
      mockTranslations[_key] ?? (typeof options === 'string' ? options : (options?.defaultValue ?? _key)),
  }),
}));

vi.mock('@alga-psa/user-composition/hooks', () => ({
  useUserPreference: () => ({ value: 'grid', setValue: vi.fn() }),
}));

vi.mock('@alga-psa/users/actions', () => ({
  getCurrentUser: vi.fn().mockResolvedValue({
    user_id: 'user-1',
    first_name: 'Test',
    last_name: 'User',
    tenant: 'tenant-1',
    email: 'test@example.com',
  }),
  searchUsersForMentions: vi.fn(),
}));

vi.mock('../actions/documentActions', () => ({
  getDocument: vi.fn(),
  getDocumentThumbnailUrl: vi.fn(),
  getDocumentsByEntity: vi.fn(),
  getDocumentsByFolder: vi.fn(),
  moveDocumentsToFolder: vi.fn(),
  createFolder: vi.fn(),
  deleteDocument: vi.fn(),
  removeDocumentAssociations: vi.fn(),
  toggleDocumentVisibility: vi.fn(),
  updateDocument: vi.fn(),
  ensureEntityFolders: vi.fn().mockResolvedValue({ success: true }),
  getDocumentPreview: vi.fn().mockResolvedValue(null),
}));

vi.mock('../actions/documentBlockContentActions', () => ({
  getBlockContent: vi.fn(),
  updateBlockContent: vi.fn(),
  createBlockDocument: vi.fn().mockResolvedValue({ document_id: 'doc-1', content_id: 'content-1' }),
}));

vi.mock('../actions/documentPermissionActions', () => ({
  getDocumentPermissions: vi.fn().mockResolvedValue({ canEdit: true }),
}));

vi.mock('../actions/collaborativeEditingActions', () => ({
  syncCollabSnapshot: vi.fn().mockResolvedValue({ success: true }),
}));

vi.mock('./DocumentStorageCard', async () => {
  const { default: RealStorageCard } = await vi.importActual<typeof import('./DocumentStorageCard')>('./DocumentStorageCard.tsx');
  return { default: (props: any) => mockRealStorageCards ? <RealStorageCard {...props} /> : (
    <button data-testid="doc-card" onClick={props.onClick}>
      Doc
    </button>
  ) };
});

vi.mock('./DocumentUpload', () => ({ default: () => null }));
vi.mock('./DocumentSelector', () => ({ default: () => null }));
vi.mock('./FolderTreeView', () => ({
  default: (props: { selectedFolder: string | null; entityId?: string; entityType?: string }) => mockFolderTreeView(props),
}));
vi.mock('./FolderManager', () => ({ default: () => null }));
vi.mock('./FolderSelectorModal', () => ({
  default: ({ isOpen, onSelectFolder }: { isOpen: boolean; onSelectFolder: (folderPath: string | null) => void }) =>
    isOpen ? <button onClick={() => onSelectFolder(null)}>Confirm folder</button> : null,
}));
vi.mock('./DocumentsPagination', () => ({ default: () => null }));
vi.mock('./DocumentListView', () => ({ default: () => null }));
vi.mock('./DocumentsPageSkeleton', () => ({ DocumentsGridSkeleton: () => null }));

let mockCollabStatus: string | null = 'connected';
let mockFallbackUnsaved = false;
let mockFallbackContent: Record<string, any> | null = null;
// Both editors report false when the stored body could not be loaded in full.
let mockLoadedCleanly = true;
// The live document as the collaborative editor's handle reports it.
const mockCollab = {
  synced: true,
  unsaved: false,
  syncResult: true,
  json: { type: 'doc', content: [] } as Record<string, unknown>,
  waitForSync: vi.fn(),
  emit: (_status: string) => {},
};

vi.mock('./CollaborativeEditor', () => ({
  CollaborativeEditor: (props: { onConnectionStatusChange?: (status: string) => void; editorRef?: { current: unknown } }) => {
    React.useEffect(() => {
      if (props.editorRef) {
        props.editorRef.current = {
          getJSON: () => (mockLoadedCleanly ? mockCollab.json : null),
          loadedCleanly: () => mockLoadedCleanly,
          // A room that never reported a connection cannot have synced.
          hasSynced: () => mockCollabStatus !== null && mockCollab.synced,
          hasUnsavedEdits: () => mockCollab.unsaved,
          waitForSync: mockCollab.waitForSync,
        };
      }
      mockCollab.emit = (status) => props.onConnectionStatusChange?.(status);
      if (mockCollabStatus) {
        props.onConnectionStatusChange?.(mockCollabStatus);
      }
    }, [props.onConnectionStatusChange]);
    return <div data-testid="collab-editor" />;
  },
}));

vi.mock('./DocumentEditor', () => ({
  DocumentEditor: ({
    onUnsavedChangesChange,
    onContentChange,
    controllerRef,
  }: {
    controllerRef?: { current: unknown };
    onUnsavedChangesChange?: (hasChanges: boolean) => void;
    onContentChange?: (content: Record<string, any> | null) => void;
  }) => {
    React.useEffect(() => {
      if (controllerRef) controllerRef.current = { loadedCleanly: () => mockLoadedCleanly };
      onUnsavedChangesChange?.(mockFallbackUnsaved);
      if (mockFallbackContent) {
        onContentChange?.(mockFallbackContent);
      }
    }, [onUnsavedChangesChange, onContentChange]);
    return <div data-testid="fallback-editor" />;
  },
}));

vi.mock('./DocumentViewer', () => ({
  DocumentViewer: () => <div data-testid="viewer" />,
}));

vi.mock('@alga-psa/ui/components/Drawer', () => ({
  default: ({ isOpen, children }: { isOpen: boolean; children: React.ReactNode }) =>
    isOpen ? <div data-testid="drawer">{children}</div> : null,
  DrawerHeader: ({ title, back, media, badges, actions }: any) => <div>{back}{media}{title}{badges}{actions}</div>,
  DrawerFooter: ({ children }: any) => <div>{children}</div>,
}));

vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: ({ children, ...props }: any) => <button {...props}>{children}</button>,
}));

vi.mock('@alga-psa/ui/components/Input', () => ({
  Input: (props: any) => <input {...props} />,
}));

vi.mock('@alga-psa/ui/components/Alert', () => ({
  Alert: ({ children, ...props }: { children: React.ReactNode; [key: string]: unknown }) => <div role="alert" {...props}>{children}</div>,
  AlertDescription: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock('@alga-psa/ui/components/ConfirmationDialog', () => ({
  ConfirmationDialog: ({ isOpen, title }: { isOpen: boolean; title: string }) =>
    isOpen ? <div data-testid="confirmation-dialog">{title}</div> : null,
}));

vi.mock('@alga-psa/ui/ui-reflection/ReflectionContainer', () => ({
  ReflectionContainer: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock('@alga-psa/ui/components/Spinner', () => ({
  default: () => <div>Loading...</div>,
}));

vi.mock('@alga-psa/ui/components/ViewSwitcher', () => ({
  default: () => null,
}));

vi.mock('react-hot-toast', () => ({
  default: {
    success: vi.fn(),
    error: vi.fn(),
  },
}));

describe('Documents drawer', () => {
  beforeAll(() => {
    if (!window.IntersectionObserver) {
      window.IntersectionObserver = class {
        observe = vi.fn();
        unobserve = vi.fn();
        disconnect = vi.fn();
      } as unknown as typeof IntersectionObserver;
    }
    if (!window.matchMedia) {
      window.matchMedia = ((query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })) as unknown as typeof window.matchMedia;
    }
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mockRealStorageCards = false;
    mockCollabStatus = 'connected';
    mockFallbackUnsaved = false;
    mockFallbackContent = null;
    Object.assign(mockCollab, { synced: true, unsaved: false, syncResult: true, json: { type: 'doc', content: [] } });
    mockCollab.waitForSync.mockImplementation(async () => mockCollab.syncResult);
    vi.mocked(syncCollabSnapshot).mockReset().mockResolvedValue({ success: true });
    mockSearchParams = new URLSearchParams();
    (getDocumentsByFolder as unknown as { mockResolvedValue: (value: unknown) => void }).mockResolvedValue({
      documents: [],
      total: 0,
    });
  });

  it('refreshes the rendered badge and toggle for same-ID claim, edit and visibility changes', async () => {
    mockRealStorageCards = true;
    const document = {
      document_id: 'same-id', document_name: 'attachment.pdf', file_id: 'file-1',
      tenant: 'tenant-1', type_id: null, user_id: 'user-1', created_by: 'user-1',
      order_number: 0, is_client_visible: true, comment_attachment_is_public: false,
    };
    const props = { id: 'documents', gridColumns: 3, userId: 'user-1', entityId: 'ticket-1', entityType: 'ticket' as const };
    const { rerender } = render(<Documents {...props} documents={[document]} />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Hidden from clients' })).toBeDisabled());
    expect(screen.getByText('Internal')).toBeInTheDocument();

    const claimed = { ...document, comment_attachment_is_public: true };
    rerender(<Documents {...props} documents={[claimed]} />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Visible to clients' })).toBeEnabled());
    expect(screen.getByText('Client visible')).toBeInTheDocument();

    rerender(<Documents {...props} documents={[{ ...claimed, is_client_visible: false }]} />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Hidden from clients' })).toBeEnabled());
    expect(screen.getByText('Internal')).toBeInTheDocument();

    rerender(<Documents {...props} documents={[document]} searchTermFromParent="attachment" />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Hidden from clients' })).toBeDisabled());
    expect(screen.queryByText('Client visible')).not.toBeInTheDocument();
    rerender(<Documents {...props} documents={[{ ...claimed, document_name: 'renamed.pdf' }]} searchTermFromParent="attachment" />);
    await waitFor(() => expect(screen.queryByText('attachment.pdf')).not.toBeInTheDocument());
    expect(screen.queryByRole('button', { name: 'Visible to clients' })).not.toBeInTheDocument();
  });

  // The folder sidebar is folder-mode only (main Documents page); entity
  // drawers (contract/ticket/asset documents) render the flat document list.
  it('does not render the folder sidebar in entity mode', async () => {
    render(
      <Documents
        id="documents"
        documents={[
          {
            document_id: 'doc-1',
            document_name: 'Runbook',
            type_id: null,
            user_id: 'user-1',
            order_number: 0,
            created_by: 'user-1',
            type_name: 'text/plain',
            tenant: 'tenant-1',
          },
        ]}
        gridColumns={3}
        userId="user-1"
        entityId="entity-1"
        entityType="asset"
        isLoading={false}
      />
    );

    expect(screen.getByTestId('doc-card')).toBeInTheDocument();
    expect(screen.queryByTestId('folder-tree-view')).not.toBeInTheDocument();
    expect(mockFolderTreeView).not.toHaveBeenCalled();
  });

  it('changes an open single-document viewer without reporting a close until dismissal', async () => {
    const image = { document_id: 'image', document_name: 'image.jpg', file_id: 'file', mime_type: 'image/jpeg' } as any;
    const note = { document_id: 'note', document_name: 'Note', type_name: 'text/plain' } as any;
    const onDocumentClosed = vi.fn();
    const props = { id: 'documents', documents: [], userId: 'user-1', drawerOnly: true, onDocumentClosed };
    const { rerender } = render(<Documents {...props} documentToOpen={image} />);
    expect(await screen.findByAltText('image.jpg')).toBeInTheDocument();
    rerender(<Documents {...props} documentToOpen={note} />);
    expect(await screen.findByTestId('viewer')).toBeInTheDocument();
    expect(screen.queryByAltText('image.jpg')).not.toBeInTheDocument();
    expect(onDocumentClosed).not.toHaveBeenCalled();
    rerender(<Documents {...props} documentToOpen={image} />);
    expect(await screen.findByAltText('image.jpg')).toBeInTheDocument();
    expect(screen.queryByTestId('viewer')).not.toBeInTheDocument();
    expect(onDocumentClosed).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Close preview' }));
    await waitFor(() => expect(onDocumentClosed).toHaveBeenCalledTimes(1));
  });

  it('opens the reading view directly in drawer-only mode and reports closing', async () => {
    const document = {
      document_id: 'doc-1', document_name: 'Runbook', type_id: null,
      user_id: 'user-1', order_number: 0, created_by: 'user-1',
      type_name: 'text/plain', tenant: 'tenant-1',
    };
    const onDocumentClosed = vi.fn();
    render(<Documents id="documents" documents={[document]} userId="user-1"
      entityId="ticket-1" entityType="ticket" drawerOnly documentToOpen={document}
      onDocumentClosed={onDocumentClosed} />);
    expect(await screen.findByTestId('viewer')).toBeInTheDocument();
    expect(screen.queryByTestId('collab-editor')).not.toBeInTheDocument();
    expect(screen.getByText('View document')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Runbook' })).toBeInTheDocument();
    expect(screen.getByText('PDF')).toBeInTheDocument();
    expect(screen.getByText('Markdown')).toBeInTheDocument();
    expect(screen.getByText('Print')).toBeInTheDocument();
    expect(screen.queryByText('Save changes')).not.toBeInTheDocument();
    expect(screen.queryByText('Cancel')).not.toBeInTheDocument();
    expect(screen.queryByTestId('doc-card')).not.toBeInTheDocument();
    expect(onDocumentClosed).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(onDocumentClosed).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('drawer')).not.toBeInTheDocument();
  });

  it('opens CollaborativeEditor when editing an in-app document', async () => {
    render(
      <Documents
        id="documents"
        documents={[
          {
            document_id: 'doc-1',
            document_name: 'Runbook',
            type_id: null,
            user_id: 'user-1',
            order_number: 0,
            created_by: 'user-1',
            type_name: 'text/plain',
            tenant: 'tenant-1',
          },
        ]}
        gridColumns={3}
        userId="user-1"
        entityId="entity-1"
        entityType="asset"
        isLoading={false}
      />
    );

    await openForEditing();

    await waitFor(() => {
      expect(screen.getByTestId('collab-editor')).toBeInTheDocument();
    });
  });

  it('triggers syncCollabSnapshot when saving in collaborative mode', async () => {
    render(
      <Documents
        id="documents"
        documents={[
          {
            document_id: 'doc-1',
            document_name: 'Runbook',
            type_id: null,
            user_id: 'user-1',
            order_number: 0,
            created_by: 'user-1',
            type_name: 'text/plain',
            tenant: 'tenant-1',
          },
        ]}
        gridColumns={3}
        userId="user-1"
        entityId="entity-1"
        entityType="asset"
        isLoading={false}
      />
    );

    await openForEditing();

    await waitFor(() => {
      expect(screen.getByTestId('collab-editor')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));

    await waitFor(() => {
      expect(syncCollabSnapshot).toHaveBeenCalledWith('doc-1');
    });
    expect(await screen.findByTestId('viewer')).toBeInTheDocument();
    expect(screen.queryByTestId('collab-editor')).not.toBeInTheDocument();
  });

  it('does not snapshot when closing the drawer', async () => {
    render(
      <Documents
        id="documents"
        documents={[
          {
            document_id: 'doc-1',
            document_name: 'Runbook',
            type_id: null,
            user_id: 'user-1',
            order_number: 0,
            created_by: 'user-1',
            type_name: 'text/plain',
            tenant: 'tenant-1',
          },
        ]}
        gridColumns={3}
        userId="user-1"
        entityId="entity-1"
        entityType="asset"
        isLoading={false}
      />
    );

    await openForEditing();

    await waitFor(() => {
      expect(screen.getByTestId('collab-editor')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    // Closing must NOT snapshot: the close unmounts CollaborativeEditor and
    // disconnects from Hocuspocus, so a server-side snapshot would race the
    // disconnect, read an empty room, and overwrite saved content. Content is
    // persisted explicitly via Save (covered above).
    await waitFor(() => {
      expect(screen.queryByTestId('collab-editor')).not.toBeInTheDocument();
    });
    expect(syncCollabSnapshot).not.toHaveBeenCalled();
  });

  it('falls back to the single-user editor when collab is unreachable', async () => {
    mockCollabStatus = null;
    vi.useFakeTimers();

    render(
      <Documents
        id="documents"
        documents={[
          {
            document_id: 'doc-1',
            document_name: 'Runbook',
            type_id: null,
            user_id: 'user-1',
            order_number: 0,
            created_by: 'user-1',
            type_name: 'text/plain',
            tenant: 'tenant-1',
          },
        ]}
        gridColumns={3}
        userId="user-1"
        entityId="entity-1"
        entityType="asset"
        isLoading={false}
      />
    );

    await openForEditing();

    await act(async () => {
      await Promise.resolve();
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });

    expect(screen.getByTestId('fallback-editor')).toBeInTheDocument();

    vi.useRealTimers();
  });

  it('allows editing and saving in fallback mode', async () => {
    mockCollabStatus = null;
    mockFallbackUnsaved = true;
    mockFallbackContent = { type: 'doc', content: [{ type: 'paragraph' }] };
    vi.useFakeTimers();

    render(
      <Documents
        id="documents"
        documents={[
          {
            document_id: 'doc-1',
            document_name: 'Runbook',
            type_id: null,
            user_id: 'user-1',
            order_number: 0,
            created_by: 'user-1',
            type_name: 'text/plain',
            tenant: 'tenant-1',
          },
        ]}
        gridColumns={3}
        userId="user-1"
        entityId="entity-1"
        entityType="asset"
        isLoading={false}
      />
    );

    await openForEditing();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });

    expect(screen.getByTestId('fallback-editor')).toBeInTheDocument();

    await act(async () => {
      await Promise.resolve();
    });

    fireEvent.change(screen.getByDisplayValue('Runbook'), { target: { value: 'Renamed' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));

    await act(async () => {
      await Promise.resolve();
    });

    expect(updateBlockContent).toHaveBeenCalledWith('doc-1', expect.objectContaining({
      block_data: JSON.stringify(mockFallbackContent),
    }));

    expect(updateDocument).toHaveBeenCalledExactlyOnceWith('doc-1', { document_name: 'Renamed' });
    expect(vi.mocked(updateBlockContent).mock.invocationCallOrder[0])
      .toBeLessThan(vi.mocked(updateDocument).mock.invocationCallOrder[0]);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(screen.getByRole('heading', { name: 'Renamed' })).toBeInTheDocument();
    expect(screen.queryByTestId('fallback-editor')).not.toBeInTheDocument();

    vi.useRealTimers();
  });

  it('surfaces a denied block-content save and does not complete the drawer save', async () => {
    mockCollabStatus = null;
    mockFallbackUnsaved = true;
    mockFallbackContent = { type: 'doc', content: [{ type: 'paragraph' }] };
    (updateBlockContent as unknown as { mockResolvedValueOnce: (value: unknown) => void })
      .mockResolvedValueOnce({ permissionError: 'Permission denied: Cannot update redacted document content' });
    vi.useFakeTimers();

    render(
      <Documents
        id="documents"
        documents={[{
          document_id: 'doc-1', document_name: 'Runbook', type_id: null, user_id: 'user-1',
          order_number: 0, created_by: 'user-1', type_name: 'text/plain', tenant: 'tenant-1',
        }]}
        gridColumns={3} userId="user-1" entityId="entity-1" entityType="asset" isLoading={false}
      />
    );

    await openForEditing();
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    fireEvent.change(screen.getByDisplayValue('Runbook'), { target: { value: 'Renamed' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await act(async () => { await Promise.resolve(); });

    expect(screen.getByText('Permission denied: Cannot update redacted document content')).toBeInTheDocument();
    expect(syncCollabSnapshot).not.toHaveBeenCalled();
    expect(mockRefresh).not.toHaveBeenCalled();
    expect(updateDocument).not.toHaveBeenCalled();
    expect(screen.getByTestId('fallback-editor')).toBeInTheDocument();

    vi.useRealTimers();
  });

  it.each(['collaborative', 'fallback'])('%s mode: a rename leaves a body that could not be loaded alone', async (mode) => {
    mockLoadedCleanly = false;
    mockCollabStatus = mode === 'fallback' ? null : 'connected';
    vi.mocked(syncCollabSnapshot).mockResolvedValueOnce({ success: false, message: 'room is empty' });
    vi.useFakeTimers();
    try {
      render(
        <Documents
          id="documents"
          documents={[{
            document_id: 'doc-1', document_name: 'Runbook', type_id: null, user_id: 'user-1',
            order_number: 0, created_by: 'user-1', type_name: 'text/plain', tenant: 'tenant-1',
          }]}
          gridColumns={3} userId="user-1" entityId="entity-1" entityType="asset" isLoading={false}
        />
      );
      await openForEditing();
      await act(async () => { await vi.advanceTimersByTimeAsync(mode === 'fallback' ? 3000 : 0); });
      expect(screen.getByTestId(mode === 'fallback' ? 'fallback-editor' : 'collab-editor')).toBeInTheDocument();
      fireEvent.change(screen.getByDisplayValue('Runbook'), { target: { value: 'Renamed' } });
      fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });

      expect(updateBlockContent).not.toHaveBeenCalled();
      expect(updateDocument).toHaveBeenCalledExactlyOnceWith('doc-1', { document_name: 'Renamed' });
    } finally {
      mockLoadedCleanly = true;
      vi.mocked(syncCollabSnapshot).mockReset().mockResolvedValue({ success: true });
      vi.useRealTimers();
    }
  });

  it('shows offline status indicator in fallback mode', async () => {
    mockCollabStatus = null;
    vi.useFakeTimers();

    render(
      <Documents
        id="documents"
        documents={[
          {
            document_id: 'doc-1',
            document_name: 'Runbook',
            type_id: null,
            user_id: 'user-1',
            order_number: 0,
            created_by: 'user-1',
            type_name: 'text/plain',
            tenant: 'tenant-1',
          },
        ]}
        gridColumns={3}
        userId="user-1"
        entityId="entity-1"
        entityType="asset"
        isLoading={false}
      />
    );

    await openForEditing();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });

    expect(screen.getByText('Offline — manual save mode')).toBeInTheDocument();

    vi.useRealTimers();
  });

  it('creates a new document and opens the collab editor', async () => {
    mockSearchParams = new URLSearchParams('folder=Root');

    render(
      <Documents
        id="documents"
        documents={[]}
        gridColumns={3}
        userId="user-1"
        isLoading={false}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: 'Add document' }));

    await waitFor(() => {
      expect(createBlockDocument).toHaveBeenCalled();
      expect(screen.getByTestId('collab-editor')).toBeInTheDocument();
    });
  });

  it('stores a blank name as "Untitled Document" when the placeholder is translated', async () => {
    mockTranslations['documents.untitledDocument'] = 'Unbenanntes Dokument';
    mockSearchParams = new URLSearchParams('folder=Root');
    vi.mocked(createBlockDocument).mockClear();
    vi.mocked(updateDocument).mockClear();

    try {
      render(
        <Documents id="documents" documents={[]} gridColumns={3} userId="user-1" isLoading={false} />
      );
      fireEvent.click(screen.getByRole('button', { name: 'Add document' }));

      expect(await screen.findByPlaceholderText('Unbenanntes Dokument')).toHaveValue('');
      expect(createBlockDocument).toHaveBeenCalledWith(expect.objectContaining({ document_name: 'Untitled Document' }));

      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      expect(await screen.findByRole('heading', { name: 'Untitled Document' })).toBeInTheDocument();
      // Saving renames only when the name differs from the stored one.
      expect(updateDocument).not.toHaveBeenCalled();
    } finally {
      delete mockTranslations['documents.untitledDocument'];
    }
  });

  it('announces a creation denial in the parent interface while keeping the editor closed', async () => {
    (createBlockDocument as unknown as { mockResolvedValueOnce: (value: unknown) => void }).mockResolvedValueOnce({
      permissionError: 'Permission denied: Cannot associate documents',
    });

    render(
      <Documents
        id="documents"
        documents={[]}
        gridColumns={3}
        userId="user-1"
        entityId="client-1"
        entityType="client"
        isLoading={false}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: 'Add document' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm folder' }));

    const denial = await screen.findByRole('alert');
    expect(denial).toHaveTextContent('Permission denied: Cannot associate documents');
    expect(screen.queryByTestId('drawer')).not.toBeInTheDocument();
    expect(screen.queryByTestId('collab-editor')).not.toBeInTheDocument();
  });

  it('renders read-only viewer when document is not editable', async () => {
    render(
      <Documents
        id="documents"
        documents={[
          {
            document_id: 'doc-2',
            document_name: 'Policy',
            type_id: null,
            user_id: 'user-1',
            order_number: 0,
            created_by: 'user-1',
            type_name: 'application/pdf',
            tenant: 'tenant-1',
          },
        ]}
        gridColumns={3}
        userId="user-1"
        entityId="entity-1"
        entityType="asset"
        isLoading={false}
      />
    );

    fireEvent.click(screen.getByTestId('doc-card'));

    await waitFor(() => {
      expect(screen.getByTestId('viewer')).toBeInTheDocument();
    });
  });

  it('allows editing the document name in the drawer header', async () => {
    render(
      <Documents
        id="documents"
        documents={[
          {
            document_id: 'doc-3',
            document_name: 'Runbook',
            type_id: null,
            user_id: 'user-1',
            order_number: 0,
            created_by: 'user-1',
            type_name: 'text/plain',
            tenant: 'tenant-1',
          },
        ]}
        gridColumns={3}
        userId="user-1"
        entityId="entity-1"
        entityType="asset"
        isLoading={false}
      />
    );

    await openForEditing();

    const nameInput = await screen.findByPlaceholderText('Untitled document');
    fireEvent.change(nameInput, { target: { value: 'Updated Name' } });

    expect(nameInput).toHaveValue('Updated Name');
  });

  it('shows unsaved changes warning when closing in fallback mode', async () => {
    mockCollabStatus = null;
    mockFallbackUnsaved = true;
    vi.useFakeTimers();

    render(
      <Documents
        id="documents"
        documents={[
          {
            document_id: 'doc-4',
            document_name: 'Runbook',
            type_id: null,
            user_id: 'user-1',
            order_number: 0,
            created_by: 'user-1',
            type_name: 'text/plain',
            tenant: 'tenant-1',
          },
        ]}
        gridColumns={3}
        userId="user-1"
        entityId="entity-1"
        entityType="asset"
        isLoading={false}
      />
    );

    await openForEditing();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    expect(screen.getByTestId('confirmation-dialog')).toHaveTextContent('Unsaved changes');

    vi.useRealTimers();
  });

  describe('when the live connection is lost (alga-2027-0003953)', () => {
    const notSynced = 'Your latest changes are not saved yet. Try again once the connection is restored.';
    const typed = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'typed offline' }] }] };
    const emit = (status: string) => act(async () => mockCollab.emit(status));
    const click = (name: string) => act(async () => { fireEvent.click(screen.getByRole('button', { name })); });
    const rename = () => fireEvent.change(screen.getByDisplayValue('Runbook'), { target: { value: 'Renamed' } });
    const openExisting = async () => {
      render(
        <Documents
          id="documents"
          documents={[{
            document_id: 'doc-1', document_name: 'Runbook', type_id: null, user_id: 'user-1',
            order_number: 0, created_by: 'user-1', type_name: 'text/plain', tenant: 'tenant-1',
          }]}
          gridColumns={3} userId="user-1" entityId="entity-1" entityType="asset" isLoading={false}
        />
      );
      await openForEditing();
      // The connection as the real provider reports it, after the drawer has set up.
      await emit('connected');
    };

    afterEach(() => {
      mockLoadedCleanly = true;
      vi.useRealTimers();
    });

    it('Save with text that cannot reach the server keeps the drawer open and writes nothing', async () => {
      await openExisting();
      Object.assign(mockCollab, { unsaved: true, syncResult: false, json: typed });
      await emit('disconnected');
      rename();
      await click('Save changes');

      expect(screen.getByText(notSynced)).toBeInTheDocument();
      expect(screen.getByTestId('collab-editor')).toBeInTheDocument();
      expect(mockCollab.waitForSync).toHaveBeenCalledWith(5_000);
      expect(syncCollabSnapshot).not.toHaveBeenCalled();
      expect(updateBlockContent).not.toHaveBeenCalled();
      expect(updateDocument).not.toHaveBeenCalled();

      mockCollab.syncResult = true;
      await emit('connected');
      await click('Save changes');
      expect(syncCollabSnapshot).toHaveBeenCalledWith('doc-1');
      expect(updateDocument).toHaveBeenCalledExactlyOnceWith('doc-1', { document_name: 'Renamed' });
      expect(screen.queryByTestId('collab-editor')).not.toBeInTheDocument();
    });

    it('a document that never synced is not written over', async () => {
      mockCollabStatus = null;
      mockCollab.synced = false;
      vi.mocked(syncCollabSnapshot).mockResolvedValue({ success: false, message: 'room is empty' });
      render(
        <Documents
          id="documents"
          documents={[{
            document_id: 'doc-1', document_name: 'Runbook', type_id: null, user_id: 'user-1',
            order_number: 0, created_by: 'user-1', type_name: 'text/plain', tenant: 'tenant-1',
          }]}
          gridColumns={3} userId="user-1" entityId="entity-1" entityType="asset" isLoading={false}
        />
      );
      await openForEditing();
      rename();
      await click('Save changes');

      expect(screen.getByText(notSynced)).toBeInTheDocument();
      expect(updateBlockContent).not.toHaveBeenCalled();
      expect(updateDocument).not.toHaveBeenCalled();
    });

    it('a body that could not be loaded and never synced still lets the name be saved', async () => {
      mockLoadedCleanly = false;
      mockCollab.synced = false;
      vi.mocked(syncCollabSnapshot).mockResolvedValue({ success: false, message: 'room is empty' });
      await openExisting();
      rename();
      await click('Save changes');

      expect(updateBlockContent).not.toHaveBeenCalled();
      expect(updateDocument).toHaveBeenCalledExactlyOnceWith('doc-1', { document_name: 'Renamed' });
    });

    it('a new document that never synced is saved from the editor, as its stored body is still empty', async () => {
      mockCollabStatus = null;
      Object.assign(mockCollab, { synced: false, unsaved: true, syncResult: false, json: typed });
      vi.mocked(syncCollabSnapshot).mockResolvedValue({ success: false, message: 'room is empty' });
      mockSearchParams = new URLSearchParams('folder=Root');
      render(<Documents id="documents" documents={[]} gridColumns={3} userId="user-1" isLoading={false} />);
      await click('Add document');
      await screen.findByTestId('collab-editor');
      await click('Save');

      expect(updateBlockContent).toHaveBeenCalledWith('doc-1', {
        block_data: JSON.stringify(typed),
        user_id: 'user-1',
      });
    });

    it('a failed snapshot while disconnected with no edits saves only the name', async () => {
      vi.mocked(syncCollabSnapshot).mockResolvedValue({ success: false, message: 'Snapshot sync failed.' });
      await openExisting();
      await emit('disconnected');
      rename();
      await click('Save changes');

      expect(updateBlockContent).not.toHaveBeenCalled();
      expect(updateDocument).toHaveBeenCalledExactlyOnceWith('doc-1', { document_name: 'Renamed' });
    });

    it('closing while disconnected with unsaved text asks first', async () => {
      await openExisting();
      mockCollab.unsaved = true;
      await emit('disconnected');
      await click('Cancel');

      expect(screen.getByTestId('confirmation-dialog')).toHaveTextContent('Unsaved changes');
      expect(screen.getByTestId('collab-editor')).toBeInTheDocument();
    });

    it('closing while connected does not ask about text on its way to the server', async () => {
      await openExisting();
      mockCollab.unsaved = true;
      await click('Cancel');

      expect(screen.queryByTestId('confirmation-dialog')).not.toBeInTheDocument();
      expect(screen.queryByTestId('collab-editor')).not.toBeInTheDocument();
    });

    it('a connection that drops before ever syncing falls back after 3 seconds', async () => {
      vi.useFakeTimers();
      // A refusal: 'connected' on the first message, then 'disconnected'.
      mockCollab.synced = false;
      await openExisting();
      await emit('disconnected');
      await act(async () => { await vi.advanceTimersByTimeAsync(3000); });

      expect(screen.getByTestId('fallback-editor')).toBeInTheDocument();
      expect(screen.queryByTestId('collab-editor')).not.toBeInTheDocument();
    });

    it('a connection still waiting for its first sync at 3 seconds keeps the live editor', async () => {
      vi.useFakeTimers();
      mockCollab.synced = false;
      await openExisting();
      await act(async () => { await vi.advanceTimersByTimeAsync(3000); });

      expect(screen.getByTestId('collab-editor')).toBeInTheDocument();
    });

    /** The user types and the connection drops while a request of the Save is in flight. */
    const dropWhileTyping = () => {
      mockCollab.unsaved = true;
      mockCollab.emit('reconnecting');
    };

    it('text typed as the connection drops during the snapshot is not closed over', async () => {
      await openExisting();
      vi.mocked(syncCollabSnapshot).mockImplementation(async () => {
        dropWhileTyping();
        return { success: true };
      });
      rename();
      await click('Save changes');

      expect(screen.getByTestId('collab-editor')).toBeInTheDocument();
      expect(screen.getByText(notSynced)).toBeInTheDocument();
      expect(updateDocument).not.toHaveBeenCalled();
    });

    it('text typed as the connection drops during the rename is not closed over', async () => {
      await openExisting();
      vi.mocked(updateDocument).mockImplementationOnce(async () => {
        dropWhileTyping();
        return {} as any;
      });
      rename();
      await click('Save changes');

      expect(updateDocument).toHaveBeenCalledExactlyOnceWith('doc-1', { document_name: 'Renamed' });
      expect(screen.getByTestId('collab-editor')).toBeInTheDocument();
      expect(screen.getByText(notSynced)).toBeInTheDocument();
    });

    it('a drop within the first 3 seconds, after connecting, keeps the live editor', async () => {
      vi.useFakeTimers();
      await openExisting();
      await emit('disconnected');
      await act(async () => { await vi.advanceTimersByTimeAsync(3000); });

      expect(screen.getByTestId('collab-editor')).toBeInTheDocument();
      expect(screen.queryByTestId('fallback-editor')).not.toBeInTheDocument();
    });
  });
});
