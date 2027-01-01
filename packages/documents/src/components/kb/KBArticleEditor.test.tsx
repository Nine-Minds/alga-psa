/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { toast } from 'react-hot-toast';
import KBArticleEditor from './KBArticleEditor';
import { UnsavedChangesProvider } from '@alga-psa/ui/context';
import type { IKBArticleWithDocument } from '../../actions/kbArticleActions';

vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  // Stable singletons: fresh refs per hook call re-fire effects keyed on them.
  const translation = {
    t: (_key: string, fallback?: string | { defaultValue?: string }) =>
      (typeof fallback === 'string' ? fallback : fallback?.defaultValue) ?? _key,
  };
  const formatters = {
    formatDate: (value: string | Date) => String(value),
    formatNumber: (value: number) => String(value),
  };
  return {
    useTranslation: () => translation,
    useFormatters: () => formatters,
  };
});

vi.mock('@alga-psa/core/formatters', () => ({
  formatDate: (value: string | Date) => String(value),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn(), back: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => '/',
}));

vi.mock('@alga-psa/ui/lib/errorHandling', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/ui/lib/errorHandling')>()),
  handleError: vi.fn(),
}));

vi.mock('react-hot-toast', () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
  },
}));

// vi.hoisted: the kbArticleActions mock factory below runs while this
// module's imports evaluate — a plain const would still be in its TDZ then.
const mockArticle: IKBArticleWithDocument = vi.hoisted(() => ({
  article_id: 'article-1',
  tenant: 'tenant-1',
  document_id: 'doc-1',
  slug: 'test-article',
  article_type: 'how_to',
  audience: 'internal',
  status: 'draft',
  view_count: 10,
  helpful_count: 5,
  not_helpful_count: 2,
  review_cycle_days: 90,
  next_review_due: null,
  last_reviewed_at: null,
  last_reviewed_by: null,
  category_id: null,
  created_at: '2026-02-28T00:00:00Z',
  updated_at: '2026-02-28T00:00:00Z',
  created_by: 'user-1',
  updated_by: 'user-1',
  published_at: null,
  published_by: null,
  document_name: 'Test Article',
  permissions: { canEdit: true, canChangeStatus: true, canDelete: true },
}));

vi.mock('../../actions/kbArticleActions', () => ({
  getArticle: vi.fn().mockResolvedValue(mockArticle),
  updateArticle: vi.fn().mockResolvedValue(mockArticle),
}));

vi.mock('@alga-psa/tags', () => ({
  TagManager: () => <div data-testid="tag-manager">Tags</div>,
  findTagsByEntityId: vi.fn().mockResolvedValue([]),
  isTagActionError: () => false,
}));

const editorMocks = vi.hoisted(() => ({
  mounts: 0,
  fallbackJson: { type: 'doc', content: [{ type: 'paragraph' }] } as Record<string, unknown>,
  collabJson: { type: 'doc', content: [] } as Record<string, unknown>,
  // What the real DocumentEditorController reports: the user edited the body in
  // this editor, and the body loaded without a parse/load failure.
  fallbackDirty: false,
  fallbackLoadedCleanly: true,
  // What the fallback editor was mounted with, and what the user then typed in it.
  fallbackInitial: undefined as unknown,
  fallbackInitialSelection: undefined as unknown,
  // Where the cursor is in the live editor; null when the user is elsewhere.
  liveSelection: null as null | { from: number; to: number },
  // getJSON() returns null (editor not ready / destroyed).
  noLiveJson: false,
  // The stored body could not be loaded into the collaborative editor.
  collabLoadedCleanly: true,
  fallbackTyped: [] as unknown[],
  // The live document's sync state, as the real handle reads it from the provider.
  hasSynced: true,
  hasUnsynced: false,
  waitForSyncResult: true,
  waitForSyncCalls: 0,
  // The live editor's own view: real edits the server has not acknowledged, and
  // the one body it knows it had synced.
  unsaved: false,
  syncedBody: null as unknown,
  // Lets a test drive the collab connection status after mount.
  emitCollabStatus: null as null | ((status: string) => void),
  // Statuses the collab editor reports on mount. The real provider starts
  // 'disconnected' (connect: false until a room token arrives), then connects.
  collabMountStatuses: ['disconnected', 'connected'] as string[],
}));

vi.mock('@alga-psa/ui/components/AsyncClientPicker', () => ({
  AsyncClientPicker: ({ selectedClientIds, onSelectedClientIdsChange }: any) => (
    <div data-testid="client-picker">
      <span data-testid="client-picker-value">{selectedClientIds.join(',')}</span>
      {['c1', 'c2'].map((id) => (
        <button key={id} id={`pick-${id}`} onClick={() => onSelectedClientIdsChange([id])}>
          {id}
        </button>
      ))}
    </div>
  ),
}));

vi.mock('../DocumentEditor', async () => {
  const React = await import('react');
  const { updateBlockContent } = await import('../../actions/documentBlockContentActions');
  return {
    // Stands in for DocumentEditor's controller: saves the editor JSON and
    // rejects on an action error (the real one is covered in
    // DocumentEditor.controller.test.tsx).
    DocumentEditor: ({ documentId, userId, controllerRef, hideSaveButton, initialContent, initialSelection }: any) => {
      editorMocks.fallbackInitial = initialContent;
      editorMocks.fallbackInitialSelection = initialSelection;
      React.useEffect(() => {
        editorMocks.mounts += 1;
        if (controllerRef) {
          controllerRef.current = {
            hasUnsavedChanges: () => editorMocks.fallbackDirty,
            loadedCleanly: () => editorMocks.fallbackLoadedCleanly,
            save: async () => {
              // The editor shows its initialContent plus whatever was typed.
              const initial = editorMocks.fallbackInitial as any;
              const body = initial && typeof initial === 'object'
                ? { ...initial, content: [...(initial.content ?? []), ...editorMocks.fallbackTyped] }
                : editorMocks.fallbackJson;
              const written = JSON.stringify(body);
              const result: any = await updateBlockContent(documentId, {
                block_data: written,
                user_id: userId,
              });
              if (result && 'actionError' in result) throw new Error(result.actionError);
              return written;
            },
          };
        }
        return () => {
          if (controllerRef) controllerRef.current = null;
        };
      }, [controllerRef]);
      return (
        <div data-testid="document-editor">
          Document Editor
          {!hideSaveButton && <button id="save-document-button">Save Document</button>}
        </div>
      );
    },
  };
});

vi.mock('../CollaborativeEditor', async () => {
  const React = await import('react');
  return {
    CollaborativeEditor: ({ editorRef, onConnectionStatusChange }: any) => {
      React.useEffect(() => {
        editorMocks.mounts += 1;
        if (editorRef) {
          editorRef.current = {
            getJSON: () => (editorMocks.noLiveJson || !editorMocks.collabLoadedCleanly ? null : editorMocks.collabJson),
            loadedCleanly: () => editorMocks.collabLoadedCleanly,
            hasSynced: () => editorMocks.hasSynced,
            hasUnsyncedChanges: () => editorMocks.hasUnsynced,
            waitForSync: async () => {
              editorMocks.waitForSyncCalls += 1;
              return editorMocks.waitForSyncResult;
            },
            hasUnsavedEdits: () => editorMocks.unsaved,
            captureForFallback: () => {
              if (editorMocks.noLiveJson || !editorMocks.collabLoadedCleanly) return null;
              const synced = JSON.stringify(editorMocks.syncedBody);
              return {
                content: editorMocks.collabJson,
                unsaved: editorMocks.unsaved,
                selection: editorMocks.liveSelection,
                matchesSynced: (stored: unknown) => JSON.stringify(stored) === synced,
              };
            },
          };
        }
        editorMocks.emitCollabStatus = (status) => onConnectionStatusChange?.(status);
        editorMocks.collabMountStatuses.forEach((status) => onConnectionStatusChange?.(status));
      }, []);
      return <div data-testid="collab-editor">Collab Editor</div>;
    },
  };
});

vi.mock('../../actions/collaborativeEditingActions', () => ({
  syncCollabSnapshot: vi.fn().mockResolvedValue({ success: true }),
}));

vi.mock('../../actions/documentBlockContentActions', () => ({
  updateBlockContent: vi.fn().mockResolvedValue({ success: true }),
  getBlockContent: vi.fn().mockResolvedValue(null),
}));

vi.mock('@alga-psa/user-composition/actions', () => ({
  searchUsersForMentions: vi.fn(),
}));

vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: ({ children, ...props }: any) => <button {...props}>{children}</button>,
}));

vi.mock('@alga-psa/ui/components/Card', () => ({
  Card: ({ children, className }: { children: React.ReactNode; className?: string }) => (
    <div className={className}>{children}</div>
  ),
  CardContent: ({ children, className }: { children: React.ReactNode; className?: string }) => (
    <div className={className}>{children}</div>
  ),
  CardHeader: ({ children, className }: { children: React.ReactNode; className?: string }) => (
    <div className={className}>{children}</div>
  ),
  CardTitle: ({ children, className }: { children: React.ReactNode; className?: string }) => (
    <h3 className={className}>{children}</h3>
  ),
}));

vi.mock('@alga-psa/ui/components/Input', () => ({
  Input: (props: any) => <input {...props} />,
}));

vi.mock('@alga-psa/ui/components/Badge', () => ({
  Badge: ({ children, className }: { children: React.ReactNode; className?: string }) => (
    <span className={className}>{children}</span>
  ),
}));

describe('KBArticleEditor', () => {
  beforeAll(() => {
    // Radix Select uses browser pointer/focus APIs that jsdom does not provide.
    Element.prototype.hasPointerCapture ??= () => false;
    Element.prototype.setPointerCapture ??= () => {};
    Element.prototype.releasePointerCapture ??= () => {};
    Element.prototype.scrollIntoView ??= () => {};
  });
  beforeEach(async () => {
    vi.clearAllMocks();
    // clearAllMocks keeps implementations, so a failing-save or dirty-editor
    // setup from an earlier test would otherwise leak into later ones.
    const collab = await import('../../actions/collaborativeEditingActions');
    const blocks = await import('../../actions/documentBlockContentActions');
    vi.mocked(collab.syncCollabSnapshot).mockReset().mockResolvedValue({ success: true } as any);
    vi.mocked(blocks.updateBlockContent).mockReset().mockResolvedValue({ success: true } as any);
    editorMocks.mounts = 0;
    editorMocks.fallbackDirty = false;
    editorMocks.fallbackLoadedCleanly = true;
    editorMocks.emitCollabStatus = null;
    editorMocks.fallbackInitial = undefined;
    editorMocks.fallbackInitialSelection = undefined;
    editorMocks.liveSelection = null;
    editorMocks.fallbackTyped = [];
    editorMocks.noLiveJson = false;
    editorMocks.collabLoadedCleanly = true;
    editorMocks.hasSynced = true;
    editorMocks.hasUnsynced = false;
    editorMocks.waitForSyncResult = true;
    editorMocks.waitForSyncCalls = 0;
    editorMocks.unsaved = false;
    editorMocks.syncedBody = null;
    editorMocks.collabJson = { type: 'doc', content: [] };
    editorMocks.collabMountStatuses = ['disconnected', 'connected'];
  });
  afterEach(() => {
    cleanup();
  });

  it('renders KB metadata sidebar with article type, audience, and review cycle', async () => {
    render(
      <KBArticleEditor
        articleId="article-1"
        userId="user-1"
      />
    );

    await waitFor(() => {
      expect(screen.getByTestId('document-editor')).toBeInTheDocument();
    });

    // Check metadata sidebar elements
    expect(screen.getByText('Metadata')).toBeInTheDocument();
    expect(screen.getByText('Title')).toBeInTheDocument();
    expect(screen.getByText('URL slug')).toBeInTheDocument();
    expect(screen.getByText('Article type')).toBeInTheDocument();
    expect(screen.getByText('Audience')).toBeInTheDocument();
    expect(screen.getByText('Review cycle')).toBeInTheDocument();
  });

  it('renders statistics card with view and feedback counts', async () => {
    render(
      <KBArticleEditor
        articleId="article-1"
        userId="user-1"
      />
    );

    await waitFor(() => {
      expect(screen.getByText('Statistics')).toBeInTheDocument();
    });

    expect(screen.getByText('Views')).toBeInTheDocument();
    expect(screen.getByText('10')).toBeInTheDocument();
    expect(screen.getByText('Helpful')).toBeInTheDocument();
    expect(screen.getByText('5')).toBeInTheDocument();
    expect(screen.getByText('Not helpful')).toBeInTheDocument();
    expect(screen.getByText('2')).toBeInTheDocument();
  });

  it('renders tag manager for article tagging', async () => {
    render(
      <KBArticleEditor
        articleId="article-1"
        userId="user-1"
      />
    );

    await waitFor(() => {
      expect(screen.getByTestId('tag-manager')).toBeInTheDocument();
    });

    // 'Tags' appears both as the card heading and inside the TagManager stub.
    expect(screen.getAllByText('Tags').length).toBeGreaterThanOrEqual(1);
  });

  it('wraps DocumentEditor component for content editing', async () => {
    render(
      <KBArticleEditor
        articleId="article-1"
        userId="user-1"
      />
    );

    await waitFor(() => {
      expect(screen.getByTestId('document-editor')).toBeInTheDocument();
    });
  });

  it('renders article status badge', async () => {
    render(
      <KBArticleEditor
        articleId="article-1"
        userId="user-1"
      />
    );

    await waitFor(() => {
      expect(screen.getByText('Draft')).toBeInTheDocument();
    });
  });

  it('shows back button when onBack prop is provided', async () => {
    const onBack = vi.fn();

    render(
      <KBArticleEditor
        articleId="article-1"
        userId="user-1"
        onBack={onBack}
      />
    );

    fireEvent.click(await screen.findByRole('button', { name: 'backTo.knowledgeBase' }));
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  describe('leaving edit mode', () => {
    const collabProps = { articleId: 'article-1', userId: 'user-1', userName: 'User', tenantId: 'tenant-1' };
    const done = () => fireEvent.click(document.getElementById('kb-editor-done')!);

    it('offers no status or delete action while editing', async () => {
      render(<KBArticleEditor {...collabProps} onDone={vi.fn()} />);
      await screen.findByTestId('collab-editor');
      for (const name of ['Publish', 'Submit for review', 'Archive', 'Delete permanently']) {
        expect(screen.queryByRole('button', { name })).toBeNull();
      }
    });

    it('mounts no editor for someone who may not edit, and hands over instead', async () => {
      const { getArticle } = await import('../../actions/kbArticleActions');
      vi.mocked(getArticle).mockResolvedValueOnce({
        ...mockArticle,
        permissions: { canEdit: false, canChangeStatus: false, canDelete: false },
      } as any);
      const onEditDenied = vi.fn();
      const onLiveDocumentChange = vi.fn();
      render(<KBArticleEditor {...collabProps} onEditDenied={onEditDenied} onLiveDocumentChange={onLiveDocumentChange} />);

      await waitFor(() => expect(onEditDenied).toHaveBeenCalledTimes(1));
      expect(onLiveDocumentChange).not.toHaveBeenCalledWith(expect.any(String));
      expect(editorMocks.mounts).toBe(0);
      expect(document.getElementById('kb-editor-save')).toBeNull();
    });

    it('reports the live document only while the live editor is in use', async () => {
      const onLiveDocumentChange = vi.fn();
      const { unmount } = render(<KBArticleEditor {...collabProps} onLiveDocumentChange={onLiveDocumentChange} />);
      await screen.findByTestId('collab-editor');
      expect(onLiveDocumentChange).toHaveBeenLastCalledWith('doc-1');

      act(() => editorMocks.emitCollabStatus!('disconnected'));
      await screen.findByTestId('document-editor');
      expect(onLiveDocumentChange).toHaveBeenLastCalledWith(null);
      unmount();

      // Closing the live editor leaves it reported: that is what the page acts on.
      onLiveDocumentChange.mockClear();
      const live = render(<KBArticleEditor {...collabProps} onLiveDocumentChange={onLiveDocumentChange} />);
      await screen.findByTestId('collab-editor');
      live.unmount();
      expect(onLiveDocumentChange).toHaveBeenLastCalledWith('doc-1');

      onLiveDocumentChange.mockClear();
      render(<KBArticleEditor articleId="article-1" userId="user-1" onLiveDocumentChange={onLiveDocumentChange} />);
      await screen.findByTestId('document-editor');
      expect(onLiveDocumentChange).not.toHaveBeenCalledWith(expect.any(String));
    });

    it('Done leaves a body that could not be loaded alone and stores the details', async () => {
      const { updateArticle } = await import('../../actions/kbArticleActions');
      const { syncCollabSnapshot } = await import('../../actions/collaborativeEditingActions');
      const { updateBlockContent } = await import('../../actions/documentBlockContentActions');
      vi.mocked(syncCollabSnapshot).mockResolvedValue({ success: false, message: 'room is empty' } as any);
      editorMocks.collabLoadedCleanly = false;
      const onDone = vi.fn();
      render(<KBArticleEditor {...collabProps} onDone={onDone} />);
      await screen.findByTestId('collab-editor');
      fireEvent.change(screen.getByDisplayValue('Test Article'), { target: { value: 'New title' } });
      done();

      await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
      expect(syncCollabSnapshot).not.toHaveBeenCalled();
      expect(updateBlockContent).not.toHaveBeenCalled();
      expect(updateArticle).toHaveBeenCalledWith('article-1', { title: 'New title' });
    });

    it('ignores an answer that arrives after the editor was left', async () => {
      const { getArticle } = await import('../../actions/kbArticleActions');
      let answer!: (value: unknown) => void;
      vi.mocked(getArticle).mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }) as any);
      const onEditDenied = vi.fn();
      const { unmount } = render(<KBArticleEditor {...collabProps} onEditDenied={onEditDenied} />);
      unmount();
      await act(async () => answer({ ...mockArticle, permissions: { canEdit: false, canChangeStatus: false, canDelete: false } }));
      expect(onEditDenied).not.toHaveBeenCalled();
    });

    it('Done stores the text and the changed details, then leaves', async () => {
      const { updateArticle } = await import('../../actions/kbArticleActions');
      const { syncCollabSnapshot } = await import('../../actions/collaborativeEditingActions');
      const onDone = vi.fn();
      render(<KBArticleEditor {...collabProps} onDone={onDone} />);
      await screen.findByTestId('collab-editor');
      fireEvent.change(screen.getByDisplayValue('Test Article'), { target: { value: 'New title' } });
      done();

      await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
      expect(syncCollabSnapshot).toHaveBeenCalledWith('doc-1');
      expect(updateArticle).toHaveBeenCalledWith('article-1', { title: 'New title' });
    });

    it('Done stays in edit mode when the text cannot be stored', async () => {
      const { syncCollabSnapshot } = await import('../../actions/collaborativeEditingActions');
      vi.mocked(syncCollabSnapshot).mockRejectedValue(new Error('boom'));
      const onDone = vi.fn();
      render(<KBArticleEditor {...collabProps} onDone={onDone} />);
      await screen.findByTestId('collab-editor');
      done();

      await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Failed to save article content'));
      expect(onDone).not.toHaveBeenCalled();
      expect(screen.getByTestId('collab-editor')).toBeInTheDocument();
    });

    it('Done stays in edit mode when the details are refused', async () => {
      const { updateArticle } = await import('../../actions/kbArticleActions');
      vi.mocked(updateArticle).mockResolvedValueOnce({ permissionError: 'Permission denied' } as any);
      const onDone = vi.fn();
      render(<KBArticleEditor {...collabProps} onDone={onDone} />);
      await screen.findByTestId('collab-editor');
      done();

      await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Failed to save article'));
      expect(onDone).not.toHaveBeenCalled();
    });

    it('Done stays in edit mode when a detail was changed while the save was in flight', async () => {
      const { updateArticle } = await import('../../actions/kbArticleActions');
      let finish!: (value: unknown) => void;
      vi.mocked(updateArticle).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }) as any);
      const onDone = vi.fn();
      render(<KBArticleEditor {...collabProps} onDone={onDone} />);
      await screen.findByTestId('collab-editor');
      done();
      await waitFor(() => expect(updateArticle).toHaveBeenCalled());
      fireEvent.change(screen.getByDisplayValue('Test Article'), { target: { value: 'Typed late' } });
      await act(async () => finish(mockArticle));

      expect(onDone).not.toHaveBeenCalled();
      expect(screen.getByDisplayValue('Typed late')).toBeInTheDocument();
    });

    it('asks before the back arrow drops changed details', async () => {
      const onBack = vi.fn();
      render(
        <UnsavedChangesProvider>
          <KBArticleEditor {...collabProps} onBack={onBack} />
        </UnsavedChangesProvider>
      );
      await screen.findByTestId('collab-editor');
      fireEvent.change(screen.getByDisplayValue('Test Article'), { target: { value: 'New title' } });
      fireEvent.click(screen.getByRole('button', { name: 'backTo.knowledgeBase' }));
      expect(onBack).not.toHaveBeenCalled();
      fireEvent.click(await screen.findByRole('button', { name: 'Leave without saving' }));
      expect(onBack).toHaveBeenCalledTimes(1);
    });
  });

  describe('combined Save', () => {
    const collabProps = { articleId: 'article-1', userId: 'user-1', userName: 'User', tenantId: 'tenant-1' };
    const fallbackProps = { articleId: 'article-1', userId: 'user-1' };

    beforeEach(async () => {
      const actions = await import('../../actions/kbArticleActions');
      const collab = await import('../../actions/collaborativeEditingActions');
      const blocks = await import('../../actions/documentBlockContentActions');
      vi.mocked(actions.getArticle).mockClear();
      vi.mocked(actions.updateArticle).mockClear();
      vi.mocked(collab.syncCollabSnapshot).mockReset().mockResolvedValue({ success: true } as any);
      vi.mocked(blocks.updateBlockContent).mockReset().mockResolvedValue({ success: true } as any);
      vi.mocked(actions.updateArticle).mockResolvedValue(mockArticle as any);
      vi.mocked(toast.success).mockClear();
      vi.mocked(toast.error).mockClear();
      editorMocks.mounts = 0;
      editorMocks.fallbackDirty = false;
      editorMocks.fallbackLoadedCleanly = true;
      editorMocks.emitCollabStatus = null;
    });

    it('collab: flushes content then metadata, without remounting the editor or reloading', async () => {
      const { getArticle, updateArticle } = await import('../../actions/kbArticleActions');
      const { syncCollabSnapshot } = await import('../../actions/collaborativeEditingActions');
      const order: string[] = [];
      vi.mocked(syncCollabSnapshot).mockImplementation(async () => {
        order.push('sync');
        return { success: true } as any;
      });
      vi.mocked(updateArticle).mockImplementation(async () => {
        order.push('update');
        return { ...mockArticle, slug: 'new-slug' } as any;
      });

      render(<KBArticleEditor {...collabProps} />);
      const editorEl = await screen.findByTestId('collab-editor');
      // Change metadata while content is (notionally) unsaved.
      fireEvent.change(screen.getByDisplayValue('test-article'), { target: { value: 'new-slug' } });
      vi.mocked(getArticle).mockClear();

      fireEvent.click(document.getElementById('kb-editor-save')!);
      await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Article saved'));

      expect(order).toEqual(['sync', 'update']);
      expect(vi.mocked(updateArticle)).toHaveBeenCalledWith('article-1', { slug: 'new-slug' });
      expect(getArticle).not.toHaveBeenCalled();
      expect(screen.getByTestId('collab-editor')).toBe(editorEl);
      expect(editorMocks.mounts).toBe(1);
      expect(screen.queryByRole('status')).toBeNull();
    });

    it('aborts without updating metadata when the content flush fails (rejects)', async () => {
      const { updateArticle } = await import('../../actions/kbArticleActions');
      const { syncCollabSnapshot } = await import('../../actions/collaborativeEditingActions');
      vi.mocked(syncCollabSnapshot).mockRejectedValue(new Error('boom'));

      render(<KBArticleEditor {...collabProps} />);
      await screen.findByTestId('collab-editor');
      fireEvent.click(document.getElementById('kb-editor-save')!);

      await waitFor(() =>
        expect(toast.error).toHaveBeenCalledWith('Failed to save article content')
      );
      expect(updateArticle).not.toHaveBeenCalled();
      expect(toast.success).not.toHaveBeenCalled();
    });

    it('aborts without updating metadata when sync reports failure and no editor JSON can be written', async () => {
      const { updateArticle } = await import('../../actions/kbArticleActions');
      const { syncCollabSnapshot } = await import('../../actions/collaborativeEditingActions');
      const { updateBlockContent } = await import('../../actions/documentBlockContentActions');
      vi.mocked(syncCollabSnapshot).mockResolvedValue({ success: false, message: 'nope' } as any);
      vi.mocked(updateBlockContent).mockResolvedValue({ actionError: 'denied' } as any);

      render(<KBArticleEditor {...collabProps} />);
      await screen.findByTestId('collab-editor');
      fireEvent.click(document.getElementById('kb-editor-save-bottom')!);

      await waitFor(() =>
        expect(toast.error).toHaveBeenCalledWith('Failed to save article content')
      );
      expect(updateArticle).not.toHaveBeenCalled();
    });

    it('fallback: saves content through the DocumentEditor controller, then updates metadata; no save-document-button', async () => {
      const { updateArticle } = await import('../../actions/kbArticleActions');
      const { updateBlockContent } = await import('../../actions/documentBlockContentActions');
      const { syncCollabSnapshot } = await import('../../actions/collaborativeEditingActions');

      editorMocks.fallbackDirty = true;
      render(<KBArticleEditor {...fallbackProps} />);
      const editorEl = await screen.findByTestId('document-editor');
      expect(document.getElementById('save-document-button')).toBeNull();

      fireEvent.change(screen.getByDisplayValue('Test Article'), { target: { value: 'Renamed' } });
      fireEvent.click(document.getElementById('kb-editor-save')!);

      await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Article saved'));
      expect(updateBlockContent).toHaveBeenCalledWith('doc-1', {
        block_data: JSON.stringify(editorMocks.fallbackJson),
        user_id: 'user-1',
      });
      expect(syncCollabSnapshot).not.toHaveBeenCalled();
      expect(updateArticle).toHaveBeenCalledWith('article-1', { title: 'Renamed' });
      expect(vi.mocked(updateBlockContent).mock.invocationCallOrder[0]).toBeLessThan(
        vi.mocked(updateArticle).mock.invocationCallOrder[0]
      );
      expect(screen.getByTestId('document-editor')).toBe(editorEl);
      expect(editorMocks.mounts).toBe(1);
    });

    it('fallback: a failed content write aborts before updateArticle', async () => {
      const { updateArticle } = await import('../../actions/kbArticleActions');
      const { updateBlockContent } = await import('../../actions/documentBlockContentActions');
      vi.mocked(updateBlockContent).mockResolvedValue({ actionError: 'bad' } as any);

      editorMocks.fallbackDirty = true;
      render(<KBArticleEditor {...fallbackProps} />);
      await screen.findByTestId('document-editor');
      fireEvent.click(document.getElementById('kb-editor-save-bottom')!);

      await waitFor(() =>
        expect(toast.error).toHaveBeenCalledWith('Failed to save article content')
      );
      expect(updateArticle).not.toHaveBeenCalled();
    });

    it('fallback: a metadata-only Save after a body parse failure never writes content', async () => {
      const { updateArticle } = await import('../../actions/kbArticleActions');
      const { updateBlockContent } = await import('../../actions/documentBlockContentActions');
      editorMocks.fallbackLoadedCleanly = false;

      render(<KBArticleEditor {...fallbackProps} />);
      await screen.findByTestId('document-editor');
      fireEvent.change(screen.getByDisplayValue('Test Article'), { target: { value: 'Renamed' } });
      fireEvent.click(document.getElementById('kb-editor-save')!);

      await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Article saved'));
      expect(updateBlockContent).not.toHaveBeenCalled();
      expect(updateArticle).toHaveBeenCalledWith('article-1', { title: 'Renamed' });
    });

    it('fallback: an edit made over a body that failed to parse is still not written', async () => {
      const { updateBlockContent } = await import('../../actions/documentBlockContentActions');
      editorMocks.fallbackLoadedCleanly = false;
      editorMocks.fallbackDirty = true;

      render(<KBArticleEditor {...fallbackProps} />);
      await screen.findByTestId('document-editor');
      fireEvent.click(document.getElementById('kb-editor-save')!);

      await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Article saved'));
      expect(updateBlockContent).not.toHaveBeenCalled();
    });

    it('collab: the provider\'s initial "disconnected" before its first connect does not switch to fallback', async () => {
      editorMocks.collabMountStatuses = ['disconnected'];
      render(<KBArticleEditor {...collabProps} />);
      await screen.findByTestId('collab-editor');
      expect(screen.queryByTestId('document-editor')).toBeNull();
      // A connection that never comes still falls back once the timeout passes.
      await waitFor(() => expect(screen.getByTestId('document-editor')).toBeInTheDocument(), { timeout: 3500 });
    });

    it('collab: a slow article load does not use up the connection timeout', async () => {
      const { getArticle } = await import('../../actions/kbArticleActions');
      vi.mocked(getArticle).mockImplementationOnce(
        () => new Promise((resolve) => setTimeout(() => resolve(mockArticle as any), 2500))
      );
      render(<KBArticleEditor {...collabProps} />);
      await screen.findByTestId('collab-editor', {}, { timeout: 4000 });
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(screen.queryByTestId('document-editor')).toBeNull();
    });

    it('fallback after a collab disconnect with no live JSON: seeds from the stored body, and a metadata-only Save leaves it unchanged', async () => {
      const { updateArticle } = await import('../../actions/kbArticleActions');
      const { updateBlockContent, getBlockContent } = await import('../../actions/documentBlockContentActions');
      const { syncCollabSnapshot } = await import('../../actions/collaborativeEditingActions');
      const stored = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'stored later by autosave' }] }] };
      vi.mocked(getBlockContent).mockResolvedValue({ block_data: stored } as any);

      render(<KBArticleEditor {...collabProps} />);
      await screen.findByTestId('collab-editor');
      editorMocks.noLiveJson = true;
      act(() => editorMocks.emitCollabStatus!('disconnected'));
      await screen.findByTestId('document-editor');
      expect(getBlockContent).toHaveBeenCalledWith('doc-1');
      expect(editorMocks.fallbackInitial).toEqual(stored);

      fireEvent.change(screen.getByDisplayValue('test-article'), { target: { value: 'new-slug' } });
      fireEvent.click(document.getElementById('kb-editor-save')!);

      await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Article saved'));
      expect(updateBlockContent).not.toHaveBeenCalled();
      expect(syncCollabSnapshot).not.toHaveBeenCalled();
      expect(updateArticle).toHaveBeenCalledWith('article-1', { slug: 'new-slug' });
    });

    it('no live JSON and the stored body cannot be fetched: stays collaborative rather than show the page-load body', async () => {
      const { getBlockContent } = await import('../../actions/documentBlockContentActions');
      vi.mocked(getBlockContent).mockResolvedValue({ actionError: 'boom' } as any);
      render(<KBArticleEditor {...collabProps} />);
      await screen.findByTestId('collab-editor');
      editorMocks.noLiveJson = true;
      act(() => editorMocks.emitCollabStatus!('disconnected'));
      await waitFor(() => expect(toast.error).toHaveBeenCalled());
      expect(screen.queryByTestId('document-editor')).toBeNull();
      expect(screen.getByTestId('collab-editor')).toBeInTheDocument();
    });

    describe('collab connection loss vs. planned reconnect', () => {
      const pageLoad = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'page-load body' }] }] };
      const collabPara = { type: 'paragraph', content: [{ type: 'text', text: 'typed in collab' }] };
      const fallbackPara = { type: 'paragraph', content: [{ type: 'text', text: 'typed in fallback' }] };

      beforeEach(async () => {
        const { getArticle } = await import('../../actions/kbArticleActions');
        const { getBlockContent } = await import('../../actions/documentBlockContentActions');
        vi.mocked(getArticle).mockResolvedValue({ ...mockArticle, block_data: pageLoad } as any);
        // A drop reads the stored body as its baseline; don't inherit an earlier test's mock.
        vi.mocked(getBlockContent).mockReset().mockResolvedValue(null as any);
      });
      afterEach(async () => {
        const { getArticle } = await import('../../actions/kbArticleActions');
        vi.mocked(getArticle).mockResolvedValue(mockArticle as any);
      });

      it('a real drop seeds the fallback with the collab content; a further edit + Save writes both, never the page-load body alone', async () => {
        const { updateBlockContent } = await import('../../actions/documentBlockContentActions');
        editorMocks.collabJson = { type: 'doc', content: [...pageLoad.content, collabPara] };

        render(<KBArticleEditor {...collabProps} />);
        await screen.findByTestId('collab-editor');
        act(() => editorMocks.emitCollabStatus!('disconnected'));
        await screen.findByTestId('document-editor');
        expect(editorMocks.fallbackInitial).toEqual(editorMocks.collabJson);

        editorMocks.fallbackTyped = [fallbackPara];
        editorMocks.fallbackDirty = true;
        fireEvent.click(document.getElementById('kb-editor-save')!);
        await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Article saved'));

        const written = JSON.parse(vi.mocked(updateBlockContent).mock.calls[0][1].block_data as string);
        expect(written.content).toEqual([...pageLoad.content, collabPara, fallbackPara]);
      });

      it('a real drop followed by Save with no further typing still persists the unsynced collab content', async () => {
        const { updateBlockContent } = await import('../../actions/documentBlockContentActions');
        editorMocks.collabJson = { type: 'doc', content: [...pageLoad.content, collabPara] };
        // The drop happened with edits the server had not acknowledged.
        editorMocks.hasUnsynced = true;
        editorMocks.unsaved = true;

        render(<KBArticleEditor {...collabProps} />);
        await screen.findByTestId('collab-editor');
        act(() => editorMocks.emitCollabStatus!('disconnected'));
        await screen.findByTestId('document-editor');
        expect(editorMocks.fallbackDirty).toBe(false);

        fireEvent.click(document.getElementById('kb-editor-save')!);
        await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Article saved'));
        expect(updateBlockContent).toHaveBeenCalledTimes(1);
        const written = JSON.parse(vi.mocked(updateBlockContent).mock.calls[0][1].block_data as string);
        expect(written.content).toEqual([...pageLoad.content, collabPara]);

        // Now saved: a second Save with no edits does not write again.
        await waitFor(() => expect((document.getElementById('kb-editor-save') as HTMLButtonElement).disabled).toBe(false));
        fireEvent.click(document.getElementById('kb-editor-save')!);
        await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(2));
        expect(updateBlockContent).toHaveBeenCalledTimes(1);
      });

      it('a seeded body that did not load cleanly is still never written', async () => {
        const { updateBlockContent } = await import('../../actions/documentBlockContentActions');
        editorMocks.fallbackLoadedCleanly = false;
        render(<KBArticleEditor {...collabProps} />);
        await screen.findByTestId('collab-editor');
        act(() => editorMocks.emitCollabStatus!('disconnected'));
        await screen.findByTestId('document-editor');
        fireEvent.click(document.getElementById('kb-editor-save')!);
        await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Article saved'));
        expect(updateBlockContent).not.toHaveBeenCalled();
      });

      it('planned renewal / brief drop (reconnecting, then connected) keeps the collaborative editor mounted', async () => {
        render(<KBArticleEditor {...collabProps} />);
        const collabEl = await screen.findByTestId('collab-editor');
        const mountsBefore = editorMocks.mounts;

        act(() => editorMocks.emitCollabStatus!('reconnecting'));
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(screen.queryByTestId('document-editor')).toBeNull();
        act(() => editorMocks.emitCollabStatus!('connected'));
        await new Promise((resolve) => setTimeout(resolve, 50));

        expect(screen.queryByTestId('document-editor')).toBeNull();
        expect(screen.getByTestId('collab-editor')).toBe(collabEl);
        expect(editorMocks.mounts).toBe(mountsBefore);
      });

      it('a drop that never reconnects (grace expired -> disconnected) switches to fallback', async () => {
        render(<KBArticleEditor {...collabProps} />);
        await screen.findByTestId('collab-editor');
        act(() => editorMocks.emitCollabStatus!('reconnecting'));
        expect(screen.queryByTestId('document-editor')).toBeNull();
        act(() => editorMocks.emitCollabStatus!('disconnected'));
        await screen.findByTestId('document-editor');
      });
    });

    describe('unsynced, conflicting and reconnecting saves (alga-2026-0003231)', () => {
      const pageLoad = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'page-load body' }] }] };
      const storedBody = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'stored' }] }] };
      const coEditorBody = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'newer, by a co-editor' }] }] };
      const collabPara = { type: 'paragraph', content: [{ type: 'text', text: 'typed in collab' }] };
      const fallbackPara = { type: 'paragraph', content: [{ type: 'text', text: 'typed in fallback' }] };
      const conflictMessage =
        'A newer version of this article was saved by someone else. Your text is kept in the editor and has not been saved.';

      beforeEach(async () => {
        const { getArticle } = await import('../../actions/kbArticleActions');
        const { getBlockContent } = await import('../../actions/documentBlockContentActions');
        vi.mocked(getArticle).mockResolvedValue({ ...mockArticle, block_data: pageLoad } as any);
        vi.mocked(getBlockContent).mockReset().mockResolvedValue({ block_data: storedBody } as any);
        editorMocks.syncedBody = storedBody;
      });
      afterEach(async () => {
        const { getArticle } = await import('../../actions/kbArticleActions');
        vi.mocked(getArticle).mockResolvedValue(mockArticle as any);
      });

      const clickSave = () => fireEvent.click(document.getElementById('kb-editor-save')!);

      it('collab, never synced (refusal): Save writes nothing and does not touch metadata', async () => {
        const { updateArticle } = await import('../../actions/kbArticleActions');
        const { updateBlockContent } = await import('../../actions/documentBlockContentActions');
        const { syncCollabSnapshot } = await import('../../actions/collaborativeEditingActions');
        editorMocks.hasSynced = false;
        // The live document is empty and the snapshot is refused: the old
        // fallback wrote that empty editor JSON over the article.
        vi.mocked(syncCollabSnapshot).mockResolvedValue({ success: false, message: 'empty' } as any);

        render(<KBArticleEditor {...collabProps} />);
        await screen.findByTestId('collab-editor');
        clickSave();

        await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Failed to save article content'));
        expect(updateBlockContent).not.toHaveBeenCalled();
        expect(syncCollabSnapshot).not.toHaveBeenCalled();
        expect(updateArticle).not.toHaveBeenCalled();
        expect(toast.success).not.toHaveBeenCalled();
      });

      it('drop before the first sync: the fallback is seeded from the stored body, never the empty live document', async () => {
        const { updateBlockContent } = await import('../../actions/documentBlockContentActions');
        editorMocks.hasSynced = false;

        render(<KBArticleEditor {...collabProps} />);
        await screen.findByTestId('collab-editor');
        act(() => editorMocks.emitCollabStatus!('disconnected'));
        await screen.findByTestId('document-editor');
        expect(editorMocks.fallbackInitial).toEqual(storedBody);

        fireEvent.change(screen.getByDisplayValue('test-article'), { target: { value: 'new-slug' } });
        clickSave();
        await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Article saved'));
        expect(updateBlockContent).not.toHaveBeenCalled();
      });

      it('drop before the first sync and the stored body cannot be read: no editor is offered and Save writes nothing', async () => {
        const { updateArticle } = await import('../../actions/kbArticleActions');
        const { updateBlockContent, getBlockContent } = await import('../../actions/documentBlockContentActions');
        const { syncCollabSnapshot } = await import('../../actions/collaborativeEditingActions');
        editorMocks.hasSynced = false;
        vi.mocked(getBlockContent).mockResolvedValue({ actionError: 'boom' } as any);
        vi.mocked(syncCollabSnapshot).mockResolvedValue({ success: false, message: 'empty' } as any);

        render(<KBArticleEditor {...collabProps} />);
        await screen.findByTestId('collab-editor');
        act(() => editorMocks.emitCollabStatus!('disconnected'));
        await waitFor(() => expect(toast.error).toHaveBeenCalled());
        expect(screen.queryByTestId('document-editor')).toBeNull();

        clickSave();
        await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Failed to save article content'));
        expect(updateBlockContent).not.toHaveBeenCalled();
        expect(updateArticle).not.toHaveBeenCalled();
      });

      it('drop with nothing unsynced, a co-editor saved newer text, then a metadata-only Save: no body write, metadata still saves', async () => {
        const { updateArticle } = await import('../../actions/kbArticleActions');
        const { updateBlockContent, getBlockContent } = await import('../../actions/documentBlockContentActions');
        editorMocks.collabJson = storedBody;
        editorMocks.hasUnsynced = false;

        render(<KBArticleEditor {...collabProps} />);
        await screen.findByTestId('collab-editor');
        act(() => editorMocks.emitCollabStatus!('disconnected'));
        await screen.findByTestId('document-editor');
        // A co-editor's autosave lands after the drop.
        vi.mocked(getBlockContent).mockResolvedValue({ block_data: coEditorBody } as any);

        fireEvent.change(screen.getByDisplayValue('test-article'), { target: { value: 'new-slug' } });
        clickSave();
        await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Article saved'));
        expect(updateBlockContent).not.toHaveBeenCalled();
        expect(updateArticle).toHaveBeenCalledWith('article-1', { slug: 'new-slug' });
      });

      describe('drop with unsynced typing', () => {
        const dropWithUnsynced = async () => {
          editorMocks.collabJson = { type: 'doc', content: [...storedBody.content, collabPara] };
          editorMocks.hasUnsynced = true;
          editorMocks.unsaved = true;
          render(<KBArticleEditor {...collabProps} />);
          await screen.findByTestId('collab-editor');
          act(() => editorMocks.emitCollabStatus!('disconnected'));
          await screen.findByTestId('document-editor');
        };

        it('unchanged baseline: the typing is stored, and a second Save is not a false conflict', async () => {
          const { updateBlockContent, getBlockContent } = await import('../../actions/documentBlockContentActions');
          // The store behaves like a store: a write changes what is read back.
          vi.mocked(updateBlockContent).mockImplementation(async (_id: string, input: any) => {
            vi.mocked(getBlockContent).mockResolvedValue({ block_data: JSON.parse(input.block_data) } as any);
            return { success: true } as any;
          });
          await dropWithUnsynced();

          clickSave();
          await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Article saved'));
          expect(updateBlockContent).toHaveBeenCalledTimes(1);
          const written = JSON.parse(vi.mocked(updateBlockContent).mock.calls[0][1].block_data as string);
          expect(written.content).toEqual([...storedBody.content, collabPara]);

          editorMocks.fallbackTyped = [fallbackPara];
          editorMocks.fallbackDirty = true;
          await waitFor(() => expect((document.getElementById('kb-editor-save') as HTMLButtonElement).disabled).toBe(false));
          clickSave();
          await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(2));
          expect(toast.error).not.toHaveBeenCalled();
          expect(updateBlockContent).toHaveBeenCalledTimes(2);
        });

        it('changed baseline: conflict toast, no write, text kept in the editor, metadata not saved', async () => {
          const { updateArticle } = await import('../../actions/kbArticleActions');
          const { updateBlockContent, getBlockContent } = await import('../../actions/documentBlockContentActions');
          await dropWithUnsynced();
          const editorEl = screen.getByTestId('document-editor');
          vi.mocked(getBlockContent).mockResolvedValue({ block_data: coEditorBody } as any);

          fireEvent.change(screen.getByDisplayValue('test-article'), { target: { value: 'new-slug' } });
          clickSave();
          await waitFor(() => expect(toast.error).toHaveBeenCalledWith(conflictMessage));
          expect(updateBlockContent).not.toHaveBeenCalled();
          expect(updateArticle).not.toHaveBeenCalled();
          expect(toast.success).not.toHaveBeenCalled();
          expect(screen.getByTestId('document-editor')).toBe(editorEl);
          expect(editorMocks.fallbackInitial).toEqual({ type: 'doc', content: [...storedBody.content, collabPara] });
          expect(screen.getByDisplayValue('new-slug')).toBeInTheDocument();

          // Still marked unsaved: it is still refused, not silently dropped.
          await waitFor(() => expect((document.getElementById('kb-editor-save') as HTMLButtonElement).disabled).toBe(false));
          clickSave();
          await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(2));
          expect(updateBlockContent).not.toHaveBeenCalled();
        });

        it('the stored body cannot be read at Save: the text is kept and the write is refused as a conflict', async () => {
          const { updateBlockContent, getBlockContent } = await import('../../actions/documentBlockContentActions');
          await dropWithUnsynced();
          expect(editorMocks.fallbackInitial).toEqual({ type: 'doc', content: [...storedBody.content, collabPara] });

          vi.mocked(getBlockContent).mockResolvedValue({ actionError: 'boom' } as any);
          clickSave();
          await waitFor(() => expect(toast.error).toHaveBeenCalledWith(conflictMessage));
          expect(updateBlockContent).not.toHaveBeenCalled();
        });
      });

      describe('connection loss (alga-2027-0003953)', () => {
        const liveBody = { type: 'doc', content: [...storedBody.content, collabPara] };
        const drop = () => act(() => editorMocks.emitCollabStatus!('disconnected'));
        const mountLive = async (extra: Record<string, unknown> = {}) => {
          render(<KBArticleEditor {...collabProps} {...extra} />);
          await screen.findByTestId('collab-editor');
        };
        const saveEnabled = () =>
          waitFor(() => expect((document.getElementById('kb-editor-save') as HTMLButtonElement).disabled).toBe(false));

        it('a co-editor saves during the grace period: Save reports a conflict and writes nothing', async () => {
          const { updateBlockContent, getBlockContent } = await import('../../actions/documentBlockContentActions');
          editorMocks.collabJson = liveBody;
          editorMocks.hasUnsynced = true;
          editorMocks.unsaved = true;
          await mountLive();
          // Saved while this editor was still inside the reconnect window.
          vi.mocked(getBlockContent).mockResolvedValue({ block_data: coEditorBody } as any);
          drop();
          await screen.findByTestId('document-editor');

          clickSave();
          await waitFor(() => expect(toast.error).toHaveBeenCalledWith(conflictMessage));
          expect(updateBlockContent).not.toHaveBeenCalled();
        });

        it('a refused reconnect with no edits: a title-only Save writes the title and no body', async () => {
          const { updateArticle } = await import('../../actions/kbArticleActions');
          const { updateBlockContent } = await import('../../actions/documentBlockContentActions');
          editorMocks.collabJson = storedBody;
          // The provider resets its counter on every socket open, edit or not.
          editorMocks.hasUnsynced = true;
          await mountLive();
          drop();
          await screen.findByTestId('document-editor');

          fireEvent.change(screen.getByDisplayValue('Test Article'), { target: { value: 'New title' } });
          clickSave();
          await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Article saved'));
          expect(updateBlockContent).not.toHaveBeenCalled();
          expect(updateArticle).toHaveBeenCalledWith('article-1', { title: 'New title' });
        });

        it('shows the fallback with the live text at once, without waiting for the stored body', async () => {
          const { getBlockContent } = await import('../../actions/documentBlockContentActions');
          await mountLive();
          vi.mocked(getBlockContent).mockImplementation(() => new Promise(() => {}) as any);
          editorMocks.collabJson = liveBody; // the last typing before the drop
          drop();
          expect(screen.getByTestId('document-editor')).toBeInTheDocument();
          expect(editorMocks.fallbackInitial).toEqual(liveBody);
        });

        it('a co-editor saves between our write and our next Save: conflict', async () => {
          const { updateBlockContent, getBlockContent } = await import('../../actions/documentBlockContentActions');
          vi.mocked(updateBlockContent).mockImplementation(async () => {
            vi.mocked(getBlockContent).mockResolvedValue({ block_data: coEditorBody } as any);
            return { success: true } as any;
          });
          editorMocks.collabJson = liveBody;
          editorMocks.hasUnsynced = true;
          editorMocks.unsaved = true;
          await mountLive();
          drop();
          await screen.findByTestId('document-editor');
          clickSave();
          await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Article saved'));

          editorMocks.fallbackDirty = true;
          editorMocks.fallbackTyped = [fallbackPara];
          await saveEnabled();
          clickSave();
          await waitFor(() => expect(toast.error).toHaveBeenCalledWith(conflictMessage));
          expect(updateBlockContent).toHaveBeenCalledTimes(1);
        });

        it('hands the cursor to the fallback editor', async () => {
          editorMocks.collabJson = liveBody;
          editorMocks.liveSelection = { from: 7, to: 7 };
          await mountLive();
          drop();
          await screen.findByTestId('document-editor');
          expect(editorMocks.fallbackInitialSelection).toEqual({ from: 7, to: 7 });
        });

        it('carried text asks before leaving, and no longer does once saved', async () => {
          const onBack = vi.fn();
          editorMocks.collabJson = liveBody;
          editorMocks.hasUnsynced = true;
          editorMocks.unsaved = true;
          render(
            <UnsavedChangesProvider>
              <KBArticleEditor {...collabProps} onBack={onBack} />
            </UnsavedChangesProvider>
          );
          await screen.findByTestId('collab-editor');
          drop();
          await screen.findByTestId('document-editor');
          const back = () => fireEvent.click(screen.getByRole('button', { name: 'backTo.knowledgeBase' }));

          back();
          expect(onBack).not.toHaveBeenCalled();
          expect(await screen.findByRole('button', { name: 'Leave without saving' })).toBeInTheDocument();
          fireEvent.click(screen.getByRole('button', { name: 'Stay' }));

          clickSave();
          await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Article saved'));
          back();
          expect(onBack).toHaveBeenCalledTimes(1);
        });

        describe('before the first sync', () => {
          const heldFetch = async () => {
            const { getBlockContent } = await import('../../actions/documentBlockContentActions');
            let answer!: (value: unknown) => void;
            vi.mocked(getBlockContent).mockImplementation(
              () => new Promise((resolve) => { answer = resolve; }) as any
            );
            return (value: unknown) => act(async () => answer(value));
          };

          it('stays live when the connection is back by the time the stored body arrives', async () => {
            editorMocks.hasSynced = false;
            const answer = await heldFetch();
            await mountLive();
            drop();
            act(() => editorMocks.emitCollabStatus!('connected'));
            await answer({ block_data: storedBody });
            expect(screen.queryByTestId('document-editor')).toBeNull();
            expect(screen.getByTestId('collab-editor')).toBeInTheDocument();
          });

          it('uses the live text when it has synced by the time the stored body arrives', async () => {
            editorMocks.hasSynced = false;
            const answer = await heldFetch();
            await mountLive();
            drop();
            editorMocks.hasSynced = true;
            editorMocks.collabJson = liveBody;
            await answer({ block_data: storedBody });
            await screen.findByTestId('document-editor');
            expect(editorMocks.fallbackInitial).toEqual(liveBody);
          });
        });
      });

      describe('Save while reconnecting', () => {
        it('waitForSync resolving false: error toast, no "Article saved", no snapshot, no metadata', async () => {
          const { updateArticle } = await import('../../actions/kbArticleActions');
          const { syncCollabSnapshot } = await import('../../actions/collaborativeEditingActions');
          editorMocks.waitForSyncResult = false;

          render(<KBArticleEditor {...collabProps} />);
          await screen.findByTestId('collab-editor');
          act(() => editorMocks.emitCollabStatus!('reconnecting'));
          fireEvent.change(screen.getByDisplayValue('test-article'), { target: { value: 'new-slug' } });
          clickSave();

          await waitFor(() =>
            expect(toast.error).toHaveBeenCalledWith(
              'Your latest changes are not saved yet. Try again once the connection is restored.'
            )
          );
          expect(editorMocks.waitForSyncCalls).toBe(1);
          expect(toast.success).not.toHaveBeenCalled();
          expect(syncCollabSnapshot).not.toHaveBeenCalled();
          expect(updateArticle).not.toHaveBeenCalled();
        });

        it('waitForSync resolving true: the snapshot and metadata are saved', async () => {
          const { updateArticle } = await import('../../actions/kbArticleActions');
          const { syncCollabSnapshot } = await import('../../actions/collaborativeEditingActions');
          editorMocks.hasUnsynced = true;

          render(<KBArticleEditor {...collabProps} />);
          await screen.findByTestId('collab-editor');
          clickSave();

          await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Article saved'));
          expect(editorMocks.waitForSyncCalls).toBe(1);
          expect(syncCollabSnapshot).toHaveBeenCalledTimes(1);
          expect(updateArticle).toHaveBeenCalledTimes(1);
        });

        it('connected with nothing unsynced does not wait', async () => {
          render(<KBArticleEditor {...collabProps} />);
          await screen.findByTestId('collab-editor');
          clickSave();
          await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Article saved'));
          expect(editorMocks.waitForSyncCalls).toBe(0);
        });
      });
    });

    it('a failed content write keeps the editor and edits, shows the content error, and skips updateArticle', async () => {
      const { updateArticle } = await import('../../actions/kbArticleActions');
      const { updateBlockContent } = await import('../../actions/documentBlockContentActions');
      vi.mocked(updateBlockContent).mockResolvedValue({ actionError: 'bad' } as any);
      editorMocks.fallbackDirty = true;

      render(<KBArticleEditor {...fallbackProps} />);
      const editorEl = await screen.findByTestId('document-editor');
      fireEvent.change(screen.getByDisplayValue('Test Article'), { target: { value: 'Unsaved title' } });
      fireEvent.click(document.getElementById('kb-editor-save')!);

      await waitFor(() =>
        expect(toast.error).toHaveBeenCalledWith('Failed to save article content')
      );
      expect(updateArticle).not.toHaveBeenCalled();
      expect(screen.getByTestId('document-editor')).toBe(editorEl);
      expect(screen.getByDisplayValue('Unsaved title')).toBeInTheDocument();
    });

    it('keeps the saved client restriction in state so a later change back is still sent', async () => {
      const { getArticle, updateArticle } = await import('../../actions/kbArticleActions');
      vi.mocked(getArticle).mockResolvedValue({
        ...mockArticle,
        audience: 'client',
        client_scope: 'restricted',
        client_ids: ['c1'],
      } as any);
      // The real action returns the bare kb_articles row: no client_ids.
      vi.mocked(updateArticle).mockImplementation(async (_id: string, updates: any) => ({
        ...mockArticle,
        audience: 'client',
        client_scope: updates.clientScope ?? 'restricted',
      }) as any);

      render(<KBArticleEditor {...collabProps} />);
      await screen.findByTestId('client-picker');
      // The picker shows the restriction the article loaded with.
      await waitFor(() => expect(screen.getByTestId('client-picker-value')).toHaveTextContent('c1'));

      fireEvent.click(document.getElementById('pick-c2')!);
      fireEvent.click(document.getElementById('kb-editor-save')!);
      await waitFor(() => expect(updateArticle).toHaveBeenCalledTimes(1));
      expect(vi.mocked(updateArticle).mock.calls[0]).toEqual([
        'article-1',
        { clientScope: 'restricted', clientIds: ['c2'] },
      ]);
      await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1));

      fireEvent.click(document.getElementById('pick-c1')!);
      fireEvent.click(document.getElementById('kb-editor-save')!);
      await waitFor(() => expect(updateArticle).toHaveBeenCalledTimes(2));
      expect(vi.mocked(updateArticle).mock.calls[1]).toEqual([
        'article-1',
        { clientScope: 'restricted', clientIds: ['c1'] },
      ]);
      vi.mocked(getArticle).mockResolvedValue(mockArticle as any);
    });

    it.each([
      ['collab', collabProps, 'collab-editor'],
      ['fallback', fallbackProps, 'document-editor'],
    ])('%s: both Save buttons exist and each triggers the combined save', async (_mode, props, testId) => {
      const { updateArticle } = await import('../../actions/kbArticleActions');

      render(<KBArticleEditor {...(props as any)} />);
      await screen.findByTestId(testId);
      expect(document.getElementById('kb-editor-save-content')).toBeNull();

      for (const id of ['kb-editor-save', 'kb-editor-save-bottom']) {
        vi.mocked(updateArticle).mockClear();
        const button = document.getElementById(id);
        expect(button).not.toBeNull();
        fireEvent.click(button!);
        await waitFor(() => expect(updateArticle).toHaveBeenCalledTimes(1));
        await waitFor(() => expect((document.getElementById(id) as HTMLButtonElement).disabled).toBe(false));
      }
    });
  });

  it.each([
    ['board-b-hardware', 'Hardware'],
    ['board-b-printer', 'Hardware / Printer'],
  ])('T296: displays stored alias %s without changing metadata when the representative changes', async (categoryId, label) => {
    const { getArticle, updateArticle } = await import('../../actions/kbArticleActions');
    vi.mocked(getArticle).mockResolvedValueOnce({ ...mockArticle, category_id: categoryId });
    const props = { articleId: 'article-1', userId: 'user-1' };
    const { rerender } = render(<KBArticleEditor {...props} categories={[
      { id: 'board-c-copy', name: label, aliasIds: [categoryId] }, { id: 'custom', name: 'Custom' },
    ]} />);
    await screen.findByText(label);
    // Loading a second board can choose a different representative while the editor is open.
    rerender(<KBArticleEditor {...props} categories={[
      { id: 'board-a-copy', name: label, aliasIds: [categoryId] }, { id: 'custom', name: 'Custom' },
    ]} />);
    const select = document.getElementById('kb-editor-category')!;
    expect(select).toHaveTextContent(label);
    expect(updateArticle).not.toHaveBeenCalled();
    fireEvent.change(screen.getByDisplayValue('Test Article'), { target: { value: 'Updated title' } });
    await userEvent.click(document.getElementById('kb-editor-save')!);
    await waitFor(() => expect(updateArticle).toHaveBeenCalledWith('article-1', { title: 'Updated title' }));
  });

  it('T296: a deliberate new category selection still saves its id', async () => {
    const { getArticle, updateArticle } = await import('../../actions/kbArticleActions');
    vi.mocked(getArticle).mockResolvedValueOnce({ ...mockArticle, category_id: 'board-b-copy' });
    render(<KBArticleEditor articleId="article-1" userId="user-1" categories={[
      { id: 'board-a-copy', name: 'Hardware', aliasIds: ['board-b-copy'] },
      { id: 'custom', name: 'Custom' },
    ]} />);
    await screen.findByText('Hardware');
    await userEvent.click(document.getElementById('kb-editor-category')!);
    expect(screen.getAllByRole('option', { name: 'Hardware', exact: true })).toHaveLength(1);
    await userEvent.click(screen.getByRole('option', { name: 'Custom', exact: true }));
    await userEvent.click(document.getElementById('kb-editor-save')!);
    await waitFor(() => expect(updateArticle).toHaveBeenCalledWith('article-1', { categoryId: 'custom' }));
  });
});
