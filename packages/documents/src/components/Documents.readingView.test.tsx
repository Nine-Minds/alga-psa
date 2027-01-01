/**
 * @vitest-environment jsdom
 *
 * Opening a document is reading it: no live editor, no write, and Edit only when the server allows it.
 */
import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import Documents from './Documents.tsx';
import { getDocumentPermissions } from '../actions/documentPermissionActions';
import { getDocumentRoomToken, syncCollabSnapshot } from '../actions/collaborativeEditingActions';
import { createBlockDocument, getBlockContent, updateBlockContent } from '../actions/documentBlockContentActions';
import { deleteDocument, getDocument, getDocumentsByEntity, getDocumentsByFolder, updateDocument } from '../actions/documentActions';

let mockSearchParams = new URLSearchParams();
const mockRouter = { refresh: vi.fn(), replace: vi.fn() };

// DocumentCredentialsSection reaches useFeatureFlag, which calls useSession.
vi.mock('next-auth/react', () => ({ useSession: () => ({ data: null, status: 'unauthenticated' }) }));
vi.mock('next/navigation', () => ({
  useRouter: () => mockRouter,
  useSearchParams: () => mockSearchParams,
}));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, any> | string) =>
      typeof options === 'string' ? options : (options?.defaultValue ?? key),
  }),
}));
vi.mock('@alga-psa/user-composition/hooks', () => ({ useUserPreference: () => ({ value: 'grid', setValue: vi.fn() }) }));
vi.mock('@alga-psa/users/actions', () => ({
  getCurrentUser: vi.fn().mockResolvedValue({ user_id: 'user-1', first_name: 'Dorothy', last_name: 'Gale', tenant: 'tenant-1' }),
  searchUsersForMentions: vi.fn(),
}));
vi.mock('../actions/documentPermissionActions', () => ({ getDocumentPermissions: vi.fn() }));
vi.mock('../actions/documentActions', () => ({
  getDocument: vi.fn(),
  getDocumentsByEntity: vi.fn(),
  getDocumentsByFolder: vi.fn(),
  moveDocumentsToFolder: vi.fn(),
  createFolder: vi.fn(),
  deleteDocument: vi.fn(),
  removeDocumentAssociations: vi.fn(),
  toggleDocumentVisibility: vi.fn(),
  updateDocument: vi.fn(),
  ensureEntityFolders: vi.fn().mockResolvedValue({ success: true }),
}));
vi.mock('../actions/documentBlockContentActions', () => ({
  getBlockContent: vi.fn(),
  updateBlockContent: vi.fn(),
  createBlockDocument: vi.fn(),
}));
vi.mock('../actions/collaborativeEditingActions', () => ({ getDocumentRoomToken: vi.fn(), syncCollabSnapshot: vi.fn() }));
vi.mock('./DocumentStorageCard', () => ({
  default: (props: any) => <button data-testid={`card-${props.document.document_id}`} onClick={props.onClick}>card</button>,
}));
vi.mock('./DocumentUpload', () => ({ default: () => null }));
vi.mock('./DocumentSelector', () => ({ default: () => null }));
vi.mock('./FolderTreeView', () => ({ default: () => null }));
vi.mock('./FolderManager', () => ({ default: () => null }));
vi.mock('./FolderSelectorModal', () => ({
  default: (props: any) => props.isOpen ? <button onClick={() => props.onSelectFolder(null)}>Confirm folder</button> : null,
}));
vi.mock('./DocumentsPagination', () => ({ default: () => null }));
vi.mock('./DocumentsPageSkeleton', () => ({ DocumentsGridSkeleton: () => null }));
vi.mock('./CollaborativeEditor', () => ({
  CollaborativeEditor: function CollaborativeEditorMock({ onConnectionStatusChange, editorRef }: any) {
    React.useEffect(() => {
      editorRef.current = {
        getJSON: () => ({ type: 'doc', content: [] }),
        loadedCleanly: () => true,
        hasSynced: () => true,
        hasUnsavedEdits: () => false,
      };
    }, [editorRef]);
    React.useEffect(() => { onConnectionStatusChange?.('connected'); }, [onConnectionStatusChange]);
    return <div data-testid="collab-editor" />;
  },
}));
vi.mock('./DocumentEditor', () => ({ DocumentEditor: () => <div data-testid="fallback-editor" /> }));
vi.mock('./DocumentViewer', () => ({
  DocumentViewer: ({ content }: any) => <div data-testid="viewer">{typeof content === 'string' ? content : JSON.stringify(content)}</div>,
}));
vi.mock('@alga-psa/ui/components/Drawer', () => ({
  default: ({ isOpen, children }: any) => isOpen ? <div data-testid="drawer">{children}</div> : null,
  DrawerHeader: ({ title, actions }: any) => <div>{title}{actions}</div>,
  DrawerFooter: ({ children }: any) => <div>{children}</div>,
}));
vi.mock('@alga-psa/ui/components/ConfirmationDialog', () => ({
  ConfirmationDialog: ({ isOpen, title }: any) => isOpen ? <div role="alertdialog">{title}</div> : null,
}));
vi.mock('@alga-psa/ui/components/ViewSwitcher', () => ({ default: () => null }));
vi.mock('react-hot-toast', () => ({ default: { success: vi.fn(), error: vi.fn() } }));

const RUNBOOK = {
  document_id: 'doc-1', document_name: 'Runbook', type_id: null, type_name: 'text/plain',
  user_id: 'user-1', created_by: 'user-1', order_number: 0, tenant: 'tenant-1',
};
const POLICY = { ...RUNBOOK, document_id: 'doc-2', document_name: 'Policy' };
const ticketProps = { id: 'documents', userId: 'user-1', entityId: 'ticket-1', entityType: 'ticket' as const };
const editButton = () => document.querySelector('#documents-edit-document-btn');
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

const expectReadingOnly = () => {
  expect(screen.getByTestId('viewer')).toBeInTheDocument();
  expect(screen.queryByTestId('collab-editor')).not.toBeInTheDocument();
  expect(screen.queryByTestId('fallback-editor')).not.toBeInTheDocument();
  for (const call of [getDocumentRoomToken, syncCollabSnapshot, updateBlockContent, updateDocument]) {
    expect(call).not.toHaveBeenCalled();
  }
};

describe('Documents reading view', () => {
  beforeAll(() => {
    window.IntersectionObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof IntersectionObserver;
  });
  beforeEach(() => {
    vi.clearAllMocks();
    mockSearchParams = new URLSearchParams();
    vi.mocked(getDocumentPermissions).mockReset().mockResolvedValue({ canEdit: true });
    vi.mocked(getBlockContent).mockReset().mockImplementation(async (documentId: string) => ({ block_data: `text of ${documentId}` }) as any);
    vi.mocked(getDocumentsByEntity).mockResolvedValue({ documents: [RUNBOOK], totalCount: 1, totalPages: 1 } as any);
    vi.mocked(getDocumentsByFolder).mockResolvedValue({ documents: [RUNBOOK], total: 1 } as any);
    vi.mocked(createBlockDocument).mockResolvedValue({ document_id: 'new-doc', content_id: 'content-1' });
    vi.mocked(syncCollabSnapshot).mockResolvedValue({ success: true } as any);
    vi.mocked(deleteDocument).mockResolvedValue({ success: true } as any);
  });
  afterEach(cleanup);

  it.each(['the Documents page', 'a ?doc= link', 'a ticket section'])('opens for reading from %s', async (place) => {
    if (place === 'a ?doc= link') {
      mockSearchParams = new URLSearchParams('doc=doc-1');
      vi.mocked(getDocument).mockResolvedValue(RUNBOOK as any);
    }
    render(place === 'a ticket section'
      ? <Documents {...ticketProps} documents={[RUNBOOK]} />
      : <Documents id="documents" userId="user-1" documents={[]} />);
    if (place !== 'a ?doc= link') fireEvent.click(await screen.findByTestId('card-doc-1'));

    expect(await screen.findByText('text of doc-1')).toBeInTheDocument();
    await waitFor(() => expect(editButton()).toBeInTheDocument());
    expect(screen.getByRole('heading', { name: 'Runbook' })).toHaveAttribute('id', 'documents-document-title');
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(document.querySelector('#documents-close-btn')).toHaveTextContent('Close');
    for (const id of ['download-pdf-btn', 'download-md-btn', 'print-document-btn']) {
      expect(document.querySelector(`#documents-${id}`)).toBeInTheDocument();
    }
    expectReadingOnly();
  });

  it('starts the live editor only from Edit', async () => {
    render(<Documents {...ticketProps} documents={[RUNBOOK]} />);
    fireEvent.click(screen.getByTestId('card-doc-1'));
    await waitFor(() => expect(editButton()).toBeInTheDocument());

    fireEvent.click(editButton()!);

    expect(await screen.findByTestId('collab-editor')).toBeInTheDocument();
    expect(screen.getByRole('textbox')).toHaveValue('Runbook');
    expect(editButton()).not.toBeInTheDocument();
  });

  it('never offers Edit on a read-only screen, whatever the server would allow', async () => {
    render(<Documents {...ticketProps} documents={[RUNBOOK]} readOnly />);
    fireEvent.click(screen.getByTestId('card-doc-1'));
    expect(await screen.findByText('text of doc-1')).toBeInTheDocument();
    await settle();
    expect(editButton()).not.toBeInTheDocument();
    expectReadingOnly();
  });

  it.each([
    ['refuses', () => Promise.resolve({ canEdit: false, message: 'No' })],
    ['cannot answer', () => Promise.reject(new Error('offline'))],
  ])('offers no Edit when the server %s', async (_case, answer) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(getDocumentPermissions).mockImplementation(answer);
    render(<Documents {...ticketProps} documents={[RUNBOOK]} />);
    fireEvent.click(screen.getByTestId('card-doc-1'));
    expect(await screen.findByText('text of doc-1')).toBeInTheDocument();
    await settle();
    expect(getDocumentPermissions).toHaveBeenCalledWith('doc-1');
    expect(editButton()).not.toBeInTheDocument();
    expectReadingOnly();
  });

  it('stays in the reading view and says why when Edit is refused at the click', async () => {
    vi.mocked(getDocumentPermissions)
      .mockResolvedValueOnce({ canEdit: true })
      .mockResolvedValueOnce({ canEdit: false, message: 'You may not change this document.' });
    render(<Documents {...ticketProps} documents={[RUNBOOK]} />);
    fireEvent.click(screen.getByTestId('card-doc-1'));
    await waitFor(() => expect(editButton()).toBeInTheDocument());

    fireEvent.click(editButton()!);

    expect(await screen.findByText('You may not change this document.')).toBeInTheDocument();
    expect(editButton()).not.toBeInTheDocument();
    expectReadingOnly();
  });

  it('ignores an answer and a text that arrive after another document was opened', async () => {
    let answerRunbook!: (value: { canEdit: boolean }) => void;
    let loadRunbook!: (value: any) => void;
    vi.mocked(getDocumentPermissions)
      .mockImplementationOnce(() => new Promise((resolve) => { answerRunbook = resolve; }))
      .mockResolvedValueOnce({ canEdit: false });
    vi.mocked(getBlockContent).mockImplementationOnce(() => new Promise((resolve) => { loadRunbook = resolve; }) as any);
    render(<Documents {...ticketProps} documents={[RUNBOOK, POLICY]} />);
    fireEvent.click(screen.getByTestId('card-doc-1'));
    fireEvent.click(screen.getByTestId('card-doc-2'));
    expect(await screen.findByText('text of doc-2')).toBeInTheDocument();

    await act(async () => {
      answerRunbook({ canEdit: true });
      loadRunbook({ block_data: 'text of doc-1' });
    });

    expect(screen.getByText('text of doc-2')).toBeInTheDocument();
    expect(editButton()).not.toBeInTheDocument();
  });

  it('shows a load error instead of calling the document empty', async () => {
    vi.mocked(getBlockContent).mockResolvedValue({ permissionError: 'Permission denied: Cannot read documents' } as any);
    render(<Documents {...ticketProps} documents={[RUNBOOK]} />);
    fireEvent.click(screen.getByTestId('card-doc-1'));
    expect(await screen.findByText('Permission denied: Cannot read documents')).toBeInTheDocument();
    expect(screen.queryByTestId('viewer')).not.toBeInTheDocument();
  });

  it('re-reads the stored text after Save', async () => {
    render(<Documents {...ticketProps} documents={[RUNBOOK]} />);
    fireEvent.click(screen.getByTestId('card-doc-1'));
    await waitFor(() => expect(editButton()).toBeInTheDocument());
    fireEvent.click(editButton()!);
    await screen.findByTestId('collab-editor');
    vi.mocked(getBlockContent).mockResolvedValue({ block_data: 'the saved text' } as any);

    fireEvent.click(document.querySelector('#documents-save-btn')!);

    expect(await screen.findByText('the saved text')).toBeInTheDocument();
    expect(screen.queryByTestId('collab-editor')).not.toBeInTheDocument();
    await waitFor(() => expect(editButton()).toBeInTheDocument());
  });

  it.each(['saved', 'abandoned'])('a new document opens for writing and is cleaned up only when never saved: %s', async (outcome) => {
    render(<Documents {...ticketProps} documents={[]} />);
    fireEvent.click(screen.getByRole('button', { name: 'Add document' }));
    fireEvent.click(await screen.findByText('Confirm folder'));
    expect(await screen.findByTestId('collab-editor')).toBeInTheDocument();
    expect(getDocumentPermissions).not.toHaveBeenCalled();

    if (outcome === 'saved') {
      fireEvent.click(document.querySelector('#documents-save-btn')!);
      expect(await screen.findByText('text of new-doc')).toBeInTheDocument();
      fireEvent.click(document.querySelector('#documents-close-btn')!);
    } else {
      fireEvent.click(document.querySelector('#documents-cancel-btn')!);
    }

    await waitFor(() => expect(screen.queryByTestId('drawer')).not.toBeInTheDocument());
    await settle();
    if (outcome === 'saved') expect(deleteDocument).not.toHaveBeenCalled();
    else expect(deleteDocument).toHaveBeenCalledExactlyOnceWith('new-doc', 'user-1');
  });
});
