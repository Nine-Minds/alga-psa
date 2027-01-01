// @vitest-environment jsdom

import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

const push = vi.hoisted(() => vi.fn());

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push }),
  useSearchParams: () => new URLSearchParams(window.location.search),
}));
vi.mock('../../src/actions/quoteActions', () => ({
  getQuoteApprovalSettings: async () => ({ approvalRequired: false }),
  updateQuoteApprovalSettings: vi.fn(),
  listQuotes: async () => ({ data: [] }),
}));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
  useFormatters: () => ({ formatCurrency: String, formatDate: String, formatCalendarDate: String }),
}));
vi.mock('../../src/components/billing-dashboard/quotes/QuoteDetail', () => ({
  default: ({ onBack, onSelectVersion }: { onBack: () => void; onSelectVersion: (quoteId: string) => void }) => (
    <>
      <button onClick={onBack}>back</button>
      <button onClick={() => onSelectVersion('q2')}>version 2</button>
    </>
  ),
}));
vi.mock('../../src/components/billing-dashboard/quotes/QuoteSoleApproverNotice', () => ({ default: () => null }));
vi.mock('../../src/components/billing-dashboard/quotes/QuoteStatusBadge', () => ({ default: () => null }));

import QuoteApprovalDashboard from '../../src/components/billing-dashboard/quotes/QuoteApprovalDashboard';

afterEach(() => {
  cleanup();
  window.history.replaceState(null, '', '/');
});

it('keeps the way back to the filtered list after another version is opened', () => {
  const list = encodeURIComponent(encodeURIComponent('status=approved'));
  window.history.replaceState(null, '', `/msp/quote-approvals?quoteId=q1&returnFilters=${list}`);
  const { unmount } = render(<QuoteApprovalDashboard />);
  fireEvent.click(screen.getByText('version 2'));
  const version = push.mock.lastCall![0];
  expect(version).toBe(`/msp/quote-approvals?quoteId=q2&returnFilters=${list}`);

  unmount();
  window.history.replaceState(null, '', version);
  render(<QuoteApprovalDashboard />);
  fireEvent.click(screen.getByText('back'));
  expect(push).toHaveBeenLastCalledWith('/msp/quote-approvals?status=approved');
});
