// @vitest-environment jsdom

// Renders the page users open from the quote list (QuotesTab -> QuoteForm) for an
// imported, converted quote: the order source, who ordered it and the converted records.
import React from 'react';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
  useSearchParams: () => new URLSearchParams('tab=quotes&quoteId=quote-12&mode=detail'),
}));
vi.mock('@alga-psa/inventory/actions/salesOrderLinkActions', () => ({
  getSalesOrderForQuote: (...args: unknown[]) => actionMocks.getSalesOrderForQuote(...args),
}));
vi.mock('react-resizable-panels', () => ({
  Panel: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  PanelGroup: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  PanelResizeHandle: () => <div />,
}));
vi.mock('@alga-psa/ui/components/CustomTabs', () => ({ CustomTabs: () => <div data-testid="quote-list-tabs" /> }));
vi.mock('@alga-psa/ui/components/DataTable', () => ({ DataTable: () => <table /> }));
vi.mock('@alga-psa/ui/components/ClientNameCell', () => ({ default: () => <span /> }));
vi.mock('./QuoteApprovalDashboard', () => ({ default: () => <div /> }));
vi.mock('./QuotePreviewPanel', () => ({ default: () => <div /> }));
vi.mock('./QuoteSendDialog', () => ({ QuoteSendDialog: () => null }));

vi.mock('@alga-psa/email/senderActions', () => ({
  listSelectableSenders: vi.fn(async () => ({ senders: [], effectiveSenderId: null, effectiveSenderAddress: 'provider@example.test', effectiveSenderDisplayName: 'Provider', allowOverride: false })),
}));

const actionMocks = vi.hoisted(() => ({
  createQuote: vi.fn(),
  createQuoteFromTemplate: vi.fn(),
  updateQuote: vi.fn(),
  getQuote: vi.fn(),
  getQuoteDocumentTemplates: vi.fn(),
  getQuoteApprovalSettings: vi.fn(),
  listQuotes: vi.fn(),
  getClientByIdForBilling: vi.fn(),
  getActiveClientLocationsForBilling: vi.fn(),
  getContactsForPicker: vi.fn(),
  getDefaultBillingSettings: vi.fn(),
  getSalesOrderForQuote: vi.fn(),
}));

vi.mock('@alga-psa/ui/editor', () => ({
  TextEditor: () => <div data-testid="terms-editor" />,
  QuoteTermsContent: () => <div data-testid="terms-readonly" />,
}));

vi.mock('../../../actions/quoteActions', () => ({
  createQuote: (...args: unknown[]) => actionMocks.createQuote(...args),
  createQuoteFromTemplate: (...args: unknown[]) => actionMocks.createQuoteFromTemplate(...args),
  updateQuote: (...args: unknown[]) => actionMocks.updateQuote(...args),
  getQuote: (...args: unknown[]) => actionMocks.getQuote(...args),
  getQuoteApprovalSettings: (...args: unknown[]) => actionMocks.getQuoteApprovalSettings(...args),
  listQuotes: (...args: unknown[]) => actionMocks.listQuotes(...args),
  addQuoteItem: vi.fn(),
  approveQuote: vi.fn(),
  convertQuoteToContract: vi.fn(),
  convertQuoteToInvoice: vi.fn(),
  convertQuoteToSalesOrder: vi.fn(),
  createQuoteRevision: vi.fn(),
  downloadQuotePdf: vi.fn(),
  duplicateQuote: vi.fn(),
  removeQuoteItem: vi.fn(),
  reorderQuoteItems: vi.fn(),
  requestQuoteApprovalChanges: vi.fn(),
  resendQuote: vi.fn(),
  sendQuote: vi.fn(),
  sendQuoteReminder: vi.fn(),
  submitQuoteForApproval: vi.fn(),
  updateQuoteItem: vi.fn(),
}));

vi.mock('../../../actions/quoteDocumentTemplates', () => ({
  getQuoteDocumentTemplates: (...args: unknown[]) => actionMocks.getQuoteDocumentTemplates(...args),
}));
vi.mock('../../../actions/billingClientsActions', () => ({
  getClientByIdForBilling: (...args: unknown[]) => actionMocks.getClientByIdForBilling(...args),
}));
vi.mock('../../../actions/billingClientLocationActions', () => ({
  getActiveClientLocationsForBilling: (...args: unknown[]) => actionMocks.getActiveClientLocationsForBilling(...args),
}));
vi.mock('@alga-psa/user-composition/actions/contactQueryActions', () => ({
  getContactsForPicker: (...args: unknown[]) => actionMocks.getContactsForPicker(...args),
}));
vi.mock('@alga-psa/billing/actions/billingSettingsActions', () => ({
  getDefaultBillingSettings: (...args: unknown[]) => actionMocks.getDefaultBillingSettings(...args),
}));

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useFormatters: () => ({ formatCurrency: (v: number) => `$${v}`, formatDate: (v: string) => v }),
  useTranslation: () => ({
    t: (key: string, options?: { defaultValue?: string }) =>
      (options?.defaultValue ?? key).replace(/\{\{(\w+)\}\}/g, (_m: string, name: string) => String((options as any)?.[name] ?? '')),
  }),
}));

vi.mock('@radix-ui/themes', () => ({
  Card: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  Box: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock('@alga-psa/ui/components/Alert', () => ({
  Alert: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  AlertDescription: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  AlertTitle: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: ({ id, children, onClick, disabled, type }: any) => (
    <button id={id} type={type ?? 'button'} onClick={onClick} disabled={disabled}>{children}</button>
  ),
}));
vi.mock('@alga-psa/ui/components/Input', () => ({
  Input: (props: any) => <input {...props} />,
}));
vi.mock('@alga-psa/ui/components/TextArea', () => ({
  TextArea: (props: any) => <textarea {...props} />,
}));
vi.mock('@alga-psa/ui/components/DatePicker', () => ({
  DatePicker: (props: any) => <input id={props.id} type="date" value={props.value ? props.value.toISOString().slice(0, 10) : ''} onChange={(event) => props.onChange?.(event.target.value ? new Date(`${event.target.value}T00:00:00`) : undefined)} />,
}));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  default: ({ id, value, onValueChange, options, placeholder }: any) => (
    <select id={id} value={value ?? ''} onChange={(event) => onValueChange?.(event.target.value)}>
      <option value="">{placeholder}</option>
      {(options ?? []).map((option: any) => (
        <option key={option.value} value={option.value}>{option.label}</option>
      ))}
    </select>
  ),
}));
vi.mock('@alga-psa/ui/components/CurrencyPicker', () => ({
  default: () => <div data-testid="currency-picker" />,
}));
vi.mock('@alga-psa/ui/components/ClientPicker', () => ({
  ClientPicker: () => <div data-testid="client-picker" />,
}));
vi.mock('@alga-psa/ui/components/ContactPicker', () => ({
  ContactPicker: () => <div data-testid="contact-picker" />,
}));
vi.mock('@alga-psa/ui/components/LoadingIndicator', () => ({
  default: () => <div data-testid="loading" />,
}));
vi.mock('@alga-psa/ui/components/DropdownMenu', () => ({
  DropdownMenu: ({ children }: any) => <div>{children}</div>,
  DropdownMenuContent: ({ children }: any) => <div>{children}</div>,
  DropdownMenuItem: ({ children, id, onClick }: any) => <button id={id} onClick={onClick}>{children}</button>,
  DropdownMenuTrigger: ({ children }: any) => <div>{children}</div>,
}));
vi.mock('@alga-psa/ui/components/Dialog', () => ({
  Dialog: ({ children }: any) => <div>{children}</div>,
  DialogContent: ({ children }: any) => <div>{children}</div>,
  DialogDescription: ({ children }: any) => <div>{children}</div>,
  DialogHeader: ({ children }: any) => <div>{children}</div>,
  DialogTitle: ({ children }: any) => <div>{children}</div>,
}));
// The location remove-group confirmation is covered in
// QuoteForm.locations.test.tsx; stub it here so this suite keeps its minimal
// Dialog mock (the real component also needs DialogFooter and RadioGroup).
vi.mock('@alga-psa/ui/components/ConfirmationDialog', () => ({
  ConfirmationDialog: ({ id, isOpen }: any) => (isOpen ? <div id={id} /> : null),
}));
vi.mock('@alga-psa/ui/context', () => ({
  useQuickAddClient: () => ({ renderQuickAddClient: () => null }),
}));
vi.mock('./QuoteLineItemsEditor', () => ({ default: () => <div data-testid="line-items-editor" /> }));
vi.mock('./QuoteSendRecipientsField', () => ({
  QuoteSendRecipientsField: () => <div data-testid="send-recipients" />,
}));
vi.mock('./QuoteStatusBadge', () => ({ default: () => <div data-testid="status-badge" /> }));

import QuotesTab from './QuotesTab';

const IMPORTED_CONVERTED_QUOTE = {
  quote_id: 'quote-12',
  quote_number: 'Q-0012',
  title: 'Hand check order',
  client_id: 'client-1',
  status: 'converted',
  is_template: false,
  currency_code: 'USD',
  quote_items: [],
  accepted_at: '2026-12-17T10:00:00Z',
  accepted_by: null,
  converted_contract_id: 'contract-9',
  converted_invoice_id: null,
  external_source: { system: 'salesbuildr', external_number: 'SB-2001', url: 'https://app.salesbuildr.example/quotes/2001' },
  decisions: [{
    decision_id: 'decision-1',
    decision: 'accepted',
    method: 'external',
    signer_name: 'Alice Buyer',
    signer_email: 'alice@wonderland.test',
    signer_title: null,
    decided_at: '2026-12-17T10:00:00Z',
  }],
};

describe('QuotesTab opening an imported, converted quote', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    actionMocks.getDefaultBillingSettings.mockResolvedValue({ defaultCurrencyCode: 'USD' });
    actionMocks.getClientByIdForBilling.mockResolvedValue(null);
    actionMocks.getContactsForPicker.mockResolvedValue([]);
    actionMocks.getActiveClientLocationsForBilling.mockResolvedValue([]);
    actionMocks.getQuoteDocumentTemplates.mockResolvedValue([]);
    actionMocks.getQuoteApprovalSettings.mockResolvedValue({ approvalRequired: false });
    actionMocks.listQuotes.mockResolvedValue({ data: [], total: 0, page: 1, pageSize: 200, totalPages: 0 });
    actionMocks.getQuote.mockResolvedValue(IMPORTED_CONVERTED_QUOTE);
    actionMocks.getSalesOrderForQuote.mockResolvedValue({ so_id: 'so-3', so_number: 'SO-0003', status: 'draft' });
  });

  afterEach(() => {
    cleanup();
  });

  it('shows the order source, the external decision and links to the contract and sales order', async () => {
    render(<QuotesTab />);

    const source = await screen.findByTestId('quote-external-source');
    expect(source.textContent).toContain('Ordered in Salesbuildr, #SB-2001');
    expect(document.getElementById('quote-external-source-link')?.getAttribute('href'))
      .toBe('https://app.salesbuildr.example/quotes/2001');

    expect(screen.getByTestId('quote-decision-line').textContent)
      .toBe('Ordered by Alice Buyer (alice@wonderland.test) in an external quoting tool, 2026-12-17T10:00:00Z');
    expect(screen.getByText('Quote Converted')).toBeTruthy();

    expect(document.getElementById('quote-form-open-converted-contract')?.getAttribute('href'))
      .toBe('/msp/billing?tab=client-contracts&contractId=contract-9');
    await waitFor(() => expect(document.getElementById('quote-form-open-converted-sales-order')?.textContent).toBe('Converted to SO-0003'));
    expect(actionMocks.getSalesOrderForQuote).toHaveBeenCalledWith('quote-12');
  });

  it('keeps the portal wording when a portal-accepted quote is converted', async () => {
    actionMocks.getSalesOrderForQuote.mockResolvedValue(null);
    actionMocks.getQuote.mockResolvedValue({
      ...IMPORTED_CONVERTED_QUOTE,
      external_source: null,
      converted_contract_id: null,
      converted_invoice_id: 'invoice-4',
      decisions: [{ ...IMPORTED_CONVERTED_QUOTE.decisions[0], method: 'portal', signer_email: null }],
    });
    render(<QuotesTab />);

    const line = await screen.findByTestId('quote-decision-line');
    expect(line.textContent).toBe('Accepted by Alice Buyer via the client portal, 2026-12-17T10:00:00Z');
    expect(screen.queryByTestId('quote-external-source')).toBeNull();
    expect(document.getElementById('quote-form-open-converted-invoice')?.getAttribute('href'))
      .toBe('/msp/billing?tab=invoicing&subtab=drafts&invoiceId=invoice-4');
    expect(document.getElementById('quote-form-open-converted-sales-order')).toBeNull();
  });
});
