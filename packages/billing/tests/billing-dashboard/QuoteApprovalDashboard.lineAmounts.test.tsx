// @vitest-environment jsdom

// alga-2026-0003920: a quote opened from Quote approvals showed line amounts 100x too large.
import React from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/msp/quote-approvals',
  useSearchParams: () => new URLSearchParams('quoteId=quote-1'),
}));

vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  const t = (key: string, options?: Record<string, unknown>) => {
    let value = String(options?.defaultValue ?? key);
    for (const [name, replacement] of Object.entries(options ?? {})) {
      value = value.split(`{{${name}}}`).join(String(replacement));
    }
    return value;
  };
  return {
    useOptionalI18n: () => undefined,
    useTranslation: () => ({ t, i18n: { language: 'en' } }),
    useFormatters: () => ({
      // Same contract as the real formatter: the amount is in major units.
      formatCurrency: (amount: number, currency: string) =>
        new Intl.NumberFormat('en-US', { style: 'currency', currency }).format(amount),
      formatDate: (value: unknown) => String(value),
      formatCalendarDate: (value: unknown) => String(value),
      formatNumber: (value: number) => String(value),
    }),
  };
});

const line = (description: string, quantity: number, unitPrice: number, extra: Record<string, unknown> = {}) => ({
  quote_item_id: description,
  description,
  quantity,
  unit_price: unitPrice,
  total_price: quantity * unitPrice,
  is_optional: false,
  is_selected: true,
  is_recurring: false,
  is_discount: false,
  billing_method: 'fixed',
  ...extra,
});

vi.mock('../../src/actions/quoteActions', () => ({
  listQuotes: vi.fn(async () => ({ data: [] })),
  getQuoteApprovalSettings: vi.fn(async () => ({ approvalRequired: true })),
  updateQuoteApprovalSettings: vi.fn(),
  updateQuoteEmailLinkReviewSettings: vi.fn(),
  getQuote: vi.fn(async () => ({
    quote_id: 'quote-1',
    quote_number: 'Q-1001',
    version: 1,
    client_id: 'client-1',
    title: 'Office support',
    quote_date: '2026-03-10T00:00:00.000Z',
    valid_until: '2026-03-25T00:00:00.000Z',
    status: 'pending_approval',
    currency_code: 'USD',
    subtotal: 55000,
    discount_total: 5000,
    tax: 0,
    total_amount: 50000,
    quote_items: [
      line('Managed support', 3, 12345),
      line('Setup', 1, 17965),
      line('Fixed discount', 1, 5000, { is_discount: true, discount_type: 'fixed' }),
    ],
    activities: [],
  })),
  listQuoteVersions: vi.fn(async () => []),
  getQuoteConversionPreview: vi.fn(),
  approveQuote: vi.fn(),
  markQuoteAccepted: vi.fn(),
  convertQuoteToContract: vi.fn(),
  convertQuoteToInvoice: vi.fn(),
  convertQuoteToSalesOrder: vi.fn(),
  createQuoteRevision: vi.fn(),
  deleteQuote: vi.fn(),
  downloadQuotePdf: vi.fn(),
  duplicateQuote: vi.fn(),
  renderQuotePreview: vi.fn(),
  requestQuoteApprovalChanges: vi.fn(),
  resendQuote: vi.fn(),
  saveQuoteAsTemplate: vi.fn(),
  sendQuote: vi.fn(),
  sendQuoteReminder: vi.fn(),
  submitQuoteForApproval: vi.fn(),
  updateQuote: vi.fn(),
}));
vi.mock('../../src/actions/billingClientsActions', () => ({ getClientByIdForBilling: vi.fn(async () => null) }));
vi.mock('../../src/actions/billingClientLocationActions', () => ({ getActiveClientLocationsForBilling: vi.fn(async () => []) }));
vi.mock('../../src/actions/quoteDocumentTemplates', () => ({ getQuoteDocumentTemplates: vi.fn(async () => []) }));
vi.mock('../../src/actions/quoteRecipientActions', () => ({ getQuoteRecipientContacts: vi.fn(async () => []) }));
vi.mock('@alga-psa/email/senderActions', () => ({ listSelectableSenders: vi.fn(async () => ({ senders: [] })) }));
vi.mock('@alga-psa/user-composition/actions/contactQueryActions', () => ({ getContactsForPicker: vi.fn(async () => []) }));
vi.mock('@alga-psa/user-composition/actions/userQueryActions', () => ({ getAllUsersBasic: vi.fn(async () => []) }));
vi.mock('@alga-psa/user-composition/actions/avatarActions', () => ({ getUserAvatarUrlsBatchAction: vi.fn(async () => new Map()) }));
vi.mock('@alga-psa/inventory/actions/salesOrderLinkActions', () => ({ getSalesOrderForQuote: vi.fn(async () => null) }));
vi.mock('@alga-psa/inventory/actions/availabilityActions', () => ({ getProductAvailability: vi.fn(async () => []) }));

// Presentation primitives that do not affect the amounts.
vi.mock('@alga-psa/ui/components/Button', () => ({ Button: () => null }));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({ default: () => null }));
vi.mock('@alga-psa/ui/components/Dialog', () => ({
  Dialog: () => null,
  DialogContent: () => null,
  DialogDescription: () => null,
  DialogHeader: () => null,
  DialogTitle: () => null,
}));
vi.mock('../../src/components/billing-dashboard/quotes/QuoteStatusBadge', () => ({ default: () => null }));

import QuoteApprovalDashboard from '../../src/components/billing-dashboard/quotes/QuoteApprovalDashboard';

const toCents = (text: string) => Math.round(Number(text.replace(/[$,]/g, '')) * 100);

describe('quote approvals line amounts', () => {
  beforeEach(async () => {
    render(<QuoteApprovalDashboard />);
    await screen.findByText('Managed support');
  });

  afterEach(cleanup);

  const row = (description: string) => screen.getByText(description).closest('tr')!;

  it.each([
    ['Managed support', '$123.45', '$370.35'],
    ['Setup', '$179.65', '$179.65'],
    ['Fixed discount', '$50.00', '-$50.00'],
  ])('shows the unit price and line amount of %s', (description, unitPrice, lineAmount) => {
    const cells = row(description).cells;
    expect([cells[3].textContent, cells[4].textContent]).toEqual([unitPrice, lineAmount]);
  });

  it('shows lines that add up to the quote total', () => {
    const lineCents = ['Managed support', 'Setup', 'Fixed discount']
      .map((description) => toCents(row(description).cells[4].textContent!));
    const totals = screen
      .getAllByText('Total', { selector: 'div' })
      .map((label) => label.nextElementSibling!.textContent);

    expect(totals).toEqual(['$500.00', '$500.00']);
    expect(lineCents.reduce((sum, cents) => sum + cents, 0)).toBe(toCents(totals[0]!));
  });

  it('never shows the stored cents as dollars', () => {
    for (const inflated of ['$12,345.00', '$37,035.00', '$50,000.00']) {
      expect(document.body.textContent).not.toContain(inflated);
    }
  });
});
