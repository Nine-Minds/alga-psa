/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import InvoicesTab from './InvoicesTab';

const mocks = vi.hoisted(() => ({
  getClientInvoices: vi.fn(),
  getContexts: vi.fn(),
  algaPayEnabled: false,
  algaPayResolved: true,
  searchParams: new URLSearchParams('invoiceId=invoice-1'),
}));

vi.mock('@alga-psa/client-portal/actions', () => ({
  getClientInvoices: mocks.getClientInvoices,
  downloadClientInvoicePdf: vi.fn(),
  sendClientInvoiceEmail: vi.fn(),
  getClientPortalAlgaPayInvoiceContextsAction: mocks.getContexts,
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
  useSearchParams: () => mocks.searchParams,
}));

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: string | { defaultValue?: string }) =>
      (typeof fallback === 'object' ? fallback.defaultValue : fallback) ?? key,
  }),
}));
vi.mock('@alga-psa/ui/hooks/useFeatureFlag', () => ({
  useFeatureFlag: () => ({ enabled: mocks.algaPayEnabled, loading: false, error: null, resolved: mocks.algaPayResolved }),
}));

vi.mock('@alga-psa/ui/components/DataTable', () => ({
  DataTable: ({ data, columns }: any) => (
    <div>
      {/* Sample rows from both batches without rendering 201 mocked menus. */}
      {(data.length > 2 ? [data[0], data.at(-1)] : data).map((record: any) => (
        <div key={record.invoice_id}>
          {columns.map((column: any, index: number) => (
            <div key={index}>{column.render?.(record[column.dataIndex], record)}</div>
          ))}
        </div>
      ))}
    </div>
  ),
}));

vi.mock('@alga-psa/ui/components/DropdownMenu', () => ({
  DropdownMenu: ({ children }: any) => <div>{children}</div>,
  DropdownMenuTrigger: ({ children }: any) => <div>{children}</div>,
  DropdownMenuContent: ({ children }: any) => <div>{children}</div>,
  DropdownMenuItem: ({ children, ...props }: any) => <div {...props}>{children}</div>,
}));

vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: ({ children, ...props }: any) => <button {...props}>{children}</button>,
}));
vi.mock('@alga-psa/ui/components/Skeleton', () => ({ Skeleton: () => <div>loading</div> }));
vi.mock('@alga-psa/ui/components/Badge', () => ({ Badge: ({ children }: any) => <span>{children}</span> }));
vi.mock('./ClientInvoicePreview', () => ({ default: () => <div>invoice preview</div> }));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  mocks.getContexts.mockReset();
  mocks.algaPayEnabled = false;
  mocks.algaPayResolved = true;
});

const invoice = (payment_method: string | null) => ({
  invoice_id: 'invoice-1',
  invoice_number: 'INV-001',
  invoice_date: '2026-09-01',
  due_date: '2026-09-30',
  total: 10000,
  credit_applied: 0,
  currencyCode: 'USD',
  finalized_at: '2026-09-01T00:00:00Z',
  status: 'sent',
  remaining_balance: 10000,
  payment_method,
  invoice_type: 'standard',
});

const settledInvoice = {
  ...invoice('credit_card'),
  invoice_number: 'INV-STRIPE-4450',
  total: 27500,
  total_amount: 27500,
  status: 'paid',
  remaining_balance: 0,
};

const formatMoney = (amount: number) => `$${(amount / 100).toFixed(2)}`;

async function renderInvoice(paymentMethod: string | null) {
  mocks.getClientInvoices.mockResolvedValue([invoice(paymentMethod)]);
  render(<InvoicesTab formatCurrency={formatMoney} formatDate={(date) => String(date)} />);
  await waitFor(() => expect(screen.queryByText('loading')).not.toBeInTheDocument());
}

describe('InvoicesTab Pay Now controls by invoice payment method', () => {
  it.each(['check', 'bank_transfer'])('omits Pay Now from the invoice menu and details for %s', async (method) => {
    await renderInvoice(method);

    expect(screen.queryByText('Pay now')).not.toBeInTheDocument();
    expect(document.querySelector('[id^="pay-invoice-"]')).toBeNull();
  });

  it('retains Pay Now for Credit Card invoices in the menu and details', async () => {
    await renderInvoice('credit_card');

    await waitFor(() => expect(screen.getAllByText('Pay now')).toHaveLength(2));
    expect(document.querySelector('#pay-invoice-INV-001')).toBeInTheDocument();
    expect(document.querySelector('#pay-invoice-INV-001-menu-item')).toBeInTheDocument();
    expect(mocks.getContexts).not.toHaveBeenCalled();
  });

  it('preserves Pay Now for invoices with no payment-method snapshot', async () => {
    await renderInvoice(null);

    await waitFor(() => expect(screen.getAllByText('Pay now')).toHaveLength(2));
  });
});

describe('InvoicesTab Pay Now controls with AlgaPay enabled', () => {
  it('withholds both controls while the cash-paid invoice lookup is pending or fails, then restores only the verified eligible invoice', async () => {
    mocks.algaPayEnabled = true;
    mocks.getClientInvoices.mockResolvedValue([
      { ...invoice('credit_card'), status: 'paid' },
      { ...invoice('credit_card'), invoice_id: 'unpaid', invoice_number: 'INV-002' },
    ]);
    let rejectLookup!: (error: Error) => void;
    mocks.getContexts.mockReturnValueOnce(new Promise((_, reject) => { rejectLookup = reject; }));
    render(<InvoicesTab formatCurrency={String} formatDate={String} />);
    await waitFor(() => expect(document.querySelector('#view-invoice-INV-001-menu-item')).toBeInTheDocument());
    // Rows render before the lookup effect runs; reject only once it has a consumer.
    await waitFor(() => expect(mocks.getContexts).toHaveBeenCalledTimes(1));
    expect(screen.queryByText('Pay now')).not.toBeInTheDocument();
    await act(async () => rejectLookup(new Error('Lookup unavailable')));
    expect(screen.queryByText('Pay now')).not.toBeInTheDocument();

    mocks.getContexts.mockResolvedValueOnce({
      'invoice-1': { delegated: false, canPay: false, autopay: null },
      unpaid: { delegated: false, canPay: true, autopay: null },
    });
    fireEvent.focus(window);
    await waitFor(() => expect(document.querySelector('#pay-invoice-INV-002-menu-item')).toBeInTheDocument());
    expect(document.querySelector('[id^="pay-invoice-INV-001"]')).toBeNull();
  });

  it('keeps a voided invoice closed even if its payment context is still eligible', async () => {
    mocks.algaPayEnabled = true;
    mocks.getClientInvoices.mockResolvedValue([{ ...invoice('credit_card'), status: 'cancelled' }]);
    mocks.getContexts.mockResolvedValue({
      'invoice-1': {
        delegated: true,
        canPay: true,
        autopay: { active: true, exceedsCap: true, capApproved: false },
      },
    });

    render(<InvoicesTab formatCurrency={String} formatDate={String} />);
    await screen.findByText('invoice preview');
    await waitFor(() => expect(mocks.getContexts).toHaveBeenCalledWith({ invoiceIds: ['invoice-1'] }));
    expect(screen.getAllByText('Voided – not payable')).toHaveLength(2);
    expect(document.querySelector('[id^="pay-invoice-"]')).toBeNull();
    expect(document.querySelector('[id^="approve-algapay-invoice-"]')).toBeNull();
  });

  it('ignores an older success after a newer response blocks Pay in the menu and detail', async () => {
    mocks.algaPayEnabled = true;
    let resolveOlder!: (value: unknown) => void;
    mocks.getContexts.mockReturnValueOnce(new Promise((resolve) => { resolveOlder = resolve; }));
    await renderInvoice('credit_card');
    await waitFor(() => expect(mocks.getContexts).toHaveBeenCalledTimes(1));
    expect(screen.queryByText('Pay now')).not.toBeInTheDocument();

    const ready = { delegated: true, canPay: true, autopay: null };
    mocks.getContexts.mockResolvedValueOnce({ 'invoice-1': ready });
    await act(async () => { fireEvent.focus(window); });
    expect(mocks.getContexts).toHaveBeenCalledTimes(2);
    expect(screen.getAllByText('Pay now')).toHaveLength(2);

    mocks.getContexts.mockResolvedValueOnce({ 'invoice-1': { ...ready, canPay: false } });
    await act(async () => { fireEvent.focus(window); });
    expect(mocks.getContexts).toHaveBeenCalledTimes(3);
    expect(screen.queryByText('Pay now')).not.toBeInTheDocument();

    await act(async () => resolveOlder({ 'invoice-1': ready }));
    expect(screen.queryByText('Pay now')).not.toBeInTheDocument();
  });

  it('verifies 201 invoices in bounded batches and preserves the successful batch when another fails', async () => {
    mocks.algaPayEnabled = true;
    const invoices = [
      invoice('credit_card'),
      ...Array.from({ length: 200 }, (_, index) => ({
        ...invoice('credit_card'),
        invoice_id: `row-${index}`,
        invoice_number: `ROW-${index}`,
      })),
    ];
    mocks.getClientInvoices.mockResolvedValue(invoices);
    const verifyBatch = async ({ invoiceIds }: { invoiceIds: string[] }) =>
      Object.fromEntries(invoiceIds.map((id) => [id, { delegated: false, canPay: true, autopay: null }]));
    mocks.getContexts.mockImplementationOnce(verifyBatch).mockResolvedValueOnce({ actionError: 'Unavailable' });
    render(<InvoicesTab formatCurrency={String} formatDate={String} />);
    await waitFor(() => expect(mocks.getContexts).toHaveBeenCalledTimes(2));
    expect(document.querySelector('#pay-invoice-INV-001')).toBeInTheDocument();
    expect(document.querySelector('#pay-invoice-ROW-199-menu-item')).toBeNull();

    mocks.getContexts.mockImplementation(verifyBatch);
    fireEvent.focus(window);
    await waitFor(() => expect(document.querySelector('#pay-invoice-ROW-199-menu-item')).toBeInTheDocument());
    expect(mocks.getContexts.mock.calls.map(([{ invoiceIds }]) => invoiceIds.length)).toEqual([200, 1, 200, 1]);
    expect(screen.getAllByText('Pay now')).toHaveLength(3);
  });
});


describe('InvoicesTab Pay Now controls while AlgaPay resolves', () => {
  it.each([true, false])('withholds both controls until the flag resolves to enabled=%s and any required lookup completes', async (enabled) => {
    mocks.algaPayResolved = false;
    mocks.getClientInvoices.mockResolvedValue([invoice('credit_card')]);
    const props = { formatCurrency: String, formatDate: String };
    const { rerender } = render(<InvoicesTab {...props} />);
    await screen.findByText('invoice preview');
    const menuPay = () => document.querySelector('#pay-invoice-INV-001-menu-item');
    const detailPay = () => document.querySelector('#pay-invoice-INV-001');
    expect(menuPay()).toBeNull();
    expect(detailPay()).toBeNull();
    expect(mocks.getContexts).not.toHaveBeenCalled();

    let verify!: (value: unknown) => void;
    mocks.getContexts.mockReturnValueOnce(new Promise((resolve) => { verify = resolve; }));
    mocks.algaPayEnabled = enabled;
    mocks.algaPayResolved = true;
    // The flag hook update rerenders the component even when its invoice data is unchanged.
    rerender(<InvoicesTab {...props} formatCurrency={(amount) => String(amount)} />);
    if (enabled) {
      expect(mocks.getContexts).toHaveBeenCalledExactlyOnceWith({ invoiceIds: ['invoice-1'] });
      expect(menuPay()).toBeNull();
      expect(detailPay()).toBeNull();
      await act(async () => verify({ 'invoice-1': { delegated: false, canPay: true, autopay: null } }));
    } else {
      expect(mocks.getContexts).not.toHaveBeenCalled();
    }
    expect(menuPay()).toBeInTheDocument();
    expect(detailPay()).toBeInTheDocument();
  });

  it('shows a finalized paid invoice as Paid with $0.00 remaining and no Pay Now action', async () => {
    mocks.getClientInvoices.mockResolvedValue([settledInvoice]);
    render(<InvoicesTab formatCurrency={formatMoney} formatDate={(date) => String(date)} />);

    const list = await screen.findByText('Paid');
    const listRoot = document.querySelector('#invoices-table-container');
    expect(listRoot).not.toBeNull();
    expect(within(listRoot as HTMLElement).getByText('Paid')).toBe(list);
    const detailSummary = await screen.findByText(/^Status:/).then((label) => label.parentElement);
    expect(detailSummary).toHaveTextContent(/^Status:\s*Paid$/);
    const detailBalance = detailSummary?.parentElement;
    expect(within(detailBalance as HTMLElement).getByText('$0.00')).toBeInTheDocument();
    expect(screen.queryByText('Pay Now')).not.toBeInTheDocument();
    expect(document.querySelector('[id^="pay-invoice-"]')).toBeNull();
  });

  it('keeps Pay Now for a finalized invoice with a positive remaining balance', async () => {
    await renderInvoice('credit_card');

    await waitFor(() => {
      expect(screen.getAllByText('$100.00')).toHaveLength(2);
      expect(screen.getAllByText('Pay Now')).toHaveLength(2);
    });
  });
});
