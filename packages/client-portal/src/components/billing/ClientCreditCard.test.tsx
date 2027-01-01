/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import PortalCreditCard from './PortalCreditCard';
import InvoiceCreditHistory from './InvoiceCreditHistory';

const mocks = vi.hoisted(() => ({
  flag: { enabled: true, resolved: true, error: null as Error | null },
  overview: vi.fn(),
  history: vi.fn(),
  invoiceHistory: vi.fn(),
  legacySummary: vi.fn(),
}));

vi.mock('@alga-psa/ui/hooks', () => ({ useFeatureFlag: () => mocks.flag }));
vi.mock('@alga-psa/ui/hooks/useFeatureFlag', () => ({ useFeatureFlag: () => mocks.flag }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: string | ({ defaultValue?: string } & Record<string, unknown>)) => {
      if (!fallback) return key;
      if (typeof fallback === 'string') return fallback;
      const base = fallback.defaultValue ?? key;
      return base.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(fallback[name] ?? ''));
    },
  }),
}));
vi.mock('../../actions/client-portal-actions/clientCreditActions', () => ({
  getClientRefundCreditOverview: mocks.overview,
  getClientRefundCreditHistory: mocks.history,
  getClientInvoiceCreditHistory: mocks.invoiceHistory,
}));
vi.mock('../../actions/client-portal-actions/client-billing', () => ({
  getClientCreditSummary: mocks.legacySummary,
  getClientCreditHistory: vi.fn(),
}));
vi.mock('@alga-psa/ui/components/Dialog', () => ({
  Dialog: ({ isOpen, children, title }: any) => (isOpen ? <div role="dialog" aria-label={title}>{children}</div> : null),
  DialogContent: ({ children }: any) => <div>{children}</div>,
}));
vi.mock('@alga-psa/ui/components/Pagination', () => ({
  default: ({ id, totalItems, itemsPerPage, currentPage, onPageChange }: any) => (
    <button id={id} onClick={() => onPageChange(currentPage + 1)}>
      Page {currentPage} of {Math.ceil(totalItems / itemsPerPage)}
    </button>
  ),
}));

const formatters = {
  formatCurrency: (amount: number, currency?: string) => `${currency} ${(amount / 100).toFixed(2)}`,
  formatDate: (date: unknown) => String(date).slice(0, 10),
};

const invoice = (id: string, number: string) => ({
  invoiceId: id, invoiceNumber: number, href: `/client-portal/billing?tab=invoices&invoiceId=${id}`,
});

const line = (creditId: string, extra: Record<string, unknown> = {}) => ({
  creditId, remainingMinor: 5000, createdAt: '2026-01-01T00:00:00.000Z', expirationDate: null,
  held: false, description: null, sourceInvoices: [], creditNote: null, ...extra,
});

const balance = (extra: Record<string, unknown> = {}) => ({
  billingProfileId: 'p1', billingProfileName: 'Head office', currencyCode: 'CAD',
  ordinaryAvailableMinor: 0, refundAvailableMinor: 0, refundHeldMinor: 0,
  ordinaryCredits: [], refundCredits: [], ...extra,
});

const overview = (extra: Record<string, unknown> = {}) => ({
  autoApplyEnabled: true, showProfileNames: true, hasRefundRecords: true, repaymentsDue: [],
  balances: [
    balance({ refundAvailableMinor: 5000, refundCredits: [line('r1', { sourceInvoices: [invoice('i1', 'INV-1')] })] }),
    balance({
      billingProfileId: 'p2', billingProfileName: 'Branch', currencyCode: 'USD', ordinaryAvailableMinor: 900,
      ordinaryCredits: [line('o1', { remainingMinor: 900, description: 'Goodwill', expirationDate: '2030-06-30T00:00:00.000Z' })],
    }),
  ],
  ...extra,
});

const event = (eventId: string, extra: Record<string, unknown> = {}) => ({
  eventId, kind: 'cash_returned', occurredAt: '2026-02-01T00:00:00.000Z', currencyCode: 'CAD',
  billingProfileId: 'p1', billingProfileName: 'Head office', amountMinor: 3000, nonExpiringMinor: 0,
  method: 'card', sourceInvoices: [], invoice: null, creditNote: null, remainingMinor: null, held: false,
  expirationDate: null, description: null, clientSafeText: null, amountDueMinor: null, ...extra,
});

beforeEach(() => {
  mocks.flag = { enabled: true, resolved: true, error: null };
  mocks.overview.mockResolvedValue(overview());
  mocks.history.mockResolvedValue({ events: [event('e1')], total: 1, page: 1, pageSize: 10 });
  mocks.invoiceHistory.mockResolvedValue({ events: [event('e1')], total: 1, page: 1, pageSize: 10 });
  mocks.legacySummary.mockResolvedValue({ available_credit: 0, credits: [] });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('PortalCreditCard flag gate', () => {
  it.each([
    ['off', { enabled: false, resolved: true, error: null }],
    ['unresolved', { enabled: true, resolved: false, error: null }],
    ['failed', { enabled: true, resolved: true, error: new Error('flag') }],
  ])('keeps today’s card while the flag is %s', async (_name, flag) => {
    mocks.flag = flag;
    const { container } = render(<PortalCreditCard {...formatters} />);
    await waitFor(() => expect(mocks.legacySummary).toHaveBeenCalled());
    expect(container.querySelector('#client-credit-card')).toBeNull();
    expect(mocks.overview).not.toHaveBeenCalled();
  });

  it('shows each profile and currency separately, with refund credit marked as never expiring', async () => {
    render(<PortalCreditCard {...formatters} />);
    expect(await screen.findByText('Head office · CAD')).toBeInTheDocument();
    expect(screen.getByText('Branch · USD')).toBeInTheDocument();
    expect(screen.getByText('Refund credit (never expires)')).toBeInTheDocument();
    expect(screen.getByText('Expires 2030-06-30')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'INV-1' })).toHaveAttribute('href', '/client-portal/billing?tab=invoices&invoiceId=i1');
    expect(screen.queryByText(/USD 59\.00|CAD 59\.00/)).toBeNull();
    expect(mocks.legacySummary).not.toHaveBeenCalled();
  });

  it('shows no refund section without refund records', async () => {
    mocks.overview.mockResolvedValue(overview({ hasRefundRecords: false, balances: [overview().balances[1]] }));
    const { container } = render(<PortalCreditCard {...formatters} />);
    expect(await screen.findByText('Branch · USD')).toBeInTheDocument();
    expect(screen.queryByText('Credit and refunds')).toBeNull();
    expect(screen.queryByText('Refund credit (never expires)')).toBeNull();
    expect(container.querySelector('#client-credit-repayments-due')).toBeNull();
  });

  it('shows held refund credit and a repayment that is due', async () => {
    mocks.overview.mockResolvedValue(overview({
      showProfileNames: false,
      repaymentsDue: [{ invoice: invoice('i2', 'INV-2'), currencyCode: 'CAD', amountDueMinor: 4000 }],
      balances: [balance({ refundHeldMinor: 2000, refundCredits: [line('r1', { held: true, remainingMinor: 2000 })] })],
    }));
    render(<PortalCreditCard {...formatters} />);
    expect(await screen.findByText('CAD 20.00 on hold, not available to use right now')).toBeInTheDocument();
    expect(screen.getByText('New payment due')).toBeInTheDocument();
    expect(screen.getByText('CAD 40.00')).toBeInTheDocument();
  });

  it.each([
    [true, 'Credit is used automatically on eligible invoices.'],
    [false, "Your provider's staff apply your credit to invoices."],
  ])('words the policy when automatic use is %s, without naming an invoice', async (autoApplyEnabled, wording) => {
    mocks.overview.mockResolvedValue(overview({ autoApplyEnabled }));
    render(<PortalCreditCard {...formatters} />);
    expect(await screen.findByText(wording)).toBeInTheDocument();
    expect(screen.queryByText(/next invoice/i)).toBeNull();
  });

  it('pages the history on the server', async () => {
    mocks.history.mockImplementation(async ({ page }: { page: number }) => ({
      events: [event(`e${page}`, { clientSafeText: `note ${page}` })], total: 25, page, pageSize: 10,
    }));
    render(<PortalCreditCard {...formatters} />);
    fireEvent.click(await screen.findByRole('button', { name: 'View history' }));
    expect(await screen.findByText('note 1')).toBeInTheDocument();
    expect(screen.getByText('Returned to the original card')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Page 1 of 3' }));
    expect(await screen.findByText('note 2')).toBeInTheDocument();
    expect(mocks.history).toHaveBeenLastCalledWith({ page: 2, pageSize: 10 });
  });

  it('counts no amount for cash that has not completed', async () => {
    mocks.history.mockResolvedValue({
      events: [event('e1', { kind: 'cash_not_completed', amountMinor: null, method: 'original' })],
      total: 1, page: 1, pageSize: 10,
    });
    render(<PortalCreditCard {...formatters} />);
    fireEvent.click(await screen.findByRole('button', { name: 'View history' }));
    expect(await screen.findByText('Refund to the original payment method not completed')).toBeInTheDocument();
    expect(screen.queryByText('CAD 30.00')).toBeNull();
  });
});

describe('InvoiceCreditHistory', () => {
  it('lists the records of the invoice while the flag is on', async () => {
    render(<InvoiceCreditHistory invoiceId="i1" {...formatters} />);
    expect(await screen.findByText('Refunds and credit for this invoice')).toBeInTheDocument();
    expect(mocks.invoiceHistory).toHaveBeenCalledWith({ invoiceId: 'i1', page: 1, pageSize: 10 });
  });

  // The server answers with an empty page when no refund record is in scope.
  it('renders nothing when there are no refund records', async () => {
    mocks.invoiceHistory.mockResolvedValue({ events: [], total: 0, page: 1, pageSize: 10 });
    const { container } = render(<InvoiceCreditHistory invoiceId="i1" {...formatters} />);
    await waitFor(() => expect(mocks.invoiceHistory).toHaveBeenCalled());
    expect(container).toBeEmptyDOMElement();
  });

  it.each([
    ['off', { enabled: false, resolved: true, error: null }],
    ['unresolved', { enabled: true, resolved: false, error: null }],
  ])('reads nothing while the flag is %s', (_name, flag) => {
    mocks.flag = flag;
    const { container } = render(<InvoiceCreditHistory invoiceId="i1" {...formatters} />);
    expect(container).toBeEmptyDOMElement();
    expect(mocks.invoiceHistory).not.toHaveBeenCalled();
  });
});
