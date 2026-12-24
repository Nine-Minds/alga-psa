/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import KnowledgeBasePage from './KnowledgeBasePage';

const { navigation, getArticlesWithTags } = vi.hoisted(() => ({
  navigation: { search: '', router: { push: vi.fn() } },
  getArticlesWithTags: vi.fn(),
}));

vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  // Stable singleton: a fresh ref per hook call re-fires effects keyed on it.
  const translation = {
    t: (key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? key,
  };
  return { useTranslation: () => translation };
});

vi.mock('next/navigation', () => ({
  useRouter: () => navigation.router,
  useSearchParams: () => new URLSearchParams(navigation.search),
  usePathname: () => '/msp/knowledge-base',
}));

vi.mock('@alga-psa/user-composition/actions', () => ({
  getCurrentUser: vi.fn().mockResolvedValue({ user_id: 'user-1', first_name: 'Mad', last_name: 'Hatter', tenant: 'tenant-1' }),
}));

vi.mock('../../actions/kbArticleActions', () => ({
  createArticle: vi.fn(),
  getArticlesWithTags,
  getKnowledgeBaseCategories: vi.fn().mockResolvedValue([]),
}));

vi.mock('./KBArticleEditor', () => ({ default: () => <div data-testid="editor" /> }));
vi.mock('./KBArticleFilters', () => ({ default: () => null }));
vi.mock('./KBReviewDashboard', () => ({ default: () => null }));
vi.mock('./KBImportDialog', () => ({ default: () => null }));
vi.mock('./KBArticleList', () => ({
  default: ({ articles }: { articles: Array<{ article_id: string; document_name: string }> }) => (
    <ul>{articles.map((article) => <li key={article.article_id}>{article.document_name}</li>)}</ul>
  ),
}));

const listing = (documentName: string) => ({
  articles: [{ article_id: 'article-1', document_name: documentName }],
  total: 1,
  totalPages: 1,
  articleTags: {},
  availableTags: [],
});

describe('KnowledgeBasePage', () => {
  afterEach(cleanup);

  it('refetches the list when a link closes the editor', async () => {
    getArticlesWithTags.mockResolvedValue(listing('Old title'));
    const { rerender } = render(<KnowledgeBasePage />);
    await screen.findByText('Old title');

    navigation.search = 'article=article-1';
    rerender(<KnowledgeBasePage />);
    await screen.findByTestId('editor');
    const fetchesBefore = getArticlesWithTags.mock.calls.length;

    // The article is renamed, then the breadcrumb drops ?article= without calling onBack.
    getArticlesWithTags.mockResolvedValue(listing('New title'));
    navigation.search = '';
    rerender(<KnowledgeBasePage />);

    await screen.findByText('New title');
    await waitFor(() => expect(getArticlesWithTags).toHaveBeenCalledTimes(fetchesBefore + 1));
  });
});
