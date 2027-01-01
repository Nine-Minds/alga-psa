/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { toast } from 'react-hot-toast';
import type { IKBArticleWithDocument, IKBArticlePermissions } from '@alga-psa/types';
import * as articleActions from '../../actions/kbArticleActions';
import * as collabActions from '../../actions/collaborativeEditingActions';
import * as contentActions from '../../actions/documentBlockContentActions';
import { createYjsProvider } from '@alga-psa/ui/editor';
import KBArticleReader from './KBArticleReader';

vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  const translation = {
    t: (key: string, fallback?: string | Record<string, any>) => {
      if (typeof fallback === 'string') return fallback;
      return (fallback?.defaultValue ?? key).replace(/{{(\w+)}}/g, (_: string, name: string) => String(fallback?.[name]));
    },
  };
  const formatters = { formatDate: (value: string | Date) => `date:${String(value).slice(0, 10)}` };
  return {
    useTranslation: () => translation,
    useFormatters: () => formatters,
    translate: (_ns: string, key: string) => key,
  };
});
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn(), back: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => '/',
}));
vi.mock('react-hot-toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@alga-psa/ui/editor', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/ui/editor')>()),
  createYjsProvider: vi.fn(),
}));
vi.mock('../../actions/kbArticleActions', () => ({
  getArticle: vi.fn(),
  updateArticle: vi.fn(),
  publishArticle: vi.fn(),
  deleteArticle: vi.fn(),
  recordArticleView: vi.fn(),
}));
vi.mock('../../actions/collaborativeEditingActions', () => ({
  getDocumentRoomToken: vi.fn(),
  syncCollabSnapshot: vi.fn(),
}));
vi.mock('../../actions/documentBlockContentActions', () => ({ getBlockContent: vi.fn(), updateBlockContent: vi.fn() }));
vi.mock('@alga-psa/tags', () => ({
  findTagsByEntityId: vi.fn(async () => [{ tag_id: 'tag-1', tag_text: 'printers', tagged_type: 'knowledge_base_article' }]),
  isTagActionError: () => false,
}));

const ALL: IKBArticlePermissions = { canEdit: true, canChangeStatus: true, canDelete: true };
const NONE: IKBArticlePermissions = { canEdit: false, canChangeStatus: false, canDelete: false };

const article = (overrides: Partial<IKBArticleWithDocument> = {}): IKBArticleWithDocument => ({
  article_id: 'article-1',
  tenant: 'tenant-1',
  document_id: 'doc-1',
  slug: 'restart-spooler',
  article_type: 'how_to',
  audience: 'client',
  status: 'draft',
  next_review_due: null,
  review_cycle_days: 90,
  last_reviewed_at: null,
  last_reviewed_by: null,
  view_count: 10,
  helpful_count: 5,
  not_helpful_count: 2,
  category_id: 'cat-alias',
  client_scope: 'restricted',
  clients: [{ client_id: 'c1', client_name: 'Emerald City' }, { client_id: 'c2', client_name: 'Wonderland' }],
  created_at: new Date('2026-02-28'),
  updated_at: new Date('2026-02-28'),
  created_by: null,
  updated_by: null,
  published_at: null,
  published_by: null,
  document_name: 'Restart the spooler',
  block_data: {
    type: 'doc',
    content: [
      { type: 'paragraph', content: [{ type: 'text', text: 'Ask ' }, { type: 'mention', attrs: { userId: 'u', displayName: 'Alice' } }] },
      {
        type: 'table',
        content: [{
          type: 'tableRow',
          content: [{ type: 'tableCell', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Port 443' }] }] }],
        }],
      },
    ],
  },
  permissions: ALL,
  ...overrides,
});

const WRITE_ACTIONS = ['Edit', 'Publish', 'Submit for review', 'Archive', 'Delete permanently'];
const offeredActions = () => WRITE_ACTIONS.filter((name) => screen.queryByRole('button', { name }));

describe('KBArticleReader', () => {
  const fetchMock = vi.fn();
  const onBack = vi.fn();
  const onEdit = vi.fn();
  const open = async (stored: IKBArticleWithDocument, props: Partial<React.ComponentProps<typeof KBArticleReader>> = {}) => {
    vi.mocked(articleActions.getArticle).mockResolvedValue(stored);
    const view = render(
      <KBArticleReader
        articleId="article-1"
        onBack={onBack}
        onEdit={onEdit}
        categories={[{ id: 'cat-1', name: 'Hardware', aliasIds: ['cat-alias'] }]}
        {...props}
      />
    );
    await screen.findByRole('heading', { name: stored.document_name });
    return view;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('shows text, details and tags without fields, a live connection or a write', async () => {
    const { container } = await open(article());
    await waitFor(() => expect(container.querySelector('table')?.textContent).toBe('Port 443'));
    expect(container.textContent).toContain('@Alice');
    expect(await screen.findByText('printers')).toBeInTheDocument();

    const detail = (id: string) => document.getElementById(`kb-article-detail-${id}`)?.textContent;
    expect(detail('slug')).toBe('restart-spooler');
    expect(detail('type')).toBe('How-to');
    expect(detail('audience')).toBe('Client');
    expect(detail('visible-to')).toBe('Emerald City, Wonderland');
    expect(detail('category')).toBe('Hardware');
    expect(detail('review-cycle')).toBe('90 days');
    expect(container.querySelector('input, select, textarea, [contenteditable="true"]')).toBeNull();

    expect(createYjsProvider).not.toHaveBeenCalled();
    expect(collabActions.getDocumentRoomToken).not.toHaveBeenCalled();
    expect(collabActions.syncCollabSnapshot).not.toHaveBeenCalled();
    expect(contentActions.updateBlockContent).not.toHaveBeenCalled();
    expect(articleActions.updateArticle).not.toHaveBeenCalled();
    expect(articleActions.recordArticleView).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ['admin, draft', 'draft', ALL, ['Edit', 'Publish', 'Submit for review', 'Delete permanently']],
    ['admin, in review', 'review', ALL, ['Edit', 'Publish']],
    ['admin, published', 'published', ALL, ['Edit', 'Archive']],
    ['admin, archived', 'archived', ALL, ['Edit', 'Delete permanently']],
    ['technician without delete, draft', 'draft', { ...ALL, canDelete: false }, ['Edit', 'Publish', 'Submit for review']],
    ['reader, draft', 'draft', NONE, []],
    ['reader, published', 'published', NONE, []],
    ['server said nothing', 'draft', undefined, []],
  ] as const)('offers what the server allows: %s', async (_case, status, permissions, expected) => {
    await open(article({ status, permissions }));
    expect(offeredActions()).toEqual(expected);
  });

  it('starts editing only from Edit', async () => {
    await open(article());
    expect(onEdit).not.toHaveBeenCalled();
    fireEvent.click(document.getElementById('kb-article-edit')!);
    expect(onEdit).toHaveBeenCalledTimes(1);
  });

  it('publishes and shows the new status', async () => {
    await open(article());
    vi.mocked(articleActions.publishArticle).mockResolvedValue(article({ status: 'published' }));
    vi.mocked(articleActions.getArticle).mockResolvedValue(article({ status: 'published' }));
    fireEvent.click(document.getElementById('kb-article-publish')!);
    await waitFor(() => expect(offeredActions()).toEqual(['Edit', 'Archive']));
    expect(toast.success).toHaveBeenCalledWith('Article published');
  });

  // A refused write comes back as a value, not a throw.
  it('reports a refused status change as an error, not a success', async () => {
    await open(article());
    vi.mocked(articleActions.updateArticle).mockResolvedValue({ permissionError: 'Permission denied' } as any);
    fireEvent.click(document.getElementById('kb-article-submit-review')!);
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Failed to change article status'));
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('deletes after confirmation and leaves', async () => {
    await open(article());
    vi.mocked(articleActions.deleteArticle).mockResolvedValue({ success: true } as any);
    fireEvent.click(document.getElementById('kb-article-delete')!);
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete permanently' }));
    await waitFor(() => expect(onBack).toHaveBeenCalledTimes(1));
    expect(articleActions.deleteArticle).toHaveBeenCalledWith('article-1');
  });

  it('waits for edits left behind before it reads the article', async () => {
    let settle!: () => void;
    vi.mocked(articleActions.getArticle).mockResolvedValue(article());
    render(
      <KBArticleReader
        articleId="article-1"
        onBack={onBack}
        onEdit={onEdit}
        beforeLoad={() => new Promise<void>((resolve) => { settle = resolve; })}
      />
    );
    await act(async () => undefined);
    expect(articleActions.getArticle).not.toHaveBeenCalled();
    await act(async () => settle());
    expect(articleActions.getArticle).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['missing', null],
    ['refused', { permissionError: 'Permission denied' }],
  ])('says the article was not found when it is %s, with a way back', async (_case, answer) => {
    vi.mocked(articleActions.getArticle).mockResolvedValue(answer as any);
    render(<KBArticleReader articleId="article-1" onBack={onBack} onEdit={onEdit} />);
    expect(await screen.findByText('Article not found')).toBeInTheDocument();
    fireEvent.click(document.getElementById('kb-article-back')!);
    expect(onBack).toHaveBeenCalled();
  });
});
