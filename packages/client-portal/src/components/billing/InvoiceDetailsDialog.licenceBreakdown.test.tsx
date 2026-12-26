/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import InvoiceDetailsDialog from './InvoiceDetailsDialog';

const mocks = vi.hoisted(() => ({
  flagState: { enabled: false, loading: false, error: null as Error | null, resolved: true },
  getClientInvoiceById: vi.fn(),
  getClientInvoiceLicenceBreakdown: vi.fn(),
}));

const INVOICE_FIXTURE = {
  invoice_id: 'inv-1',
  client_id: 'client-1',
  invoice_date: '2026-02-27',
  due_date: '2026-03-27',
  subtotal: 45027,
  tax: 0,
  total: 45027,
  total_amount: 45027,
  currencyCode: 'EUR',
  currency_code: 'EUR',
  status: 'sent',
  invoice_number: 'INV-2026-042',
  finalized_at: '2026-02-27T08:00:00.000Z',
  credit_applied: 0,
  is_manual: false,
  invoice_charges: [
    {
      item_id: 'charge-1',
      invoice_id: 'inv-1',
      description: 'Microsoft 365 Business Premium',
      quantity: 20,
      unit_price: 2200,
      total_price: 44000,
      tax_amount: 0,
      net_amount: 44000,
      is_manual: false,
    },
  ],
};

const BREAKDOWN_FIXTURE = {
  invoiceId: 'inv-1',
  invoiceNumber: 'INV-2026-042',
  currencyCode: 'EUR',
  billingPeriodStart: '2026-01-27',
  billingPeriodEnd: '2026-02-26',
  finalizedAt: '2026-02-27T08:00:00.000Z',
  segments: [
    {
      productName: 'Microsoft 365 Business Premium',
      productSku: 'M365-BP',
      unitOfMeasure: 'seat',
      lineDescription: 'Monthly subscription — HQ',
      segmentStart: '2026-01-27',
      segmentEnd: '2026-02-26',
      quantity: '20.000000',
      isProrated: false,
      coveredDays: 30,
      periodDays: 30,
      segmentKind: 'recurring' as const,
      sellUnitRateMinorUnits: 2200,
      sellNetAmountMinorUnits: 44000,
      currencyCode: 'EUR',
    },
    {
      productName: 'Microsoft 365 Business Premium',
      productSku: 'M365-BP',
      unitOfMeasure: 'seat',
      lineDescription: 'Mid-period seat transfer (+1 seat)',
      segmentStart: '2026-02-12',
      segmentEnd: '2026-02-26',
      quantity: '1.000000',
      isProrated: true,
      coveredDays: 14,
      periodDays: 30,
      segmentKind: 'contract_change' as const,
      sellUnitRateMinorUnits: 2200,
      sellNetAmountMinorUnits: 1027,
      currencyCode: 'EUR',
    },
  ],
};

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({
    t: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}));

vi.mock('@alga-psa/ui/hooks/useFeatureFlag', () => ({
  useFeatureFlag: () => mocks.flagState,
}));

vi.mock('react-hot-toast', () => ({
  default: {
    success: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock('@alga-psa/client-portal/actions', () => ({
  getClientInvoiceById: (...args: any[]) => mocks.getClientInvoiceById(...args),
  getClientInvoiceLicenceBreakdown: (...args: any[]) => mocks.getClientInvoiceLicenceBreakdown(...args),
  downloadClientInvoicePdf: vi.fn(async () => ({ success: true, fileId: 'file-1' })),
  sendClientInvoiceEmail: vi.fn(async () => ({ success: true })),
}));

vi.mock('@alga-psa/billing/actions/billingClientLocationActions', () => ({
  getActiveClientLocationsForBilling: vi.fn(async () => []),
}));

vi.mock('@alga-psa/ui/components/Dialog', () => ({
  Dialog: ({ isOpen, children }: any) => (isOpen ? <div>{children}</div> : null),
  DialogContent: ({ children }: any) => <div>{children}</div>,
  DialogFooter: ({ children }: any) => <div>{children}</div>,
}));

vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: ({ children, ...props }: any) => <button {...props}>{children}</button>,
}));

vi.mock('@alga-psa/ui/components/Skeleton', () => ({
  Skeleton: () => <div>Loading...</div>,
}));

vi.mock('@alga-psa/ui/components/Badge', () => ({
  Badge: ({ children }: any) => <span>{children}</span>,
}));

const formatCurrency = (amount: number, currencyCode?: string) =>
  `${currencyCode ?? 'UNK'} ${(amount / 100).toFixed(2)}`;

describe('InvoiceDetailsDialog optional licence breakdown (S18 F036)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.flagState = { enabled: false, loading: false, error: null, resolved: true };
    mocks.getClientInvoiceById.mockResolvedValue(INVOICE_FIXTURE);
    mocks.getClientInvoiceLicenceBreakdown.mockResolvedValue(BREAKDOWN_FIXTURE);
  });

  it('omits breakdown section and never fires snapshot action when marketplace-core flag is OFF', async () => {
    render(
      <InvoiceDetailsDialog
        invoiceId="inv-1"
        isOpen={true}
        onClose={() => {}}
        formatCurrency={formatCurrency}
        formatDate={(date) => String(date)}
      />
    );

    await waitFor(() => expect(screen.getByText('INV-2026-042')).toBeInTheDocument());
    expect(document.querySelector('[data-automation-id="invoice-licence-breakdown-section"]')).toBeNull();
    expect(mocks.getClientInvoiceLicenceBreakdown).not.toHaveBeenCalled();
  });

  it('omits breakdown section and never fires snapshot action while flag is loading or errored', async () => {
    mocks.flagState = { enabled: true, loading: true, error: null, resolved: false };
    const { rerender } = render(
      <InvoiceDetailsDialog
        invoiceId="inv-1"
        isOpen={true}
        onClose={() => {}}
        formatCurrency={formatCurrency}
        formatDate={(date) => String(date)}
      />
    );

    await waitFor(() => expect(screen.getByText('INV-2026-042')).toBeInTheDocument());
    expect(document.querySelector('[data-automation-id="invoice-licence-breakdown-section"]')).toBeNull();
    expect(mocks.getClientInvoiceLicenceBreakdown).not.toHaveBeenCalled();

    mocks.flagState = { enabled: true, loading: false, error: new Error('flag error'), resolved: true };
    rerender(
      <InvoiceDetailsDialog
        invoiceId="inv-1"
        isOpen={true}
        onClose={() => {}}
        formatCurrency={formatCurrency}
        formatDate={(date) => String(date)}
      />
    );
    expect(document.querySelector('[data-automation-id="invoice-licence-breakdown-section"]')).toBeNull();
    expect(mocks.getClientInvoiceLicenceBreakdown).not.toHaveBeenCalled();
  });

  it('omits breakdown section for unbound invoices when flag is ON and snapshot is null', async () => {
    mocks.flagState = { enabled: true, loading: false, error: null, resolved: true };
    mocks.getClientInvoiceLicenceBreakdown.mockResolvedValue(null);

    render(
      <InvoiceDetailsDialog
        invoiceId="inv-1"
        isOpen={true}
        onClose={() => {}}
        formatCurrency={formatCurrency}
        formatDate={(date) => String(date)}
      />
    );

    await waitFor(() => expect(mocks.getClientInvoiceLicenceBreakdown).toHaveBeenCalledWith('inv-1'));
    expect(document.querySelector('[data-automation-id="invoice-licence-breakdown-section"]')).toBeNull();
  });

  it('renders prorated mid-period segments in snapshot currency with zero buy-side leakage when flag is ON', async () => {
    mocks.flagState = { enabled: true, loading: false, error: null, resolved: true };

    render(
      <InvoiceDetailsDialog
        invoiceId="inv-1"
        isOpen={true}
        onClose={() => {}}
        formatCurrency={formatCurrency}
        formatDate={(date) => String(date)}
      />
    );

    await waitFor(() =>
      expect(
        document.querySelector('[data-automation-id="invoice-licence-breakdown-section"]')
      ).not.toBeNull()
    );

    const section = document.querySelector(
      '[data-automation-id="invoice-licence-breakdown-section"]'
    ) as HTMLElement;

    expect(within(section).getByText('Licence breakdown')).toBeInTheDocument();
    expect(within(section).getByText(/Billing period: 2026-01-27 - 2026-02-26/)).toBeInTheDocument();

    const row0 = section.querySelector('[data-automation-id="invoice-licence-breakdown-row-0"]') as HTMLElement;
    const row1 = section.querySelector('[data-automation-id="invoice-licence-breakdown-row-1"]') as HTMLElement;
    expect(row0).not.toBeNull();
    expect(row1).not.toBeNull();

    expect(within(row0).getByText('Microsoft 365 Business Premium')).toBeInTheDocument();
    expect(within(row0).getByText('M365-BP')).toBeInTheDocument();
    expect(within(row0).getByText('Monthly subscription — HQ')).toBeInTheDocument();
    expect(within(row0).getByText('2026-01-27 - 2026-02-26')).toBeInTheDocument();
    expect(within(row0).getByText('20 seat')).toBeInTheDocument();
    expect(within(row0).getByText('EUR 22.00')).toBeInTheDocument();
    expect(within(row0).getByText('EUR 440.00')).toBeInTheDocument();

    expect(within(row1).getByText('Adjustment')).toBeInTheDocument();
    expect(within(row1).getByText('Mid-period seat transfer (+1 seat)')).toBeInTheDocument();
    expect(within(row1).getByText('2026-02-12 - 2026-02-26')).toBeInTheDocument();
    expect(within(row1).getByText('1 seat')).toBeInTheDocument();
    expect(within(row1).getByText('Prorated · 14/30 days')).toBeInTheDocument();
    expect(within(row1).getByText('EUR 10.27')).toBeInTheDocument();

    // Ensure zero buy-side terminology or hardcoded USD appears in the breakdown DOM
    const domText = section.textContent ?? '';
    expect(domText).not.toMatch(/wholesale|margin|supplier|policy|residual|USD/i);
  });
});
