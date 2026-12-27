// @vitest-environment jsdom

import type { ReactNode } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import QuoteDetailPage from './QuoteDetailPage';

const actions = vi.hoisted(() => ({
  getClientQuoteById: vi.fn(),
  acceptClientQuote: vi.fn(),
  rejectClientQuote: vi.fn(),
  downloadClientQuotePdf: vi.fn(),
}));
vi.mock('@alga-psa/client-portal/actions', () => actions);
vi.mock('@alga-psa/ui/components/BackNav', () => ({ default: () => null }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({ t: (key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? key }),
}));
vi.mock('@alga-psa/ui/components/Dialog', () => ({
  Dialog: ({ isOpen, children, footer }: { isOpen: boolean; children: ReactNode; footer: ReactNode }) =>
    isOpen ? <div role="dialog">{children}{footer}</div> : null,
  DialogContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogDescription: ({ children }: { children: ReactNode }) => <p>{children}</p>,
}));
vi.mock('./QuoteDocumentView', () => ({
  UNASSIGNED_KEY: 'unassigned',
  QuoteDocumentView: ({ quote, topSlot, footerSlot }: { quote: { title: string }; topSlot: ReactNode; footerSlot: ReactNode }) =>
    <><h1>{quote.title}</h1>{topSlot}{footerSlot}</>,
}));

describe('portal quote decisions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    const quote = { quote_id: 'quote-1', status: 'sent', quote_items: [], currency_code: 'CAD' };
    actions.getClientQuoteById.mockResolvedValueOnce({
      ...quote, title: 'Original quote', contentFingerprint: 'reviewed-content',
    }).mockResolvedValueOnce({
      ...quote, title: 'Updated quote', contentFingerprint: 'updated-content',
    });
  });

  it.each(['accept', 'reject'] as const)('T008 refetches after a changed %s and sends the reviewed fingerprint', async (decision) => {
    const changed = {
      actionError: 'Review the updated quote before deciding.',
      messageKey: 'client-portal:errors.billing.quoteChanged',
    };
    actions.acceptClientQuote.mockResolvedValue(changed);
    actions.rejectClientQuote.mockResolvedValue(changed);

    render(<QuoteDetailPage quoteId="quote-1" />);
    await screen.findByRole('heading', { name: 'Original quote' });

    if (decision === 'accept') {
      fireEvent.click(screen.getByRole('button', { name: 'Accept quote' }));
      fireEvent.click(screen.getByRole('button', { name: 'Accept', exact: true }));
      expect(actions.acceptClientQuote).toHaveBeenCalledExactlyOnceWith('quote-1', [], 'reviewed-content');
    } else {
      fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Please revise' } });
      fireEvent.click(screen.getByRole('button', { name: 'Reject quote' }));
      fireEvent.click(screen.getByRole('button', { name: 'Reject', exact: true }));
      expect(actions.rejectClientQuote).toHaveBeenCalledExactlyOnceWith('quote-1', 'Please revise', 'reviewed-content');
    }

    await screen.findByRole('heading', { name: 'Updated quote' });
    expect(screen.getByText(changed.actionError)).toBeInTheDocument();
    expect(actions.getClientQuoteById).toHaveBeenCalledTimes(2);
    expect(screen.queryByText(/Quote (accepted|rejected)/)).not.toBeInTheDocument();
  });
});
