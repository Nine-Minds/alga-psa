/** @vitest-environment jsdom */

import '@testing-library/jest-dom/vitest';

import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import TaskDocumentsSimple from './TaskDocumentsSimple';

afterEach(() => {
  // Explicit cleanup: @testing-library/react's module-level auto-cleanup is
  // not registered reliably when the module is externalized, and this project
  // config does not provide a global cleanup setup file.
  cleanup();
});

const uploadState = vi.hoisted(() => ({ props: null as any }));
const createBlockDocument = vi.hoisted(() => vi.fn());
const getDocument = vi.hoisted(() => vi.fn());
const downloadDocument = vi.hoisted(() => vi.fn());
const documentsDrawer = vi.hoisted(() => ({ props: null as any }));

vi.mock('@alga-psa/core/context/DocumentsCrossFeatureContext', () => ({
  useDocumentsCrossFeature: () => ({
    getDocumentsByEntity: vi.fn().mockResolvedValue({ documents: [] }),
    removeDocumentAssociations: vi.fn(),
    ensureEntityFolders: vi.fn().mockResolvedValue({ success: true }),
    getDocument,
    createBlockDocument,
    downloadDocument,
    renderDocuments: (props: any) => {
      documentsDrawer.props = props;
      return <div data-testid="shared-documents-drawer">{props.documentToOpen.document_name}</div>;
    },
    renderDocumentUpload: (props: any) => {
      uploadState.props = props;
      return <div data-testid="upload-stub" />;
    },
    renderDocumentSelector: () => null,
    renderFolderSelectorModal: (props: any) => props.isOpen
      ? <button onClick={() => props.onSelectFolder(null)}>Confirm folder</button>
      : null,
    renderDocumentStorageCard: (props: any) => <button key={props.key} onClick={props.onClick}>{props.document.document_name}</button>,
  }),
}));

vi.mock('@alga-psa/user-composition/actions', () => ({
  getCurrentUser: vi.fn().mockResolvedValue({ user_id: 'user-1' }),
}));

vi.mock('@alga-psa/ui/editor', () => ({
  TextEditor: () => null,
}));

vi.mock('@blocknote/core', () => ({
  BlockNoteEditor: class {},
}));

vi.mock('@alga-psa/ui/context', () => ({
  useRegisterUnsavedChanges: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (_key: string, options?: Record<string, any> | string) =>
      typeof options === 'string' ? options : (options?.defaultValue ?? _key),
  }),
}));

vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: ({ children, ...props }: any) => <button {...props}>{children}</button>,
}));

vi.mock('@alga-psa/ui/components/Input', () => ({
  Input: (props: any) => <input {...props} />,
}));

vi.mock('@alga-psa/ui/components/Drawer', () => ({
  default: ({ isOpen, children }: { isOpen: boolean; children: React.ReactNode }) =>
    isOpen ? <div>{children}</div> : null,
  DrawerHeader: ({ title, back, media, badges, actions }: any) => <div>{back}{media}{title}{badges}{actions}</div>,
  DrawerFooter: ({ children }: any) => <div>{children}</div>,
}));

vi.mock('@alga-psa/ui/components/ConfirmationDialog', () => ({
  ConfirmationDialog: ({ isOpen, title }: any) => isOpen ? <div role="alertdialog">{title}</div> : null,
}));

vi.mock('react-hot-toast', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
  default: { success: vi.fn(), error: vi.fn() },
}));

const openUploader = async (container: HTMLElement) => {
  const uploadButton = container.querySelector('#task-documents-upload-btn') as HTMLButtonElement;
  fireEvent.click(uploadButton);
  await waitFor(() => expect(screen.getByTestId('upload-stub')).toBeInTheDocument());
};

describe('TaskDocumentsSimple upload batch lifecycle', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    uploadState.props = null;
  });

  it('keeps uploads open on failure and preserves per-file successful additions', async () => {
    const onDocumentAdded = vi.fn();
    const onDocumentCreated = vi.fn().mockResolvedValue(undefined);
    const { container } = render(
      <TaskDocumentsSimple
        taskId="task-1"
        onDocumentAdded={onDocumentAdded}
        onDocumentCreated={onDocumentCreated}
      />,
    );

    await openUploader(container);

    // A successful per-file upload still notifies the parent.
    await act(async () => {
      await uploadState.props.onUploadComplete({
        success: true,
        document: {
          document_id: 'doc-1',
          document_name: 'good.pdf',
          mime_type: 'application/pdf',
          file_id: 'file-1',
        },
      });
    });
    expect(onDocumentAdded).toHaveBeenCalledWith(
      expect.objectContaining({ document_id: 'doc-1', type: 'uploaded' }),
    );

    // A partial batch keeps the uploader mounted for correction.
    act(() => {
      uploadState.props.onAllUploadsComplete({ total: 2, succeeded: 1, failed: 1 });
    });
    expect(screen.getByTestId('upload-stub')).toBeInTheDocument();
  });

  it('closes the uploader only after a fully successful batch', async () => {
    const { container } = render(
      <TaskDocumentsSimple taskId="task-1" onDocumentCreated={vi.fn().mockResolvedValue(undefined)} />,
    );

    await openUploader(container);

    act(() => {
      uploadState.props.onAllUploadsComplete({ total: 1, succeeded: 1, failed: 0 });
    });

    await waitFor(() => expect(screen.queryByTestId('upload-stub')).not.toBeInTheDocument());
  });

  it('rejects the per-file success callback when its refresh path fails', async () => {
    // The uploader awaits onUploadComplete and turns a rejection into reload
    // guidance, so the parent path must actually reject rather than swallow.
    const onDocumentCreated = vi.fn().mockRejectedValue(new Error('refresh boom'));
    const { container } = render(
      <TaskDocumentsSimple taskId="task-1" onDocumentCreated={onDocumentCreated} />,
    );

    await openUploader(container);

    await expect(
      uploadState.props.onUploadComplete({
        success: true,
        document: {
          document_id: 'doc-1',
          document_name: 'good.pdf',
          mime_type: 'application/pdf',
          file_id: 'file-1',
        },
      }),
    ).rejects.toThrow('refresh boom');
  });
});

describe('TaskDocumentsSimple document creation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    createBlockDocument.mockResolvedValue({ document_id: 'created-document' });
  });

  const openNamedDocument = async () => {
    const onDocumentAdded = vi.fn();
    const { container } = render(<TaskDocumentsSimple taskId="task-1" onDocumentAdded={onDocumentAdded} />);
    fireEvent.click(container.querySelector('#task-documents-create-new-btn')!);
    fireEvent.click(await screen.findByText('Confirm folder'));
    fireEvent.change(screen.getByPlaceholderText('Document name'), { target: { value: 'Task reference' } });
    return { container, onDocumentAdded };
  };

  it('shows a successfully saved new document for reading without asking to discard it', async () => {
    const { container, onDocumentAdded } = await openNamedDocument();
    fireEvent.click(container.querySelector('#task-document-save-btn')!);
    await waitFor(() => expect(onDocumentAdded).toHaveBeenCalledWith({
      document_id: 'created-document', document_name: 'Task reference', type: 'block',
    }));
    await waitFor(() => expect(screen.queryByPlaceholderText('Document name')).not.toBeInTheDocument());
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(createBlockDocument).toHaveBeenCalledWith(expect.objectContaining({ entityId: 'task-1', entityType: 'project_task' }));
    expect(screen.getByTestId('shared-documents-drawer')).toHaveTextContent('Task reference');
    expect(documentsDrawer.props.documentToOpen).toMatchObject({ document_id: 'created-document' });
  });

  it('keeps the name of a pending document in step with a rename in the drawer', async () => {
    const onPendingDocumentsChange = vi.fn();
    const pending = [{ document_id: 'created-document', document_name: 'Task reference', type: 'block' as const }];
    getDocument.mockResolvedValue({ document_id: 'created-document', document_name: 'Yellow brick road' });
    const { container, rerender } = render(<TaskDocumentsSimple pendingDocuments={[]} onPendingDocumentsChange={onPendingDocumentsChange} />);
    fireEvent.click(container.querySelector('#task-documents-create-new-btn')!);
    fireEvent.click(await screen.findByText('Confirm folder'));
    fireEvent.change(screen.getByPlaceholderText('Document name'), { target: { value: 'Task reference' } });
    fireEvent.click(container.querySelector('#task-document-save-btn')!);
    await waitFor(() => expect(onPendingDocumentsChange).toHaveBeenLastCalledWith(pending));
    rerender(<TaskDocumentsSimple pendingDocuments={pending} onPendingDocumentsChange={onPendingDocumentsChange} />);
    await screen.findByTestId('shared-documents-drawer');

    await act(async () => { await documentsDrawer.props.onDocumentCreated(); });

    expect(getDocument).toHaveBeenCalledWith('created-document');
    expect(onPendingDocumentsChange).toHaveBeenLastCalledWith([{ ...pending[0], document_name: 'Yellow brick road' }]);
  });

  it('still asks before discarding a new document that has not been saved', async () => {
    const { container } = await openNamedDocument();
    fireEvent.click(container.querySelector('#task-document-cancel-btn')!);
    expect(await screen.findByRole('alertdialog')).toHaveTextContent('Unsaved changes');
    expect(screen.getByPlaceholderText('Document name')).toHaveValue('Task reference');
    expect(createBlockDocument).not.toHaveBeenCalled();
  });
});

describe('TaskDocumentsSimple opening a document', () => {
  const inApp = { document_id: 'doc-1', document_name: 'Runbook', type_name: 'text/plain' } as any;
  const upload = { document_id: 'doc-2', document_name: 'scan.pdf', file_id: 'file-2' } as any;

  beforeEach(() => {
    vi.clearAllMocks();
    documentsDrawer.props = null;
  });

  it('opens an in-app document in the shared documents drawer and never in an editor of its own', async () => {
    const { container } = render(<TaskDocumentsSimple taskId="task-1" initialDocuments={[inApp]} />);
    fireEvent.click(screen.getByText('Attachments'));
    fireEvent.click(screen.getByText('Runbook'));

    expect(screen.getByTestId('shared-documents-drawer')).toHaveTextContent('Runbook');
    // Reading first, Edit by the server's answer and Close are the shared drawer's own rules.
    expect(documentsDrawer.props).toMatchObject({
      drawerOnly: true, documentToOpen: inApp, entityId: 'task-1', entityType: 'project_task',
    });
    expect(container.querySelector('#task-document-save-btn')).not.toBeInTheDocument();

    act(() => documentsDrawer.props.onDocumentClosed());
    expect(screen.queryByTestId('shared-documents-drawer')).not.toBeInTheDocument();
  });

  it('downloads an uploaded file instead of opening it', async () => {
    render(<TaskDocumentsSimple taskId="task-1" initialDocuments={[upload]} />);
    fireEvent.click(screen.getByText('Attachments'));
    fireEvent.click(screen.getByText('scan.pdf'));

    await waitFor(() => expect(downloadDocument).toHaveBeenCalledWith('/api/documents/download/doc-2', 'scan.pdf', true));
    expect(screen.queryByTestId('shared-documents-drawer')).not.toBeInTheDocument();
  });
});
