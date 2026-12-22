/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { toast } from 'react-hot-toast';
import KBArticleEditor from './KBArticleEditor';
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
}));

vi.mock('../../actions/kbArticleActions', () => ({
  getArticle: vi.fn().mockResolvedValue(mockArticle),
  updateArticle: vi.fn().mockResolvedValue(mockArticle),
  publishArticle: vi.fn().mockResolvedValue(mockArticle),
  deleteArticle: vi.fn().mockResolvedValue({ success: true }),
}));

vi.mock('@alga-psa/tags', () => ({
  TagManager: () => <div data-testid="tag-manager">Tags</div>,
  findTagsByEntityId: vi.fn().mockResolvedValue([]),
  isTagActionError: () => false,
}));

vi.mock('../DocumentEditor', () => ({
  DocumentEditor: () => <div data-testid="document-editor">Document Editor</div>,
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
  beforeEach(() => {
    vi.clearAllMocks();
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
    expect(screen.getByText('URL Slug')).toBeInTheDocument();
    expect(screen.getByText('Article Type')).toBeInTheDocument();
    expect(screen.getByText('Audience')).toBeInTheDocument();
    expect(screen.getByText('Review Cycle')).toBeInTheDocument();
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

  // A refused write comes back as a value, not a throw. A co-managed seat technician may read a client
  // article but not change it: the editor must say so instead of announcing a status change that did not happen.
  it('reports a refused status change as an error, not a success', async () => {
    const { updateArticle } = await import('../../actions/kbArticleActions');
    vi.mocked(updateArticle).mockResolvedValueOnce({ permissionError: 'Permission denied' } as any);
    vi.mocked(toast.success).mockClear();
    vi.mocked(toast.error).mockClear();

    render(<KBArticleEditor articleId="article-1" userId="user-1" />);
    const submit = await screen.findByText('Submit for Review');
    fireEvent.click(submit);

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith('Failed to change article status');
    });
    expect(toast.success).not.toHaveBeenCalled();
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
    expect(screen.getByRole('button', { name: 'Save Metadata' })).toBeDisabled();
    expect(updateArticle).not.toHaveBeenCalled();
    fireEvent.change(screen.getByDisplayValue('Test Article'), { target: { value: 'Updated title' } });
    await userEvent.click(screen.getByRole('button', { name: 'Save Metadata' }));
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
    await userEvent.click(screen.getByRole('button', { name: 'Save Metadata' }));
    await waitFor(() => expect(updateArticle).toHaveBeenCalledWith('article-1', { categoryId: 'custom' }));
  });
});
