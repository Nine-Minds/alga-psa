/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import KnowledgeBasePage from './KnowledgeBasePage';

const mocks = vi.hoisted(() => ({
  navigation: { search: '', router: { push: vi.fn(), replace: vi.fn(), back: vi.fn() } },
  getArticlesWithTags: vi.fn(),
  createArticle: vi.fn(),
  syncCollabSnapshot: vi.fn(),
  toastError: vi.fn(),
  editorProps: null as any,
  readerProps: null as any,
  listProps: null as any,
  reviewProps: null as any,
}));
const { navigation, getArticlesWithTags, createArticle, syncCollabSnapshot, toastError } = mocks;

vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  // Stable singleton: a fresh ref per hook call re-fires effects keyed on it.
  const translation = {
    t: (key: string, fallback?: string | { defaultValue?: string }) =>
      (typeof fallback === 'string' ? fallback : fallback?.defaultValue) ?? key,
  };
  return { useTranslation: () => translation };
});

vi.mock('next/navigation', () => ({
  useRouter: () => mocks.navigation.router,
  useSearchParams: () => new URLSearchParams(mocks.navigation.search),
  usePathname: () => '/msp/knowledge-base',
}));

vi.mock('react-hot-toast', () => ({ toast: { error: mocks.toastError, success: vi.fn() } }));

vi.mock('@alga-psa/user-composition/actions', () => ({
  getCurrentUser: vi.fn().mockResolvedValue({ user_id: 'user-1', first_name: 'Mad', last_name: 'Hatter', tenant: 'tenant-1' }),
}));

vi.mock('../../actions/kbArticleActions', () => ({
  createArticle: mocks.createArticle,
  getArticlesWithTags: mocks.getArticlesWithTags,
  getKnowledgeBaseCategories: vi.fn().mockResolvedValue([]),
}));
vi.mock('../../actions/collaborativeEditingActions', () => ({ syncCollabSnapshot: mocks.syncCollabSnapshot }));

vi.mock('./KBArticleEditor', () => ({
  default: (props: any) => {
    mocks.editorProps = props;
    return <div data-testid="editor" />;
  },
}));
vi.mock('./KBArticleReader', () => ({
  default: (props: any) => {
    mocks.readerProps = props;
    return <div data-testid="reader" />;
  },
}));
vi.mock('./KBArticleFilters', () => ({ default: () => null }));
vi.mock('./KBReviewDashboard', () => ({
  default: (props: any) => {
    mocks.reviewProps = props;
    return null;
  },
}));
vi.mock('./KBImportDialog', () => ({ default: () => null }));
vi.mock('./KBArticleList', () => ({
  default: (props: any) => {
    mocks.listProps = props;
    return (
      <ul>
        {props.articles.map((article: any) => <li key={article.article_id}>{article.document_name}</li>)}
      </ul>
    );
  },
}));

const ALL = { canCreate: true, canUpdate: true, canDelete: true };
const listing = (documentName: string, permissions = ALL) => ({
  articles: [{ article_id: 'article-1', document_name: documentName }],
  total: 1,
  totalPages: 1,
  articleTags: {},
  availableTags: [],
  permissions,
});
const READ_URL = '/msp/knowledge-base?article=article-1';
const EDIT_URL = '/msp/knowledge-base?article=article-1&mode=edit';

describe('KnowledgeBasePage', () => {
  let rerenderPage: () => void;
  const renderPage = (search = '') => {
    navigation.search = search;
    const view = render(<KnowledgeBasePage />);
    rerenderPage = () => view.rerender(<KnowledgeBasePage />);
  };
  const goTo = (search: string) => {
    navigation.search = search;
    rerenderPage();
  };

  beforeEach(() => {
    vi.clearAllMocks();
    getArticlesWithTags.mockResolvedValue(listing('Old title'));
    syncCollabSnapshot.mockResolvedValue({ success: true });
  });
  afterEach(cleanup);

  it('refetches the list when a link closes the article', async () => {
    renderPage();
    await screen.findByText('Old title');

    goTo('article=article-1&mode=edit');
    await screen.findByTestId('editor');
    const fetchesBefore = getArticlesWithTags.mock.calls.length;

    // The article is renamed, then the breadcrumb drops ?article= without calling onBack.
    getArticlesWithTags.mockResolvedValue(listing('New title'));
    goTo('');

    await screen.findByText('New title');
    await waitFor(() => expect(getArticlesWithTags).toHaveBeenCalledTimes(fetchesBefore + 1));
  });

  it('opens an article for reading; only mode=edit mounts the editor', async () => {
    renderPage('article=article-1');
    expect(screen.getByTestId('reader')).toBeInTheDocument();
    expect(screen.queryByTestId('editor')).toBeNull();
    expect(getArticlesWithTags).not.toHaveBeenCalled();

    goTo('article=article-1&mode=edit');
    expect(await screen.findByTestId('editor')).toBeInTheDocument();
    expect(screen.queryByTestId('reader')).toBeNull();
  });

  it('opens list rows and review dashboard links for reading, and Edit for editing', async () => {
    renderPage();
    await screen.findByText('Old title');
    act(() => mocks.listProps.onOpen({ article_id: 'article-1' }));
    expect(navigation.router.push).toHaveBeenLastCalledWith(READ_URL);
    act(() => mocks.listProps.onEdit({ article_id: 'article-1' }));
    expect(navigation.router.push).toHaveBeenLastCalledWith(EDIT_URL);

    cleanup();
    render(<KnowledgeBasePage activeTab="review" />);
    act(() => mocks.reviewProps.onEditArticle({ article_id: 'article-1' }));
    expect(navigation.router.push).toHaveBeenLastCalledWith(READ_URL);
    act(() => mocks.reviewProps.onReviewArticle({ article_id: 'article-1' }));
    expect(navigation.router.push).toHaveBeenLastCalledWith(READ_URL);
  });

  it('opens a new article directly in edit mode', async () => {
    createArticle.mockResolvedValue({ article_id: 'article-1' });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'New article' }));
    await waitFor(() => expect(navigation.router.push).toHaveBeenCalledWith(EDIT_URL, { scroll: false }));
  });

  it('reports a refused new article and stays on the list', async () => {
    createArticle.mockResolvedValue({ permissionError: 'You may not create articles', messageKey: 'x' });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'New article' }));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith('You may not create articles'));
    expect(navigation.router.push).not.toHaveBeenCalled();
  });

  it('hides New article and Import from someone who may not create', async () => {
    getArticlesWithTags.mockResolvedValue(listing('Old title', { canCreate: false, canUpdate: false, canDelete: false }));
    renderPage();
    await screen.findByText('Old title');
    expect(document.getElementById('kb-new-article')).toBeNull();
    expect(document.getElementById('kb-import-articles')).toBeNull();
    expect(mocks.listProps.onCreateNew).toBeUndefined();
    expect(mocks.listProps.permissions).toEqual({ canCreate: false, canUpdate: false, canDelete: false });
  });

  it('does not take a refused list for data', async () => {
    getArticlesWithTags.mockResolvedValue({ permissionError: 'Permission denied', messageKey: 'x' });
    renderPage();
    await waitFor(() => expect(toastError).toHaveBeenCalledWith('Permission denied'));
    expect(mocks.listProps.articles).toEqual([]);
    expect(mocks.listProps.permissions).toBeNull();
    expect(document.getElementById('kb-new-article')).toBeNull();
  });

  it('sends someone who may not edit from the edit address to the reading view', async () => {
    renderPage('article=article-1&mode=edit');
    await screen.findByTestId('editor');
    act(() => mocks.editorProps.onEditDenied());
    expect(navigation.router.replace).toHaveBeenCalledWith(READ_URL);

    // Nothing was edited, so there is nothing to store before reading.
    goTo('article=article-1');
    expect(mocks.readerProps.beforeLoad()).toBeNull();
    expect(syncCollabSnapshot).not.toHaveBeenCalled();
  });

  it('Done goes back to the reading view that opened the editor', async () => {
    renderPage('article=article-1');
    await screen.findByTestId('reader');
    act(() => mocks.readerProps.onEdit());
    expect(navigation.router.push).toHaveBeenCalledWith(EDIT_URL);
    goTo('article=article-1&mode=edit');
    await screen.findByTestId('editor');
    act(() => mocks.editorProps.onLiveDocumentChange('doc-1'));
    act(() => mocks.editorProps.onDone());
    expect(navigation.router.back).toHaveBeenCalledTimes(1);

    // Done stored everything already.
    goTo('article=article-1');
    expect(mocks.readerProps.beforeLoad()).toBeNull();
    expect(syncCollabSnapshot).not.toHaveBeenCalled();
  });

  it('Done on an edit address opened directly replaces it with the reading view', async () => {
    renderPage('article=article-1&mode=edit');
    await screen.findByTestId('editor');
    act(() => mocks.editorProps.onDone());
    expect(navigation.router.replace).toHaveBeenCalledWith(READ_URL);
    expect(navigation.router.back).not.toHaveBeenCalled();
  });

  it('stores live edits left behind by browser Back before the reading view loads', async () => {
    renderPage('article=article-1&mode=edit');
    await screen.findByTestId('editor');
    act(() => mocks.editorProps.onLiveDocumentChange('doc-1'));
    let finish!: (value: unknown) => void;
    syncCollabSnapshot.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));

    goTo('article=article-1');
    const settled = vi.fn();
    void mocks.readerProps.beforeLoad().then(settled);
    expect(syncCollabSnapshot).toHaveBeenCalledWith('doc-1');
    await act(async () => undefined);
    expect(settled).not.toHaveBeenCalled();
    await act(async () => finish({ success: true }));
    expect(settled).toHaveBeenCalled();
    expect(mocks.readerProps.beforeLoad()).toBeNull();
    expect(syncCollabSnapshot).toHaveBeenCalledTimes(1);
  });

  it('takes no snapshot of the live room when the editor was left in fallback mode', async () => {
    renderPage('article=article-1&mode=edit');
    await screen.findByTestId('editor');
    act(() => mocks.editorProps.onLiveDocumentChange('doc-1'));
    // The connection dropped; what is saved from here on is newer than the room.
    act(() => mocks.editorProps.onLiveDocumentChange(null));

    goTo('article=article-1');
    expect(mocks.readerProps.beforeLoad()).toBeNull();
    expect(syncCollabSnapshot).not.toHaveBeenCalled();
  });

  it('still opens the reading view when the edits left behind cannot be stored', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    renderPage('article=article-1&mode=edit');
    await screen.findByTestId('editor');
    act(() => mocks.editorProps.onLiveDocumentChange('doc-1'));
    syncCollabSnapshot.mockRejectedValueOnce(new Error('offline'));
    goTo('article=article-1');
    await expect(mocks.readerProps.beforeLoad()).resolves.toBeUndefined();
  });
});
