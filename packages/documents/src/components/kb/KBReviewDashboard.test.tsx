/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { toast } from 'react-hot-toast';
import { getArticles, getStaleArticles } from '../../actions/kbArticleActions';
import KBReviewDashboard from './KBReviewDashboard';

vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  const translation = {
    t: (key: string, fallback?: string | { defaultValue?: string }) =>
      (typeof fallback === 'string' ? fallback : fallback?.defaultValue) ?? key,
  };
  const formatters = { formatDate: (value: string) => String(value) };
  return { useTranslation: () => translation, useFormatters: () => formatters };
});
vi.mock('react-hot-toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('../../actions/kbArticleActions', () => ({ getArticles: vi.fn(), getStaleArticles: vi.fn() }));

const inReview = { article_id: 'article-1', document_name: 'Restart the spooler', slug: 'spooler', updated_at: '2026-02-28' };

describe('KBReviewDashboard', () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(cleanup);

  it('opens an article that awaits review', async () => {
    vi.mocked(getArticles).mockResolvedValue({ articles: [inReview], total: 1, totalPages: 1 } as any);
    vi.mocked(getStaleArticles).mockResolvedValue([]);
    const onReviewArticle = vi.fn();
    render(<KBReviewDashboard onReviewArticle={onReviewArticle} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Review' }));
    expect(onReviewArticle).toHaveBeenCalledWith(inReview);
  });

  // A refusal comes back as a value; taken for data it has no `articles` and the tab crashes.
  it('reports a refused list instead of taking it for data', async () => {
    vi.mocked(getArticles).mockResolvedValue({ permissionError: 'Permission denied' } as any);
    render(<KBReviewDashboard />);
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Permission denied'));
    expect(getStaleArticles).not.toHaveBeenCalled();
  });

  it('keeps the articles in review when only the overdue list is refused', async () => {
    vi.mocked(getArticles).mockResolvedValue({ articles: [inReview], total: 1, totalPages: 1 } as any);
    vi.mocked(getStaleArticles).mockResolvedValue({ permissionError: 'Permission denied' } as any);
    render(<KBReviewDashboard />);
    expect(await screen.findByText('Restart the spooler')).toBeInTheDocument();
    expect(toast.error).toHaveBeenCalledWith('Permission denied');
  });
});
