// @vitest-environment jsdom

import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const toastMock = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), back: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock('react-hot-toast', () => ({ toast: toastMock }));

const senderActions = vi.hoisted(() => ({ list: vi.fn(async () => ({ senders: [], effectiveSenderId: null, effectiveSenderAddress: 'provider@example.test', allowOverride: false })) }));
vi.mock('@alga-psa/email/senderActions', () => ({ listSelectableSenders: senderActions.list }));

const actions = vi.hoisted(() => ({
  addQuoteItem: vi.fn(),
  approveQuote: vi.fn(),
  convertQuoteToContract: vi.fn(),
  convertQuoteToInvoice: vi.fn(),
  convertQuoteToSalesOrder: vi.fn(),
  createQuote: vi.fn(),
  calculateQuoteDraftTax: vi.fn(),
  createQuoteFromTemplate: vi.fn(),
  createQuoteRevision: vi.fn(),
  downloadQuotePdf: vi.fn(),
  duplicateQuote: vi.fn(),
  getQuote: vi.fn(),
  getQuoteApprovalSettings: vi.fn(),
  getQuoteConversionPreview: vi.fn(),
  listQuotes: vi.fn(),
  removeQuoteItem: vi.fn(),
  reorderQuoteItems: vi.fn(),
  requestQuoteApprovalChanges: vi.fn(),
  resendQuote: vi.fn(),
  sendQuote: vi.fn(),
  saveQuoteWithItems: vi.fn(),
  sendQuoteReminder: vi.fn(),
  submitQuoteForApproval: vi.fn(),
  updateQuote: vi.fn(),
  updateQuoteItem: vi.fn(),
}));

const getQuoteDocumentTemplatesMock = vi.hoisted(() => vi.fn());
// The tenant's clients for the picker stub and the by-id lookup (the real picker searches the server).
const clientCatalog = vi.hoisted(() => ({ current: [] as any[] }));
const getActiveLocationsMock = vi.hoisted(() => vi.fn());
const getContactsMock = vi.hoisted(() => vi.fn());
const getDefaultBillingSettingsMock = vi.hoisted(() => vi.fn());
const quickAddClientMock = vi.hoisted(() => ({ current: null as null | Record<string, any> }));
const lineItemsEditorMock = vi.hoisted(() => ({ current: null as null | { items?: unknown[] } }));
const termsEditorMock = vi.hoisted(() => ({ current: null as null | { onContentChange?: (blocks: unknown[]) => void } }));
const dialogCloseHandlers = vi.hoisted(() => new Map<string, () => void>());

vi.mock('../../src/actions/quoteActions', () => actions);
vi.mock('../../src/actions/quoteDocumentTemplates', () => ({
  getQuoteDocumentTemplates: (...args: unknown[]) => getQuoteDocumentTemplatesMock(...args),
}));
vi.mock('../../src/actions/billingClientsActions', () => ({
  getClientByIdForBilling: async (clientId: string) =>
    clientCatalog.current.find((client) => client.client_id === clientId) ?? null,
}));
vi.mock('../../src/actions/billingClientLocationActions', () => ({
  getActiveClientLocationsForBilling: (...args: unknown[]) => getActiveLocationsMock(...args),
}));
vi.mock('@alga-psa/user-composition/actions/contactQueryActions', () => ({
  getContactsForPicker: (...args: unknown[]) => getContactsMock(...args),
}));
vi.mock('@alga-psa/billing/actions/billingSettingsActions', () => ({
  getDefaultBillingSettings: (...args: unknown[]) => getDefaultBillingSettingsMock(...args),
}));

vi.mock('@alga-psa/ui/lib/errorHandling', () => ({
  isActionMessageError: (value: any) => Boolean(value && (value.messageKey || typeof value.actionError === 'string')),
  isActionPermissionError: (value: any) => Boolean(value && value.permissionError),
  getErrorMessage: (value: any) =>
    (value && (value.permissionError || value.message)) || 'error',
}));

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useFormatters: () => ({
    formatCurrency: (value: number) => `$${Number(value ?? 0).toFixed(2)}`,
    formatDate: (value: string) => String(value),
  }),
  useTranslation: () => ({
    t: (key: string, options?: { defaultValue?: string; [token: string]: unknown }) => {
      let value = options?.defaultValue ?? key;
      for (const [token, replacement] of Object.entries(options ?? {})) {
        if (token !== 'defaultValue') {
          value = value.split(`{{${token}}}`).join(String(replacement));
        }
      }
      return value;
    },
  }),
}));

vi.mock('@alga-psa/ui/context', () => ({
  useQuickAddClient: () => ({
    renderQuickAddClient: (config: Record<string, any>) => {
      quickAddClientMock.current = config;
      return null;
    },
  }),
}));


vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: ({ children, id, onClick, disabled }: any) =>
    React.createElement('button', { id, onClick, disabled, type: 'button' }, children),
}));

vi.mock('@alga-psa/ui/components/Input', () => ({
  Input: ({ value, onChange, disabled, id }: any) =>
    React.createElement('input', { id, value: value ?? '', onChange, disabled }),
}));

vi.mock('@alga-psa/ui/components/TextArea', () => ({
  TextArea: ({ value, onChange, disabled, id }: any) =>
    React.createElement('textarea', { id, value: value ?? '', onChange, disabled }),
}));

vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  default: ({ id, value, onValueChange, options }: any) =>
    React.createElement(
      'select',
      { id, value: value ?? '', onChange: (event: any) => onValueChange(event.target.value) },
      (options ?? []).map((option: any) =>
        React.createElement('option', { key: option.value, value: option.value }, option.label),
      ),
    ),
}));

vi.mock('@alga-psa/ui/components/CurrencyPicker', () => ({
  default: ({ id, value, onValueChange }: any) =>
    React.createElement(
      'select',
      { id, value: value ?? '', onChange: (event: any) => onValueChange(event.target.value) },
      React.createElement('option', { key: 'USD', value: 'USD' }, 'USD'),
      React.createElement('option', { key: 'EUR', value: 'EUR' }, 'EUR'),
      React.createElement('option', { key: 'GBP', value: 'GBP' }, 'GBP'),
      React.createElement('option', { key: 'AUD', value: 'AUD' }, 'AUD'),
    ),
}));

vi.mock('@alga-psa/ui/components/ClientPicker', () => ({
  ClientPicker: ({ id, selectedClientId, onSelect }: any) =>
    React.createElement(
      'select',
      { id, value: selectedClientId ?? '', onChange: (event: any) => onSelect(event.target.value) },
      React.createElement('option', { key: '', value: '' }, ''),
      clientCatalog.current.map((client: any) =>
        React.createElement('option', { key: client.client_id, value: client.client_id }, client.client_name),
      ),
    ),
}));
vi.mock('@alga-psa/ui/components/ContactPicker', () => ({ ContactPicker: () => null }));
vi.mock('@alga-psa/ui/components/DatePicker', () => ({ DatePicker: () => null }));
vi.mock('@alga-psa/ui/components/LoadingIndicator', () => ({ default: () => null }));

vi.mock('@alga-psa/ui/components/Alert', () => ({
  Alert: ({ children, id }: any) => React.createElement('div', { id }, children),
  AlertTitle: ({ children }: any) => React.createElement('div', null, children),
  AlertDescription: ({ children }: any) => React.createElement('div', null, children),
}));

vi.mock('@alga-psa/ui/components/DropdownMenu', () => ({
  DropdownMenu: ({ children }: any) => React.createElement('div', null, children),
  DropdownMenuContent: ({ children }: any) => React.createElement('div', null, children),
  DropdownMenuItem: ({ children, id, onSelect }: any) =>
    React.createElement('button', { type: 'button', id, onClick: onSelect }, children),
  DropdownMenuTrigger: ({ children }: any) => React.createElement('div', null, children),
}));

vi.mock('@alga-psa/ui/components/Dialog', () => ({
  // Render open dialogs (children + sticky footer) so status-changing dialog
  // confirmations stay drivable in tests. Closed dialogs render nothing.
  Dialog: ({ children, footer, isOpen, id, title, onClose, hideCloseButton }: any) => {
    if (id) {
      if (isOpen && onClose) dialogCloseHandlers.set(id, onClose);
      else dialogCloseHandlers.delete(id);
    }
    return isOpen
      ? React.createElement(
          'div',
          {
            id,
            role: 'dialog',
            'aria-label': title,
            'data-hide-close-button': hideCloseButton ? 'true' : 'false',
          },
          title ? React.createElement('h2', null, title) : null,
          !hideCloseButton && onClose
            ? React.createElement('button', {
                type: 'button',
                'data-dialog-close-button': 'true',
                'aria-label': 'Close dialog',
                onClick: onClose,
              })
            : null,
          children,
          footer,
        )
      : null;
  },
  DialogContent: ({ children }: any) => React.createElement('div', null, children),
  DialogDescription: ({ children }: any) => React.createElement('div', null, children),
  DialogHeader: ({ children }: any) => React.createElement('div', null, children),
  DialogTitle: ({ children }: any) => React.createElement('div', null, children),
}));

// The Terms & Conditions field renders the rich-text TextEditor from
// @alga-psa/ui/editor. That component pulls in useFeatureFlag -> useSession,
// which throws outside a <SessionProvider /> in non-production builds. These
// tests exercise QuoteForm's template/persistence behaviour rather than the
// editor internals, so stub the editor module the same way every other UI
// dependency is stubbed above. The stub still forwards typed content through
// onContentChange so the editor -> form wiring stays under test.
vi.mock('@alga-psa/ui/editor', () => ({
  TextEditor: (props: any) => {
    termsEditorMock.current = props;
    return React.createElement('textarea', {
      id: props.id,
      'data-testid': 'quote-terms-editor-input',
      placeholder: props.placeholder,
      onChange: (event: any) =>
        props.onContentChange?.([
          { type: 'paragraph', content: [{ type: 'text', text: event.target.value, styles: {} }] },
        ]),
    });
  },
  QuoteTermsContent: ({ text }: any) => React.createElement('div', null, text ?? ''),
  hasQuoteTermsContent: (block: unknown, text?: string | null) => Boolean(block) || Boolean(text),
}));

vi.mock('../../src/components/billing-dashboard/quotes/QuoteLineItemsEditor', () => ({
  default: (props: any) => {
    lineItemsEditorMock.current = props;
    return null;
  },
}));
vi.mock('../../src/components/billing-dashboard/quotes/QuoteSendRecipientsField', () => ({
  QuoteSendRecipientsField: () => null,
}));
vi.mock('../../src/components/billing-dashboard/quotes/QuoteStatusBadge', () => ({
  default: () => null,
}));
// The location remove-group confirmation is covered in
// QuoteForm.locations.test.tsx; stub it here so this suite keeps its minimal
// Dialog mock (the real component also needs DialogFooter and RadioGroup).
vi.mock('@alga-psa/ui/components/ConfirmationDialog', () => ({
  ConfirmationDialog: ({ id, isOpen }: any) =>
    (isOpen ? React.createElement('div', { id }) : null),
}));
vi.mock('../../src/components/billing-dashboard/quotes/quoteLineItemDraft', async (importOriginal) => ({
  // Payload building and template seeding stay real.
  ...(await importOriginal<typeof import('../../src/components/billing-dashboard/quotes/quoteLineItemDraft')>()),
  buildDraftLocalId: () => `local-${Math.random().toString(36).slice(2, 10)}`,
  createDraftQuoteItemFromQuoteItem: (item: any) => ({
    local_id: item.quote_item_id,
    quote_item_id: item.quote_item_id,
    description: item.description,
    quantity: Number(item.quantity ?? 0),
    unit_price: Number(item.unit_price ?? 0),
    is_optional: Boolean(item.is_optional),
    is_selected: item.is_selected ?? true,
    is_recurring: Boolean(item.is_recurring),
    is_discount: Boolean(item.is_discount),
    billing_frequency: item.billing_frequency ?? null,
    is_taxable: item.is_taxable ?? true,
    location_id: null,
  }),
  draftBaseItemId: (item: any) => item.quote_item_id ?? item.local_id,
  draftTaxRowKey: (item: any) => item.quote_item_id ?? item.local_id,
  toDraftTaxItem: (item: any) => ({ id: item.quote_item_id ?? item.local_id, quantity: item.quantity, unit_price: item.unit_price }),
  calculateDraftNetTotals: () => ({ subtotal: 0, discount_total: 0, optional_subtotal: 0 }),
  calculateDraftMonthlyRecurringNet: () => 0,
  calculateDraftCadenceSummary: () => [],
  formatDraftQuoteMoney: (value: number) => `$${(Number(value ?? 0) / 100).toFixed(2)}`,
  resolveDraftDiscountAmounts: () => new Map(),
}));

import QuoteForm from '../../src/components/billing-dashboard/quotes/QuoteForm';

const template = {
  quote_id: 'tmpl-1',
  title: 'Template Title',
  description: 'Template description',
  client_notes: 'Template notes',
  terms_and_conditions: 'Terms line one\n\nTerms line two',
  currency_code: 'EUR',
  po_number: 'PO-123',
  is_template: true,
  quote_items: [
    {
      quote_item_id: 'ti-1',
      description: 'Managed Endpoint',
      quantity: 3,
      unit_price: 1200,
      cost: null,
      cost_currency: null,
      is_recurring: true,
      is_taxable: true,
      is_optional: false,
      is_selected: true,
    },
    {
      quote_item_id: 'ti-2',
      description: 'Onboarding',
      quantity: 1,
      unit_price: 5000,
      cost: null,
      cost_currency: null,
      is_recurring: false,
      is_taxable: true,
      is_optional: false,
      is_selected: true,
    },
  ],
};

const editQuote = {
  quote_id: 'quote-1',
  quote_number: 'Q-1',
  title: '',
  status: 'draft',
  client_id: 'client-1',
  contact_id: '',
  template_id: 'layout-9',
  currency_code: 'USD',
  quote_items: [],
  updated_at: '2026-01-01T00:00:00.000Z',
};

const renderForm = (props: Record<string, unknown> = {}) =>
  render(
    <QuoteForm quoteId="new" onCancel={vi.fn()} onSaved={vi.fn()} {...(props as any)} />,
  );

/** A changed draft can be saved once the preview of the change has arrived. */
const saveEnabled = () => waitFor(
  () => expect((document.getElementById('quote-form-save') as HTMLButtonElement).disabled).toBe(false),
  { timeout: 3000 },
);

describe('QuoteForm template instantiation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    lineItemsEditorMock.current = null;
    termsEditorMock.current = null;
    quickAddClientMock.current = null;
    actions.listQuotes.mockResolvedValue({
      data: [{ quote_id: 'tmpl-1', title: 'Template Title', currency_code: 'EUR' }],
    });
    getQuoteDocumentTemplatesMock.mockResolvedValue([]);
    actions.getQuoteApprovalSettings.mockResolvedValue({ approvalRequired: false });
    getDefaultBillingSettingsMock.mockResolvedValue({ defaultCurrencyCode: 'USD' });
    clientCatalog.current = ([]);
    getActiveLocationsMock.mockResolvedValue([]);
    getContactsMock.mockResolvedValue([]);
    actions.createQuoteFromTemplate.mockResolvedValue({
      quote_id: 'new-1',
      quote_items: template.quote_items,
    });
    actions.createQuote.mockResolvedValue({ quote_id: 'new-2', quote_items: [] });
    actions.updateQuote.mockResolvedValue({ quote_id: 'quote-1' });
    actions.addQuoteItem.mockResolvedValue({ quote_item_id: 'qi-new' });
    actions.updateQuoteItem.mockResolvedValue({ quote_item_id: 'qi-new' });
    actions.saveQuoteWithItems.mockResolvedValue({ quote_id: 'quote-1', quote_items: [] });
  });

  afterEach(() => {
    cleanup();
  });

  it('confirms invoice conversion and keeps a link to the saved invoice after reloading', async () => {
    const acceptedQuote = { ...editQuote, status: 'accepted', quote_items: [template.quote_items[1]] };
    const convertedQuote = { ...acceptedQuote, converted_invoice_id: 'invoice-1' };
    actions.getQuote.mockResolvedValue(acceptedQuote);
    actions.getQuoteConversionPreview.mockResolvedValue({
      contract_items: [], invoice_items: [template.quote_items[1]], sales_order_items: [], excluded_items: [], contract_discounts: [], contract_monthly_before_discounts: 0, contract_monthly_total: 0,
    });
    actions.convertQuoteToInvoice.mockResolvedValue({
      quote: convertedQuote, invoice: { invoice_id: 'invoice-1', invoice_number: 'INV-193' },
    });
    const view = renderForm({ quoteId: 'quote-1' });
    fireEvent.click((await screen.findAllByText('Convert to…'))[0]);
    fireEvent.click(await screen.findByText('Create draft invoice'));
    await waitFor(() => expect(toastMock.success).toHaveBeenCalled());
    expect(screen.getByRole('link', { name: 'Open converted invoice' }).getAttribute('href'))
      .toBe('/msp/billing?tab=invoicing&subtab=drafts&invoiceId=invoice-1');
    expect(screen.queryByText('Convert to…')).toBeNull();

    view.unmount();
    actions.getQuote.mockResolvedValue(convertedQuote);
    renderForm({ quoteId: 'quote-1' });
    await screen.findByRole('link', { name: 'Open converted invoice' });
    expect(screen.queryByText('Convert to…')).toBeNull();
  });

  // Absent and null both mean the user cannot read the amount; 0 is an amount.
  it.each([
    ['absent', {}, {}, {}],
    ['null', { total_price: null }, { amount: null, percentage: null, discount_type: null }, { contract_monthly_total: null }],
    ['a visible 0', { total_price: 0 }, { amount: 0, percentage: null, discount_type: 'fixed' }, { contract_monthly_total: 0 }],
  ])('shows conversion preview amounts that are %s', async (kind, lineMoney, discountMoney, totalMoney) => {
    const line = (quote_item_id: string) => ({ quote_item_id, description: quote_item_id, quantity: 1, ...lineMoney });
    actions.getQuote.mockResolvedValue({ ...editQuote, status: 'accepted', quote_items: [template.quote_items[1]] });
    actions.getQuoteConversionPreview.mockResolvedValue({
      sales_order_items: [line('order-line')], contract_items: [line('contract-line')], invoice_items: [line('invoice-line')],
      excluded_items: [], existing_sales_order: null,
      contract_discounts: [{
        quote_item_id: 'discount', line_quote_item_id: 'contract-line', description: 'Carried', line_description: 'contract-line',
        ...discountMoney,
      }],
      ...totalMoney,
    });
    renderForm({ quoteId: 'quote-1' });
    fireEvent.click((await screen.findAllByText('Convert to…'))[0]);

    const discounts = await screen.findByTestId('quote-conversion-contract-discounts');
    const amount = kind === 'a visible 0' ? '$0.00' : 'Hidden';
    for (const id of ['order-line', 'contract-line', 'invoice-line']) {
      const card = screen.getAllByText(id, { selector: 'div.font-medium' })[0].parentElement!;
      expect(card.textContent).toContain(`Qty 1 · ${amount}`);
    }
    expect(discounts.textContent).toContain(kind === 'a visible 0' ? '• -$0.00' : '• Hidden');
    expect(discounts.textContent).not.toContain('undefined');
    expect(screen.getByTestId('quote-conversion-contract-monthly-total').textContent)
      .toBe(`Monthly total after discounts: ${amount}`);
    const dialogText = discounts.closest('section')!.parentElement!.textContent;
    if (kind !== 'a visible 0') expect(dialogText).not.toContain('$0.00');
  });

  it('shows conversion errors while retaining the conversion dialog for retry', async () => {
    actions.getQuote.mockResolvedValue({ ...editQuote, status: 'accepted', quote_items: [template.quote_items[1]] });
    actions.getQuoteConversionPreview.mockResolvedValue({
      contract_items: [], invoice_items: [template.quote_items[1]], sales_order_items: [], excluded_items: [], contract_discounts: [], contract_monthly_before_discounts: 0, contract_monthly_total: 0,
    });
    actions.convertQuoteToInvoice.mockRejectedValue(new Error('Invoice creation failed'));
    renderForm({ quoteId: 'quote-1' });
    fireEvent.click((await screen.findAllByText('Convert to…'))[0]);
    fireEvent.click(await screen.findByText('Create draft invoice'));
    await waitFor(() => expect(toastMock.error).toHaveBeenCalledWith('Invoice creation failed'));
    expect(screen.getByText('Create draft invoice').hasAttribute('disabled')).toBe(false);
    expect(screen.queryByRole('link', { name: 'Open converted invoice' })).toBeNull();
  });

  it('T002: deep link prefills terms, notes, description, PO number, currency and line items', async () => {
    actions.getQuote.mockResolvedValue(template);
    const view = renderForm({ initialContext: { clientId: 'client-1', sourceTemplateId: 'tmpl-1' } });

    await waitFor(() => expect(lineItemsEditorMock.current?.items).toHaveLength(2));
    expect(actions.getQuote).toHaveBeenCalledWith('tmpl-1');

    // Seed once (F007): a re-render with fresh prop identities must not
    // re-apply the template. This fails loudly if the loadFormData effect
    // dependency list is ever broadened (and the once-guard is not there).
    view.rerender(
      <QuoteForm
        quoteId="new"
        onCancel={vi.fn()}
        onSaved={vi.fn()}
        initialContext={{ clientId: 'client-1', sourceTemplateId: 'tmpl-1' }}
      />,
    );
    await waitFor(() => expect(actions.getQuote).toHaveBeenCalledTimes(1));

    fireEvent.click(document.getElementById('quote-form-save') as HTMLButtonElement);
    await waitFor(() => expect(actions.createQuoteFromTemplate).toHaveBeenCalledTimes(1));

    const [templateId, payload] = actions.createQuoteFromTemplate.mock.calls[0];
    expect(templateId).toBe('tmpl-1');
    expect(payload).toMatchObject({
      title: 'Template Title',
      description: 'Template description',
      client_notes: 'Template notes',
      terms_and_conditions: 'Terms line one\n\nTerms line two',
      po_number: 'PO-123',
      currency_code: 'EUR',
    });
  });

  it('keeps "No image" of a template line and makes no choice for the other lines', async () => {
    const [plain, other] = template.quote_items;
    actions.getQuote.mockResolvedValue({ ...template, quote_items: [{ ...plain, image_hidden: true }, other] });
    renderForm({ initialContext: { clientId: 'client-1', sourceTemplateId: 'tmpl-1' } });
    await waitFor(() => expect(lineItemsEditorMock.current?.items).toHaveLength(2));
    fireEvent.click(document.getElementById('quote-form-save') as HTMLButtonElement);
    await waitFor(() => expect(actions.createQuoteFromTemplate).toHaveBeenCalledTimes(1));
    const [, payload] = actions.createQuoteFromTemplate.mock.calls[0];
    expect(payload.items.map((item: any) => item.image_choice)).toEqual(['none', undefined]);
  });

  it('T003: deep-linked create routes through createQuoteFromTemplate without re-persisting line items', async () => {
    actions.getQuote.mockResolvedValue(template);
    const view = renderForm({ initialContext: { clientId: 'client-1', sourceTemplateId: 'tmpl-1' } });

    await waitFor(() => expect(lineItemsEditorMock.current?.items).toHaveLength(2));

    // Seed once (F007): re-rendering must not fetch/apply the source template a
    // second time, so the server-created line items are not re-seeded.
    view.rerender(
      <QuoteForm
        quoteId="new"
        onCancel={vi.fn()}
        onSaved={vi.fn()}
        initialContext={{ clientId: 'client-1', sourceTemplateId: 'tmpl-1' }}
      />,
    );
    await waitFor(() => expect(actions.getQuote).toHaveBeenCalledTimes(1));

    fireEvent.click(document.getElementById('quote-form-save') as HTMLButtonElement);
    await waitFor(() => expect(actions.createQuoteFromTemplate).toHaveBeenCalledTimes(1));

    expect(actions.createQuote).not.toHaveBeenCalled();
    expect(actions.addQuoteItem).not.toHaveBeenCalled();
    expect(actions.updateQuoteItem).not.toHaveBeenCalled();
  });

  it('T004: edit mode leaves the source template empty and round-trips the layout id', async () => {
    actions.getQuote.mockResolvedValue(editQuote);
    getQuoteDocumentTemplatesMock.mockResolvedValue([
      { template_id: 'layout-9', name: 'Custom Layout', isStandard: false },
    ]);

    renderForm({ quoteId: 'quote-1' });

    const titleInput = await screen.findByLabelText('Title');
    // An unchanged draft cannot be saved, so change something that leaves the title empty.
    fireEvent.change(document.querySelector('textarea')!, { target: { value: 'Scope' } });
    await saveEnabled();
    fireEvent.click(document.getElementById('quote-form-save') as HTMLButtonElement);
    await waitFor(() =>
      expect(screen.getByText('Title is required unless creating from template')).toBeTruthy(),
    );
    expect(actions.saveQuoteWithItems).not.toHaveBeenCalled();

    fireEvent.change(titleInput, { target: { value: 'Edited title' } });
    await saveEnabled();
    fireEvent.click(document.getElementById('quote-form-save') as HTMLButtonElement);

    await waitFor(() => expect(actions.saveQuoteWithItems).toHaveBeenCalledTimes(1));
    const [, { quote: payload }] = actions.saveQuoteWithItems.mock.calls[0];
    expect(payload).toMatchObject({ title: 'Edited title', template_id: 'layout-9' });
    expect(payload).not.toHaveProperty('source_template_id');
  });

  it('T005: a deep link naming a missing template degrades to a blank, submittable quote', async () => {
    actions.getQuote.mockResolvedValue(null);
    renderForm({
      initialContext: { clientId: 'client-1', title: 'Draft quote', sourceTemplateId: 'missing' },
    });

    await screen.findByLabelText('Title');
    expect(actions.getQuote).toHaveBeenCalledWith('missing');

    fireEvent.click(document.getElementById('quote-form-save') as HTMLButtonElement);
    await waitFor(() => expect(actions.createQuote).toHaveBeenCalledTimes(1));

    expect(actions.createQuoteFromTemplate).not.toHaveBeenCalled();
    const [payload] = actions.createQuote.mock.calls[0];
    expect(payload).toMatchObject({ title: 'Draft quote' });
    expect(payload.terms_and_conditions).toBeNull();
  });

  it('T006: an opportunity-seeded title survives template prefill', async () => {
    actions.getQuote.mockResolvedValue(template);
    renderForm({
      initialContext: {
        clientId: 'client-1',
        title: 'Opportunity Title',
        sourceTemplateId: 'tmpl-1',
      },
    });

    await waitFor(() => expect(lineItemsEditorMock.current?.items).toHaveLength(2));

    fireEvent.click(document.getElementById('quote-form-save') as HTMLButtonElement);
    await waitFor(() => expect(actions.createQuoteFromTemplate).toHaveBeenCalledTimes(1));

    const [, payload] = actions.createQuoteFromTemplate.mock.calls[0];
    expect(payload.title).toBe('Opportunity Title');
  });

  it('T007: the "Create from template" picker still prefills after the rename', async () => {
    actions.getQuote.mockResolvedValue(template);
    renderForm({ initialContext: { clientId: 'client-1' } });

    await waitFor(() =>
      expect(document.getElementById('quote-form-template-picker')).not.toBeNull(),
    );
    fireEvent.change(document.getElementById('quote-form-template-picker') as HTMLSelectElement, {
      target: { value: 'tmpl-1' },
    });

    await waitFor(() => expect(lineItemsEditorMock.current?.items).toHaveLength(2));

    fireEvent.click(document.getElementById('quote-form-save') as HTMLButtonElement);
    await waitFor(() => expect(actions.createQuoteFromTemplate).toHaveBeenCalledTimes(1));

    const [templateId, payload] = actions.createQuoteFromTemplate.mock.calls[0];
    expect(templateId).toBe('tmpl-1');
    expect(payload.terms_and_conditions).toBe('Terms line one\n\nTerms line two');
  });

  it('T008: editing the rich-text terms editor flows the plain-text projection into the saved quote', async () => {
    actions.getQuote.mockResolvedValue(null);
    renderForm({ initialContext: { clientId: 'client-1', title: 'Draft quote' } });

    // The rich-text editor must render without a SessionProvider crash and be
    // wired to the form: typing content updates the persisted plain-text terms.
    const editor = (await screen.findByTestId('quote-terms-editor-input')) as HTMLTextAreaElement;
    expect(termsEditorMock.current).not.toBeNull();
    fireEvent.change(editor, { target: { value: 'Net 30. See https://example.com/terms' } });

    fireEvent.click(document.getElementById('quote-form-save') as HTMLButtonElement);
    await waitFor(() => expect(actions.createQuote).toHaveBeenCalledTimes(1));

    const [payload] = actions.createQuote.mock.calls[0];
    expect(payload.terms_and_conditions).toBe('Net 30. See https://example.com/terms');
    expect(payload.terms_and_conditions_block).toEqual([
      { type: 'paragraph', content: [{ type: 'text', text: 'Net 30. See https://example.com/terms', styles: {} }] },
    ]);
  });
});

describe('QuoteForm currency source resolution', () => {
  const readCurrency = () =>
    (document.getElementById('quote-currency') as HTMLSelectElement).value;
  const readSource = () =>
    document.getElementById('quote-currency-source')?.textContent ?? '';

  beforeEach(() => {
    vi.clearAllMocks();
    lineItemsEditorMock.current = null;
    termsEditorMock.current = null;
    quickAddClientMock.current = null;
    actions.listQuotes.mockResolvedValue({
      data: [{ quote_id: 'tmpl-1', title: 'Template Title', currency_code: 'EUR' }],
    });
    getQuoteDocumentTemplatesMock.mockResolvedValue([]);
    actions.getQuoteApprovalSettings.mockResolvedValue({ approvalRequired: false });
    getDefaultBillingSettingsMock.mockResolvedValue({ defaultCurrencyCode: 'USD' });
    clientCatalog.current = ([]);
    getActiveLocationsMock.mockResolvedValue([]);
    getContactsMock.mockResolvedValue([]);
    actions.createQuote.mockResolvedValue({ quote_id: 'new-2', quote_items: [] });
    actions.updateQuote.mockResolvedValue({ quote_id: 'quote-1' });
    actions.createQuoteFromTemplate.mockResolvedValue({ quote_id: 'new-1', quote_items: [] });
  });

  afterEach(() => {
    cleanup();
  });

  it('F008/F009/F015: seeds the initial-context client currency and re-resolves on select and clear', async () => {
    clientCatalog.current = ([
      { client_id: 'client-aud', client_name: 'Aussie Co', default_currency_code: 'AUD' },
      { client_id: 'client-gbp', client_name: 'Brit Co', default_currency_code: 'GBP' },
    ]);

    renderForm({ initialContext: { clientId: 'client-aud' } });

    await screen.findByLabelText('Title');
    await waitFor(() => expect(readSource()).toBe('Client default for Aussie Co'));
    expect(readCurrency()).toBe('AUD');

    fireEvent.change(document.getElementById('quote-client') as HTMLSelectElement, {
      target: { value: 'client-gbp' },
    });
    await waitFor(() => expect(readSource()).toBe('Client default for Brit Co'));
    expect(readCurrency()).toBe('GBP');

    fireEvent.change(document.getElementById('quote-client') as HTMLSelectElement, {
      target: { value: '' },
    });
    await waitFor(() => expect(readSource()).toBe('Tenant default'));
    expect(readCurrency()).toBe('USD');
  });

  it('F010: quick-adding a client applies its default currency and client source', async () => {
    renderForm();

    await screen.findByLabelText('Title');
    await waitFor(() => expect(quickAddClientMock.current).not.toBeNull());

    act(() => {
      quickAddClientMock.current!.onClientAdded({
        client_id: 'client-new',
        client_name: 'New Co',
        default_currency_code: 'GBP',
      });
    });

    await waitFor(() => expect(readSource()).toBe('Client default for New Co'));
    expect(readCurrency()).toBe('GBP');
  });

  it('F011/F012: a business template overrides the client currency and a manual pick sets manual source', async () => {
    clientCatalog.current = ([
      { client_id: 'client-aud', client_name: 'Aussie Co', default_currency_code: 'AUD' },
      { client_id: 'client-gbp', client_name: 'Brit Co', default_currency_code: 'GBP' },
    ]);
    actions.getQuote.mockResolvedValue(template);

    renderForm({ initialContext: { clientId: 'client-aud' } });

    await waitFor(() => expect(readSource()).toBe('Client default for Aussie Co'));

    fireEvent.change(document.getElementById('quote-form-template-picker') as HTMLSelectElement, {
      target: { value: 'tmpl-1' },
    });
    await waitFor(() => expect(readSource()).toBe('From quote template Template Title'));
    expect(readCurrency()).toBe('EUR');

    // A source template outranks client defaulting: changing the client keeps
    // the template currency and its source label.
    fireEvent.change(document.getElementById('quote-client') as HTMLSelectElement, {
      target: { value: 'client-gbp' },
    });
    await waitFor(() => expect(readSource()).toBe('From quote template Template Title'));
    expect(readCurrency()).toBe('EUR');

    fireEvent.change(document.getElementById('quote-currency') as HTMLSelectElement, {
      target: { value: 'GBP' },
    });
    await waitFor(() => expect(readSource()).toBe('Selected manually'));
    expect(readCurrency()).toBe('GBP');
  });

  it('F013: editing a saved quote keeps its currency and labels it saved rather than re-defaulting', async () => {
    getDefaultBillingSettingsMock.mockResolvedValue({ defaultCurrencyCode: 'AUD' });
    actions.getQuote.mockResolvedValue({ ...editQuote, currency_code: 'USD' });

    renderForm({ quoteId: 'quote-1' });

    await screen.findByLabelText('Title');
    await waitFor(() => expect(readSource()).toBe('Saved on this quote'));
    expect(readCurrency()).toBe('USD');
  });

  it('F014: editing a saved business template labels the saved-on-template source', async () => {
    actions.getQuote.mockResolvedValue({ ...template, is_template: true, currency_code: 'EUR' });

    renderForm({ quoteId: 'tmpl-1', initialIsTemplate: true });

    await waitFor(() => expect(readSource()).toBe('Saved on this template'));
    expect(readCurrency()).toBe('EUR');
  });
});

const createDeferred = <T,>() => {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
};

const workflowQuote = (status: string) => ({
  ...editQuote,
  status,
  quote_items: [],
});

describe('QuoteForm quote status change callback', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    lineItemsEditorMock.current = null;
    termsEditorMock.current = null;
    actions.listQuotes.mockResolvedValue({ data: [] });
    getQuoteDocumentTemplatesMock.mockResolvedValue([]);
    actions.getQuoteApprovalSettings.mockResolvedValue({ approvalRequired: false });
    getDefaultBillingSettingsMock.mockResolvedValue({ defaultCurrencyCode: 'USD' });
    clientCatalog.current = ([]);
    getActiveLocationsMock.mockResolvedValue([]);
    getContactsMock.mockResolvedValue([]);
  });

  afterEach(() => {
    cleanup();
  });

  it('T001/F002: a successful send awaits the parent refresh callback exactly once', async () => {
    actions.getQuote.mockResolvedValue(workflowQuote('draft'));
    actions.sendQuote.mockResolvedValue(workflowQuote('sent'));
    senderActions.list.mockResolvedValue({
      senders: [{ sender_id: 'first', email_address: 'first@example.test' }, { sender_id: 'second', email_address: 'second@example.test' }],
      effectiveSenderId: null,
      effectiveSenderAddress: 'provider@example.test',
      allowOverride: true,
    });
    const deferred = createDeferred<void>();
    const onQuoteStatusChanged = vi.fn(() => deferred.promise);

    renderForm({ quoteId: 'quote-1', onQuoteStatusChanged });
    await screen.findByLabelText('Title');

    fireEvent.click(document.getElementById('quote-form-send') as HTMLButtonElement);
    const senderSelect = await screen.findByLabelText('From') as HTMLSelectElement;
    expect(senderSelect.value).toBe('__default__');
    expect(screen.getByRole('option', { name: 'Use default sender (provider@example.test)' })).not.toBeNull();
    await waitFor(() => expect(document.getElementById('quote-form-send-confirm')).not.toBeNull());
    fireEvent.click(document.getElementById('quote-form-send-confirm') as HTMLButtonElement);

    await waitFor(() => expect(actions.sendQuote).toHaveBeenCalledTimes(1));
    expect(actions.sendQuote).toHaveBeenCalledWith('quote-1', expect.objectContaining({ senderId: undefined, email_addresses: undefined, message: undefined }));
    await waitFor(() => expect(onQuoteStatusChanged).toHaveBeenCalledTimes(1));

    // Awaited, not fired-and-forgotten: the workflow stays busy and the send
    // dialog stays open until the parent refresh settles.
    expect((document.getElementById('quote-form-send-confirm') as HTMLButtonElement).disabled).toBe(true);
    expect(document.getElementById('quote-form-send-confirm')).not.toBeNull();

    deferred.resolve();
    await waitFor(() => expect(document.getElementById('quote-form-send-confirm')).toBeNull());
  });

  it('T001/F003: a successful resend awaits the parent refresh callback exactly once', async () => {
    actions.getQuote.mockResolvedValue(workflowQuote('sent'));
    actions.resendQuote.mockResolvedValue(workflowQuote('sent'));
    const deferred = createDeferred<void>();
    const onQuoteStatusChanged = vi.fn(() => deferred.promise);

    renderForm({ quoteId: 'quote-1', onQuoteStatusChanged });
    await screen.findByLabelText('Title');

    fireEvent.click(document.getElementById('quote-form-resend-menu-item') as HTMLButtonElement);

    await waitFor(() => expect(actions.resendQuote).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(onQuoteStatusChanged).toHaveBeenCalledTimes(1));
    // The success notice only lands after the awaited callback resolves.
    expect(screen.queryByText('Quote resent.')).toBeNull();

    deferred.resolve();
    await waitFor(() => expect(screen.getByText('Quote resent.')).toBeTruthy());
  });

  it('T001/F004: a successful approval awaits the parent refresh callback exactly once', async () => {
    actions.getQuote.mockResolvedValue(workflowQuote('pending_approval'));
    actions.approveQuote.mockResolvedValue(workflowQuote('approved'));
    const deferred = createDeferred<void>();
    const onQuoteStatusChanged = vi.fn(() => deferred.promise);

    renderForm({ quoteId: 'quote-1', onQuoteStatusChanged });
    await screen.findByLabelText('Title');

    fireEvent.click(document.getElementById('quote-form-approve') as HTMLButtonElement);
    await waitFor(() => expect(document.getElementById('quote-form-approval-confirm')).not.toBeNull());
    fireEvent.click(document.getElementById('quote-form-approval-confirm') as HTMLButtonElement);

    await waitFor(() => expect(actions.approveQuote).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(onQuoteStatusChanged).toHaveBeenCalledTimes(1));
    expect(document.getElementById('quote-form-approval-confirm')).not.toBeNull();

    deferred.resolve();
    await waitFor(() => expect(document.getElementById('quote-form-approval-confirm')).toBeNull());
  });

  it('T001/F005: a returned action error does not invoke the parent callback', async () => {
    actions.getQuote.mockResolvedValue(workflowQuote('draft'));
    actions.sendQuote.mockResolvedValue({ messageKey: 'send_failed', message: 'Send failed' });
    const onQuoteStatusChanged = vi.fn();

    renderForm({ quoteId: 'quote-1', onQuoteStatusChanged });
    await screen.findByLabelText('Title');

    fireEvent.click(document.getElementById('quote-form-send') as HTMLButtonElement);
    await waitFor(() => expect(document.getElementById('quote-form-send-confirm')).not.toBeNull());
    fireEvent.click(document.getElementById('quote-form-send-confirm') as HTMLButtonElement);

    await waitFor(() => expect(screen.getByText('Send failed')).toBeTruthy());
    expect(onQuoteStatusChanged).not.toHaveBeenCalled();
  });

  it('T001/F005: a permission error does not invoke the parent callback', async () => {
    actions.getQuote.mockResolvedValue(workflowQuote('pending_approval'));
    actions.approveQuote.mockResolvedValue({ permissionError: 'Forbidden' });
    const onQuoteStatusChanged = vi.fn();

    renderForm({ quoteId: 'quote-1', onQuoteStatusChanged });
    await screen.findByLabelText('Title');

    fireEvent.click(document.getElementById('quote-form-approve') as HTMLButtonElement);
    await waitFor(() => expect(document.getElementById('quote-form-approval-confirm')).not.toBeNull());
    fireEvent.click(document.getElementById('quote-form-approval-confirm') as HTMLButtonElement);

    await waitFor(() => expect(screen.getByText('Forbidden')).toBeTruthy());
    expect(onQuoteStatusChanged).not.toHaveBeenCalled();
  });

  it('T001/F005: a thrown action failure does not invoke the parent callback', async () => {
    actions.getQuote.mockResolvedValue(workflowQuote('sent'));
    actions.resendQuote.mockRejectedValue(new Error('Resend exploded'));
    const onQuoteStatusChanged = vi.fn();

    renderForm({ quoteId: 'quote-1', onQuoteStatusChanged });
    await screen.findByLabelText('Title');

    fireEvent.click(document.getElementById('quote-form-resend-menu-item') as HTMLButtonElement);

    await waitFor(() => expect(screen.getByText('Resend exploded')).toBeTruthy());
    expect(onQuoteStatusChanged).not.toHaveBeenCalled();
  });
});
describe('QuoteForm engine-sourced totals (alga-2026-0003321)', () => {
  // QTX-CAP-1: region QTX-CAP at 10% capped at $25, lines $1,000 and $100. The
  // stale persisted tax_rate on the rows is 10, so any client-side rate x amount
  // arithmetic would show Tax $110 / Total $1,210. The engine says $35 / $1,135.
  // The saved figures differ from both, so a figure's origin is never ambiguous.
  const capQuote = {
    ...editQuote,
    currency_code: 'USD',
    subtotal: 120000,
    discount_total: 0,
    tax: 0,
    total_amount: 120000,
    quote_items: [
      { quote_item_id: 'cap-1', description: 'Managed service', quantity: 1, unit_price: 100000, tax_rate: 10, is_taxable: true },
      { quote_item_id: 'cap-2', description: 'Add-on', quantity: 1, unit_price: 10000, tax_rate: 10, is_taxable: true },
    ],
  };
  const engineResult = {
    rows: {},
    totals: {
      subtotal: 110000, discount_total: 0, tax: 3500, total_amount: 113500,
      optional_subtotal: 0, optional_tax: 0, optional_total: 0,
    },
  };

  beforeEach(() => {
    vi.clearAllMocks();
    lineItemsEditorMock.current = null;
    actions.listQuotes.mockResolvedValue({ data: [] });
    getQuoteDocumentTemplatesMock.mockResolvedValue([]);
    actions.getQuoteApprovalSettings.mockResolvedValue({ approvalRequired: false });
    getDefaultBillingSettingsMock.mockResolvedValue({ defaultCurrencyCode: 'USD' });
    clientCatalog.current = [];
    getActiveLocationsMock.mockResolvedValue([]);
    getContactsMock.mockResolvedValue([]);
    actions.getQuote.mockResolvedValue(capQuote);
  });

  afterEach(() => {
    cleanup();
  });

  // The preview starts at the first unsaved change.
  const editFirstLine = async () => {
    await act(async () => {
      const editor = lineItemsEditorMock.current as any;
      editor.onChange(editor.items.map((item: any, index: number) => (index === 0 ? { ...item, quantity: 2 } : item)));
    });
  };

  it('shows the engine total, never a value computed in the browser, and asks with the quote currency', async () => {
    const pending = createDeferred<typeof engineResult>();
    actions.calculateQuoteDraftTax.mockReturnValue(pending.promise);

    renderForm({ quoteId: 'quote-1' });
    await screen.findByLabelText('Title');
    await editFirstLine();

    // Request in flight, nothing returned yet: the saved figure, not a computed one.
    await waitFor(() => expect(actions.calculateQuoteDraftTax).toHaveBeenCalled(), { timeout: 3000 });
    expect(document.getElementById('quote-form-sidebar-total')?.textContent).toBe('$1200.00');
    expect(document.body.textContent).not.toContain('$1210.00');

    pending.resolve(engineResult);
    await waitFor(() => expect(document.getElementById('quote-form-sidebar-total')?.textContent).toBe('$1135.00'));
    expect(document.body.textContent).toContain('$35.00');
    expect(document.body.textContent).not.toContain('$1210.00');
    expect(document.body.textContent).not.toContain('$110.00');

    const request = actions.calculateQuoteDraftTax.mock.calls.at(-1)![0];
    expect(request.currency_code).toBe('USD');
    expect(request.quote_id).toBe('quote-1');
    expect(request.items.map((item: any) => item.id)).toEqual(['cap-1', 'cap-2']);
  });
  it.each([
    ['a rejected call', () => actions.calculateQuoteDraftTax.mockRejectedValue(new Error('boom'))],
    ['a permission error', () => actions.calculateQuoteDraftTax.mockResolvedValue({ permissionError: 'Permission denied' })],
    ['a message error', () => actions.calculateQuoteDraftTax.mockResolvedValue({ actionError: 'nope' })],
  ])('tells the user the totals are not current after %s, never showing the old figures', async (_label, arrange) => {
    actions.calculateQuoteDraftTax.mockResolvedValueOnce(engineResult);
    renderForm({ quoteId: 'quote-1' });
    await screen.findByLabelText('Title');
    await editFirstLine();
    await waitFor(() => expect(document.getElementById('quote-form-sidebar-total')?.textContent).toBe('$1135.00'), { timeout: 3000 });
    expect(document.getElementById('quote-form-sidebar-total-error')).toBeNull();

    // Next engine call fails (the edit that triggers it is simulated by the line-items editor stub).
    arrange();
    await act(async () => {
      (lineItemsEditorMock.current as any)?.onChange?.([
        ...capQuote.quote_items.map((q) => ({ ...q, local_id: q.quote_item_id })),
        { local_id: 'new', description: 'x', quantity: 1, unit_price: 5, is_taxable: true },
      ]);
    });

    await waitFor(() => expect(document.getElementById('quote-form-sidebar-total-error')).not.toBeNull(), { timeout: 3000 });
    expect(document.getElementById('quote-form-sidebar-total-error')?.textContent).toContain('could not be calculated');
    expect(document.body.textContent).toContain('could not be calculated and are hidden');
    expect(document.getElementById('quote-form-sidebar-total')?.textContent).toBe('—');
  });

  it('hides every engine-backed figure after a failed call: optional total, discount sign, badges and note', async () => {
    const richResult = {
      rows: {
        'cap-1': { taxAmount: 0, taxPercentage: 0, taxRegion: 'QTX-CAP', taxUnresolved: true },
        'cap-2': { taxAmount: 3500, taxPercentage: 10, taxRegion: 'QTX-CAP', taxUnresolved: false },
      },
      totals: {
        subtotal: 110000, discount_total: 4200, tax: 3500, total_amount: 109300,
        optional_subtotal: 7700, optional_tax: 0, optional_total: 7700,
      },
    };
    const rowsOf = () => (lineItemsEditorMock.current as any)?.rowTaxById as Record<string, any> | null | undefined;
    const hasUnresolvedRows = () => Object.values(rowsOf() ?? {}).some((row: any) => row.taxUnresolved);

    actions.calculateQuoteDraftTax.mockResolvedValueOnce(richResult);
    renderForm({ quoteId: 'quote-1' });
    await screen.findByLabelText('Title');
    await editFirstLine();
    await waitFor(() => expect(document.getElementById('quote-form-sidebar-total')?.textContent).toBe('$1093.00'), { timeout: 3000 });

    expect(document.body.textContent).toContain('Optional if selected');
    expect(document.body.textContent).toContain('$77.00');
    expect(document.body.textContent).toContain('−$42.00');
    expect(document.getElementById('quote-tax-unresolved-note')).not.toBeNull();
    expect(hasUnresolvedRows()).toBe(true);

    actions.calculateQuoteDraftTax.mockRejectedValue(new Error('boom'));
    const edit = async (extra: string) => {
      await act(async () => {
        (lineItemsEditorMock.current as any)?.onChange?.([
          ...capQuote.quote_items.map((q) => ({ ...q, local_id: q.quote_item_id })),
          { local_id: extra, description: 'x', quantity: 1, unit_price: 5, is_taxable: true },
        ]);
      });
    };
    await edit('new-1');
    await waitFor(() => expect(document.getElementById('quote-form-sidebar-total-error')).not.toBeNull(), { timeout: 3000 });

    const text = document.body.textContent ?? '';
    expect(text).not.toContain('$77.00');
    expect(text).not.toContain('Optional if selected');
    expect(text).not.toContain('−—');
    expect(text).not.toContain('−$42.00');
    expect(document.getElementById('quote-tax-unresolved-note')).toBeNull();
    expect(hasUnresolvedRows()).toBe(false);
    expect(text).toContain('Tax and totals could not be calculated and are hidden until the next successful update');
    expect(text).not.toContain('may be out of date');
    const discountRow = Array.from(document.querySelectorAll('dt'))
      .find((dt) => dt.textContent === 'Discounts')?.parentElement;
    expect(discountRow?.querySelector('dd')?.textContent).toBe('—');

    // A following successful call brings the figures back.
    actions.calculateQuoteDraftTax.mockResolvedValue(richResult);
    await edit('new-2');
    await waitFor(() => expect(document.getElementById('quote-form-sidebar-total-error')).toBeNull(), { timeout: 3000 });
    await waitFor(() => expect(document.body.textContent).toContain('−$42.00'));
    expect(document.body.textContent).toContain('$77.00');
    expect(document.getElementById('quote-tax-unresolved-note')).not.toBeNull();
    expect(hasUnresolvedRows()).toBe(true);
  });
});

describe('QuoteForm shows the saved total (alga-2027-0003963)', () => {
  const line = (id: string, overrides: Record<string, unknown> = {}) => ({
    quote_item_id: id, description: id, quantity: 1, unit_price: 25000, cost: null, cost_currency: null,
    is_taxable: true, tax_amount: 0, tax_rate: 0, tax_region: 'R1', tax_unresolved: false, ...overrides,
  });
  // Saved $500.00; the calculation worked out today says $530.00.
  const savedQuote = (overrides: Record<string, unknown> = {}) => ({
    ...editQuote,
    title: 'Saved quote',
    subtotal: 51000,
    discount_total: 1000,
    tax: 0,
    total_amount: '50000',
    quote_items: [line('l-1'), line('l-2')],
    ...overrides,
  });
  const calculated = (overrides: Record<string, unknown> = {}, rows: Record<string, unknown> = {}) => ({
    rows,
    totals: {
      subtotal: 52000, discount_total: 2000, tax: 3000, total_amount: 53000,
      optional_subtotal: 0, optional_tax: 0, optional_total: 0, ...overrides,
    },
  });
  const SAVED = { total: '$500.00', Subtotal: '$510.00', Discounts: '−$10.00', Tax: '$0.00' };
  const CALCULATED = { total: '$530.00', Subtotal: '$520.00', Discounts: '−$20.00', Tax: '$30.00' };
  const NON_DRAFT_STATUSES = [
    'pending_approval', 'approved', 'sent', 'accepted', 'rejected', 'expired', 'cancelled', 'converted', 'superseded',
  ];

  const total = () => document.getElementById('quote-form-sidebar-total')?.textContent;
  const row = (label: string) =>
    Array.from(document.querySelectorAll('dt'))
      .find((dt) => dt.textContent === label)?.parentElement?.querySelector('dd')?.textContent ?? null;
  const figures = () => ({ total: total(), Subtotal: row('Subtotal'), Discounts: row('Discounts'), Tax: row('Tax') });
  const editor = () => lineItemsEditorMock.current as any;
  const edit = async (change: (items: any[]) => any[]) => {
    await act(async () => { editor().onChange(change(editor().items)); });
  };
  const setQuantity = (quantity: number) =>
    edit((items) => items.map((item, index) => (index === 0 ? { ...item, quantity } : item)));
  /** Past the debounce, so any calculation the form asked for has landed. */
  const settle = async () => {
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 600)); });
  };
  const open = async (quote: Record<string, unknown>) => {
    actions.getQuote.mockResolvedValue(quote);
    renderForm({ quoteId: 'quote-1' });
    await screen.findByLabelText('Title');
    await settle();
  };
  const save = async () => {
    await act(async () => {
      fireEvent.click(document.getElementById('quote-form-save-menu-item') as HTMLButtonElement);
    });
  };

  beforeEach(() => {
    vi.clearAllMocks();
    lineItemsEditorMock.current = null;
    termsEditorMock.current = null;
    actions.listQuotes.mockResolvedValue({ data: [] });
    getQuoteDocumentTemplatesMock.mockResolvedValue([]);
    actions.getQuoteApprovalSettings.mockResolvedValue({ approvalRequired: false });
    getDefaultBillingSettingsMock.mockResolvedValue({ defaultCurrencyCode: 'USD' });
    clientCatalog.current = [];
    getActiveLocationsMock.mockResolvedValue([]);
    getContactsMock.mockResolvedValue([]);
    actions.calculateQuoteDraftTax.mockResolvedValue(calculated());
  });

  afterEach(() => {
    cleanup();
  });

  it.each(NON_DRAFT_STATUSES)('shows the saved figures on a %s quote', async (status) => {
    await open(savedQuote({ status }));
    expect(figures()).toEqual(SAVED);
  });

  it('shows the saved figures on a draft with no unsaved changes, and writes nothing', async () => {
    await open(savedQuote());
    expect(figures()).toEqual(SAVED);
    expect(actions.calculateQuoteDraftTax).not.toHaveBeenCalled();
    expect(actions.saveQuoteWithItems).not.toHaveBeenCalled();
    expect(actions.updateQuote).not.toHaveBeenCalled();
  });

  it('previews a changed line and returns to the saved total when the change is undone', async () => {
    await open(savedQuote());
    await setQuantity(2);
    expect(total()).toBe('$500.00');
    expect(document.getElementById('quote-form-sidebar-total')?.getAttribute('aria-busy')).toBe('true');
    await settle();
    expect(figures()).toEqual(CALCULATED);

    await setQuantity(1);
    expect(figures()).toEqual(SAVED);
    expect(document.getElementById('quote-form-sidebar-total')?.getAttribute('aria-busy')).toBe('false');
  });

  it('previews when only the title changed', async () => {
    await open(savedQuote());
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Renamed' } });
    await settle();
    expect(figures()).toEqual(CALCULATED);
  });

  it('shows the total returned by the save, and keeps showing it', async () => {
    await open(savedQuote());
    await setQuantity(2);
    await settle();
    expect(total()).toBe('$530.00');

    actions.saveQuoteWithItems.mockResolvedValue(savedQuote({
      subtotal: 61000, discount_total: 0, tax: 100, total_amount: 61100,
      quote_items: [line('l-1', { quantity: 2 }), line('l-2')],
    }));
    await save();
    expect(total()).toBe('$611.00');
    await settle();
    expect(total()).toBe('$611.00');
    expect(row('Tax')).toBe('$1.00');
  });

  it('keeps the preview when the save fails', async () => {
    await open(savedQuote());
    await setQuantity(2);
    await settle();
    actions.saveQuoteWithItems.mockResolvedValue({ actionError: 'nope' });
    await save();
    await settle();
    expect(total()).toBe('$530.00');
    expect(editor().items[0].quantity).toBe(2);
  });

  it('takes line tax from the saved lines while the saved total shows', async () => {
    actions.calculateQuoteDraftTax.mockResolvedValue(calculated({}, {
      'l-1': { taxAmount: 0, taxPercentage: 0, taxRegion: 'R2', taxUnresolved: false },
    }));
    await open(savedQuote({ quote_items: [line('l-1', { tax_unresolved: true }), line('l-2')] }));

    expect(editor().rowTaxById['l-1']).toMatchObject({ taxRegion: 'R1', taxUnresolved: true });
    expect(document.getElementById('quote-tax-unresolved-note')).not.toBeNull();
  });

  it('keeps the saved figures without an error when the calculation would fail on a locked quote', async () => {
    actions.calculateQuoteDraftTax.mockRejectedValue(new Error('boom'));
    await open(savedQuote({ status: 'sent' }));
    expect(figures()).toEqual(SAVED);
    expect(document.getElementById('quote-form-sidebar-total-error')).toBeNull();
  });

  it('shows "Hidden", not zero, for saved amounts the user may not read', async () => {
    const { subtotal: _s, discount_total: _d, tax: _t, total_amount: _a, ...unreadable } = savedQuote({ status: 'sent' });
    await open(unreadable);
    expect(figures()).toEqual({ total: 'Hidden', Subtotal: 'Hidden', Discounts: 'Hidden', Tax: 'Hidden' });
  });

  it('does not count a filled-in line location as a change', async () => {
    getActiveLocationsMock.mockResolvedValue([{ location_id: 'loc-1', location_name: 'HQ', is_default: true }]);
    await open(savedQuote({ client_id: 'client-1' }));
    await waitFor(() => expect(editor().items[0].location_id).toBe('loc-1'));
    await settle();
    expect(figures()).toEqual(SAVED);
    expect(actions.calculateQuoteDraftTax).not.toHaveBeenCalled();
  });

  it('does not count a terms editor normalisation as a change, but counts a typed one', async () => {
    const paragraph = (text: string) => ({ type: 'paragraph', content: [{ type: 'text', text, styles: {} }] });
    // Stored JSON comes back with its keys reordered.
    await open(savedQuote({ terms_and_conditions: 'Net 30', terms_and_conditions_block: [{ content: [{ text: 'Net 30', type: 'text', styles: {} }], type: 'paragraph' }] }));

    await act(async () => {
      termsEditorMock.current!.onContentChange!([
        {
          id: 'block-1',
          type: 'paragraph',
          props: { textColor: 'default', backgroundColor: 'default', textAlignment: 'left' },
          content: [{ type: 'text', text: 'Net 30', styles: {} }],
          children: [],
        },
        { id: 'block-2', type: 'paragraph', content: [], children: [] },
      ]);
    });
    await settle();
    expect(figures()).toEqual(SAVED);

    await act(async () => { termsEditorMock.current!.onContentChange!([paragraph('Net 15')]); });
    await settle();
    expect(figures()).toEqual(CALCULATED);
  });

  it('saves unsaved edits before submitting and shows the newly saved lines and total on the locked quote', async () => {
    actions.getQuoteApprovalSettings.mockResolvedValue({ approvalRequired: true });
    await open(savedQuote());
    await setQuantity(3);
    await settle();

    const updatedQuote = savedQuote({
      subtotal: 52000,
      discount_total: 2000,
      tax: 3000,
      total_amount: 53000,
      quote_items: [line('l-1', { quantity: 3 }), line('l-2')],
    });
    actions.saveQuoteWithItems.mockResolvedValue(updatedQuote);
    // The workflow action returns only the header row.
    const { quote_items: _items, ...header } = { ...updatedQuote, status: 'pending_approval' };
    actions.submitQuoteForApproval.mockResolvedValue(header);
    await act(async () => {
      fireEvent.click(document.getElementById('quote-form-submit-approval-footer') as HTMLButtonElement);
    });
    expect(document.getElementById('quote-form-unsaved-dialog')).not.toBeNull();
    await act(async () => {
      fireEvent.click(document.getElementById('quote-form-unsaved-dialog-confirm') as HTMLButtonElement);
    });
    await settle();
    expect(actions.saveQuoteWithItems).toHaveBeenCalledTimes(1);
    expect(actions.submitQuoteForApproval).toHaveBeenCalledTimes(1);
    expect(figures()).toEqual(CALCULATED);
    expect(editor().items.map((item: any) => item.quantity)).toEqual([3, 1]);

    const { quote_items: _again, ...draftHeader } = updatedQuote;
    actions.requestQuoteApprovalChanges.mockResolvedValue(draftHeader);
    await act(async () => {
      fireEvent.click(document.getElementById('quote-form-request-changes-menu-item') as HTMLButtonElement);
    });
    const comment = Array.from(document.querySelectorAll('textarea')).at(-1)!;
    fireEvent.change(comment, { target: { value: 'Please revise' } });
    await act(async () => {
      fireEvent.click(document.getElementById('quote-form-approval-confirm') as HTMLButtonElement);
    });
    await settle();
    expect(actions.requestQuoteApprovalChanges).toHaveBeenCalledTimes(1);
    expect(editor().items.map((item: any) => item.quantity)).toEqual([3, 1]);
    expect(figures()).toEqual(CALCULATED);
  });

  describe('optional lines', () => {
    const withOptional = (status: string) => savedQuote({
      status, quote_items: [line('l-1'), line('l-2', { is_optional: true, is_selected: false })],
    });

    it('still estimates "Optional if selected" beside the saved figures', async () => {
      actions.calculateQuoteDraftTax.mockResolvedValue(calculated({ optional_total: 7700 }));
      await open(withOptional('sent'));
      expect(figures()).toEqual(SAVED);
      expect(row('Optional if selected')).toBe('$77.00');
    });

    it('estimates it from the newly saved lines once edits are saved and submitted', async () => {
      actions.getQuoteApprovalSettings.mockResolvedValue({ approvalRequired: true });
      await open(withOptional('draft'));
      await setQuantity(3);
      await settle();
      const savedUpdated = savedQuote({
        status: 'draft',
        subtotal: 52000,
        discount_total: 2000,
        tax: 3000,
        total_amount: 53000,
        quote_items: [line('l-1', { quantity: 3 }), line('l-2', { is_optional: true, is_selected: false })],
      });
      actions.saveQuoteWithItems.mockResolvedValue(savedUpdated);
      actions.submitQuoteForApproval.mockResolvedValue({ ...savedUpdated, status: 'pending_approval' });
      await act(async () => {
        fireEvent.click(document.getElementById('quote-form-submit-approval-footer') as HTMLButtonElement);
      });
      await act(async () => {
        fireEvent.click(document.getElementById('quote-form-unsaved-dialog-confirm') as HTMLButtonElement);
      });
      await settle();
      expect(actions.saveQuoteWithItems).toHaveBeenCalledTimes(1);
      expect(actions.calculateQuoteDraftTax.mock.calls.at(-1)![0].items[0].quantity).toBe(3);
    });

    it('hides only that row when its calculation fails', async () => {
      actions.calculateQuoteDraftTax.mockRejectedValue(new Error('boom'));
      await open(withOptional('draft'));
      expect(figures()).toEqual(SAVED);
      expect(row('Optional if selected')).toBeNull();
      expect(document.getElementById('quote-form-sidebar-total-error')).toBeNull();
    });

    it('does not preview the result that belongs to the unedited quote', async () => {
      actions.calculateQuoteDraftTax.mockResolvedValue(calculated({ optional_total: 7700 }));
      await open(withOptional('draft'));
      expect(row('Optional if selected')).toBe('$77.00');

      // A title edit leaves the calculation's input as it was.
      fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Renamed' } });
      expect(figures()).toEqual(SAVED);
      expect(document.getElementById('quote-form-sidebar-total')?.getAttribute('aria-busy')).toBe('true');
      await settle();
      expect(figures()).toEqual(CALCULATED);
    });
  });

  describe('saving', () => {
    const button = () => document.getElementById('quote-form-save') as HTMLButtonElement;
    const reason = () => document.getElementById('quote-form-sidebar-total-reason')?.textContent ?? null;
    const REASON = 'Saved total: $500.00. Saving recalculates this quote with the current lines and tax rates.';
    const rename = async (title: string) => {
      await act(async () => { fireEvent.change(screen.getByLabelText('Title'), { target: { value: title } }); });
    };
    /** Calls the handler of a button even while it is disabled, as no route should get past the guard. */
    const forceClick = async (element: Element) => {
      const key = Object.keys(element).find((name) => name.startsWith('__reactProps'))!;
      await act(async () => { (element as any)[key].onClick(); });
    };
    /** Every route to Save: the heading button and the "More actions" item (whose stub ignores `disabled`). */
    const forceEverySaveRoute = async () => {
      await forceClick(button());
      await save();
    };

    it('refuses every save route on an unchanged draft and keeps the saved total', async () => {
      await open(savedQuote());
      expect(button().disabled).toBe(true);
      expect(document.getElementById('quote-form-save-footer')).toBeNull();
      await forceEverySaveRoute();
      expect(actions.saveQuoteWithItems).not.toHaveBeenCalled();
      expect(total()).toBe('$500.00');
      expect(reason()).toBeNull();
    });

    it('shows the new total and why before a title-only edit is saved', async () => {
      await open(savedQuote());
      await rename('Renamed');
      await settle();
      expect(total()).toBe('$530.00');
      expect(reason()).toBe(REASON);
      expect(button().disabled).toBe(false);

      actions.saveQuoteWithItems.mockResolvedValue(savedQuote({ title: 'Renamed', total_amount: 53000 }));
      await act(async () => { fireEvent.click(button()); });
      expect(actions.saveQuoteWithItems).toHaveBeenCalledTimes(1);
      expect(total()).toBe('$530.00');
      expect(reason()).toBeNull();
      expect(button().disabled).toBe(true);
    });

    it('holds Save until the preview of the current edits has arrived', async () => {
      await open(savedQuote());
      await setQuantity(2);
      expect(button().disabled).toBe(true);
      await forceEverySaveRoute();
      expect(actions.saveQuoteWithItems).not.toHaveBeenCalled();
      await settle();
      expect(button().disabled).toBe(false);

      // A second edit: the first preview no longer answers for it, and is not compared.
      await setQuantity(3);
      expect(button().disabled).toBe(true);
      expect(reason()).toBeNull();
      await forceEverySaveRoute();
      expect(actions.saveQuoteWithItems).not.toHaveBeenCalled();
      await settle();
      expect(button().disabled).toBe(false);
      expect(reason()).toBe(REASON);
    });

    it('allows Save once a preview fails, and holds it again during the retry', async () => {
      actions.calculateQuoteDraftTax.mockRejectedValueOnce(new Error('boom'));
      await open(savedQuote());
      await setQuantity(2);
      await settle();
      expect(document.getElementById('quote-form-sidebar-total-error')).not.toBeNull();
      expect(button().disabled).toBe(false);
      expect(reason()).toBeNull();

      let resolve!: (value: unknown) => void;
      actions.calculateQuoteDraftTax.mockReturnValueOnce(new Promise((done) => { resolve = done; }));
      await setQuantity(3);
      expect(button().disabled).toBe(true);
      await settle();
      expect(button().disabled).toBe(true);
      await forceEverySaveRoute();
      expect(actions.saveQuoteWithItems).not.toHaveBeenCalled();

      await act(async () => { resolve(calculated()); });
      expect(button().disabled).toBe(false);
      expect(reason()).toBe(REASON);
    });

    it('saves after a failed preview', async () => {
      actions.calculateQuoteDraftTax.mockRejectedValue(new Error('boom'));
      actions.saveQuoteWithItems.mockResolvedValue(savedQuote());
      await open(savedQuote());
      await setQuantity(2);
      await settle();
      await act(async () => { fireEvent.click(button()); });
      expect(actions.saveQuoteWithItems).toHaveBeenCalledTimes(1);
    });

    it('gives no reason when the totals are equal', async () => {
      actions.calculateQuoteDraftTax.mockResolvedValue(calculated({ total_amount: 50000 }));
      await open(savedQuote());
      await rename('Renamed');
      await settle();
      expect(button().disabled).toBe(false);
      expect(reason()).toBeNull();
    });

    it('treats another currency as a difference', async () => {
      actions.calculateQuoteDraftTax.mockResolvedValue(calculated({ total_amount: 50000 }));
      await open(savedQuote());
      await act(async () => {
        fireEvent.change(document.getElementById('quote-currency')!, { target: { value: 'EUR' } });
      });
      await settle();
      expect(reason()).toBe(REASON);
    });

    it('gives no reason when the saved total may not be read', async () => {
      const { total_amount: _hidden, ...unreadable } = savedQuote();
      await open(unreadable);
      await rename('Renamed');
      await settle();
      expect(total()).toBe('$530.00');
      expect(reason()).toBeNull();
    });

    it('gives no reason when the previewed total rests on a hidden price', async () => {
      await open(savedQuote());
      await edit((items) => items.map((item) => ({ ...item, price_hidden: true, unit_price: undefined })));
      await settle();
      expect(total()).toBe('Hidden');
      expect(reason()).toBeNull();
    });

    it('still saves an existing template that has not changed', async () => {
      actions.saveQuoteWithItems.mockResolvedValue(savedQuote({ is_template: true }));
      await open(savedQuote({ is_template: true }));
      expect(button().disabled).toBe(false);
      await act(async () => { fireEvent.click(button()); });
      expect(actions.saveQuoteWithItems).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['quote', false],
      ['template', true],
    ])('still saves a new %s straight after an edit', async (_kind, isTemplate) => {
      actions.createQuote.mockResolvedValue({ quote_id: 'quote-new', quote_items: [] });
      clientCatalog.current = [{ client_id: 'client-1', client_name: 'Acme' }];
      render(<QuoteForm quoteId={null} initialIsTemplate={isTemplate} initialContext={{ clientId: 'client-1' }} onCancel={vi.fn()} onSaved={vi.fn()} />);
      await screen.findByLabelText('Title');
      await rename('New');
      expect(button().disabled).toBe(false);
      await act(async () => { fireEvent.click(button()); });
      expect(actions.createQuote).toHaveBeenCalledTimes(1);
    });
  });

  it('still calculates for a new quote', async () => {
    renderForm();
    await screen.findByLabelText('Title');
    await settle();
    expect(figures()).toEqual(CALCULATED);
  });

  // A template has no total tile; its line tax still comes from the calculation.
  it('still calculates for a saved template', async () => {
    const rows = { 'l-1': { taxAmount: 0, taxPercentage: 0, taxRegion: 'R2', taxUnresolved: true } };
    actions.calculateQuoteDraftTax.mockResolvedValue(calculated({}, rows));
    await open(savedQuote({ is_template: true }));
    expect(editor().rowTaxById).toEqual(rows);
  });

  describe('unsaved changes gate before submit and send', () => {
    type DraftActionKind = 'submit' | 'send';

    const gateDialog = () => document.getElementById('quote-form-unsaved-dialog');
    const gateTotal = () => document.getElementById('quote-form-unsaved-dialog-total');
    const gateSavedTotal = () => document.getElementById('quote-form-unsaved-dialog-saved-total');
    const gateBack = () => document.getElementById('quote-form-unsaved-dialog-back') as HTMLButtonElement;
    const gateConfirm = () => document.getElementById('quote-form-unsaved-dialog-confirm') as HTMLButtonElement;
    const sendDialog = () => document.getElementById('quote-form-send-dialog');

    const forceClick = async (element: Element) => {
      const key = Object.keys(element).find((name) => name.startsWith('__reactProps'))!;
      await act(async () => { (element as any)[key].onClick(); });
    };

    const openForAction = async (
      action: DraftActionKind,
      quoteOverrides: Record<string, unknown> = {},
      formProps: Record<string, unknown> = {},
    ) => {
      actions.getQuoteApprovalSettings.mockResolvedValue({ approvalRequired: action === 'submit' });
      actions.getQuote.mockResolvedValue(savedQuote(quoteOverrides));
      const rendered = renderForm({ quoteId: 'quote-1', ...formProps });
      await screen.findByLabelText('Title');
      await settle();
      return rendered;
    };

    const triggerAction = async (action: DraftActionKind, buttonId?: string) => {
      const id = buttonId ?? (action === 'submit' ? 'quote-form-submit-approval' : 'quote-form-send');
      await act(async () => {
        fireEvent.click(document.getElementById(id) as HTMLButtonElement);
      });
    };

    const rename = async (title: string) => {
      await act(async () => {
        fireEvent.change(screen.getByLabelText('Title'), { target: { value: title } });
      });
    };

    const editTerms = async (text: string) => {
      await act(async () => {
        termsEditorMock.current!.onContentChange!([
          { type: 'paragraph', content: [{ type: 'text', text, styles: {} }] },
        ]);
      });
    };

    const matchingSavedQuote = (overrides: Record<string, unknown> = {}) =>
      savedQuote({
        subtotal: 52000,
        discount_total: 2000,
        tax: 3000,
        total_amount: 53000,
        quote_items: [line('l-1', { quantity: 2 }), line('l-2')],
        ...overrides,
      });

    // Case 1: No edits (submit & send)
    it.each<DraftActionKind>(['submit', 'send'])('proceeds without gate or save on an unchanged draft (%s)', async (action) => {
      actions.submitQuoteForApproval.mockResolvedValue(savedQuote({ status: 'pending_approval' }));
      await openForAction(action);

      await triggerAction(action);

      expect(gateDialog()).toBeNull();
      expect(actions.saveQuoteWithItems).not.toHaveBeenCalled();
      if (action === 'submit') {
        expect(actions.submitQuoteForApproval).toHaveBeenCalledWith('quote-1');
      } else {
        expect(sendDialog()).not.toBeNull();
      }
    });

    // Case 2: Edited line, title, or terms (submit & send)
    it.each<[DraftActionKind, 'line' | 'title' | 'terms']>([
      ['submit', 'line'],
      ['submit', 'title'],
      ['submit', 'terms'],
      ['send', 'line'],
      ['send', 'title'],
      ['send', 'terms'],
    ])('opens the unsaved dialog without writing when %s is clicked after editing %s', async (action, editKind) => {
      await openForAction(action);
      if (editKind === 'line') await setQuantity(2);
      else if (editKind === 'title') await rename('Updated title');
      else await editTerms('Net 15');
      await settle();

      await triggerAction(action);

      expect(gateDialog()).not.toBeNull();
      expect(gateDialog()?.textContent).toContain('Save changes first?');
      expect(actions.saveQuoteWithItems).not.toHaveBeenCalled();
      expect(actions.submitQuoteForApproval).not.toHaveBeenCalled();
      expect(actions.sendQuote).not.toHaveBeenCalled();
      expect(sendDialog()).toBeNull();
    });

    // Case 3: Preview total & saved total displayed before confirming (submit & send)
    it.each<DraftActionKind>(['submit', 'send'])('shows new and saved totals before confirming with no writes (%s)', async (action) => {
      await openForAction(action);
      await setQuantity(2);
      await settle();

      await triggerAction(action);

      expect(gateTotal()?.textContent).toBe('New total: $530.00');
      expect(gateSavedTotal()?.textContent).toBe('Saved total: $500.00');
      expect(actions.saveQuoteWithItems).not.toHaveBeenCalled();
      expect(actions.submitQuoteForApproval).not.toHaveBeenCalled();
      expect(actions.sendQuote).not.toHaveBeenCalled();
    });

    it('omits the saved total line when the preview total matches the saved total', async () => {
      actions.calculateQuoteDraftTax.mockResolvedValue(calculated({ total_amount: 50000 }));
      await openForAction('submit');
      await rename('Renamed');
      await settle();

      await triggerAction('submit');

      expect(gateTotal()?.textContent).toBe('New total: $500.00');
      expect(gateSavedTotal()).toBeNull();
    });

    // Case 4: Confirm call order (submit & send)
    it.each<DraftActionKind>(['submit', 'send'])('saves first and only then continues on confirm (%s)', async (action) => {
      const order: string[] = [];
      let resolveSave!: (value: unknown) => void;
      actions.saveQuoteWithItems.mockImplementation(
        () => new Promise((resolve) => {
          order.push('save:start');
          resolveSave = (value) => {
            order.push('save:done');
            resolve(value);
          };
        }),
      );
      actions.submitQuoteForApproval.mockImplementation(async () => {
        order.push('submit');
        return matchingSavedQuote({ status: 'pending_approval' });
      });

      await openForAction(action);
      await setQuantity(2);
      await settle();
      await triggerAction(action);

      expect(gateConfirm().textContent).toBe(action === 'submit' ? 'Save and submit' : 'Save and continue');

      const confirmPromise = act(async () => {
        fireEvent.click(gateConfirm());
      });
      await waitFor(() => expect(actions.saveQuoteWithItems).toHaveBeenCalledTimes(1));
      expect(actions.submitQuoteForApproval).not.toHaveBeenCalled();
      expect(sendDialog()).toBeNull();

      await act(async () => {
        resolveSave(matchingSavedQuote());
      });
      await confirmPromise;

      expect(gateDialog()).toBeNull();
      if (action === 'submit') {
        expect(order).toEqual(['save:start', 'save:done', 'submit']);
      } else {
        expect(order).toEqual(['save:start', 'save:done']);
        expect(sendDialog()).not.toBeNull();
      }
    });

    // Case 5: Go back (submit & send)
    it.each<DraftActionKind>(['submit', 'send'])('closes dialog without writing and preserves edits on Go back (%s)', async (action) => {
      await openForAction(action);
      await setQuantity(4);
      await settle();
      await triggerAction(action);

      await act(async () => {
        fireEvent.click(gateBack());
      });

      expect(gateDialog()).toBeNull();
      expect(actions.saveQuoteWithItems).not.toHaveBeenCalled();
      expect(actions.submitQuoteForApproval).not.toHaveBeenCalled();
      expect(actions.sendQuote).not.toHaveBeenCalled();
      expect(sendDialog()).toBeNull();
      expect(editor().items[0].quantity).toBe(4);
    });

    // Case 6: Failed save — returned error, thrown error, validation failure (submit & send)
    it.each<[DraftActionKind, 'returned' | 'thrown' | 'validation']>([
      ['submit', 'returned'],
      ['submit', 'thrown'],
      ['submit', 'validation'],
      ['send', 'returned'],
      ['send', 'thrown'],
      ['send', 'validation'],
    ])('closes dialog, skips follow-up, shows alert, and keeps edits on %s save failure (%s)', async (action, failureKind) => {
      await openForAction(action);
      if (failureKind === 'validation') {
        await rename('');
      } else {
        await setQuantity(3);
      }
      await settle();

      if (failureKind === 'returned') {
        actions.saveQuoteWithItems.mockResolvedValue({ actionError: 'Save rejected' });
      } else if (failureKind === 'thrown') {
        actions.saveQuoteWithItems.mockRejectedValue(new Error('Network down'));
      }

      await triggerAction(action);
      await act(async () => {
        fireEvent.click(gateConfirm());
      });

      expect(gateDialog()).toBeNull();
      expect(actions.submitQuoteForApproval).not.toHaveBeenCalled();
      expect(actions.sendQuote).not.toHaveBeenCalled();
      expect(sendDialog()).toBeNull();
      if (failureKind === 'validation') {
        expect(actions.saveQuoteWithItems).not.toHaveBeenCalled();
        expect(document.body.textContent).toContain('Title is required unless creating from template');
        expect((screen.getByLabelText('Title') as HTMLInputElement).value).toBe('');
      } else {
        expect(document.body.textContent).toContain(failureKind === 'returned' ? 'error' : 'Network down');
        expect(editor().items[0].quantity).toBe(3);
      }
    });

    // Case 7: Held save while preview is loading (submit & send)
    it.each<DraftActionKind>(['submit', 'send'])('holds confirm while preview is loading and enables once preview resolves (%s)', async (action) => {
      let resolvePreview!: (value: unknown) => void;
      actions.calculateQuoteDraftTax.mockImplementation(
        () => new Promise((resolve) => { resolvePreview = resolve; }),
      );
      await openForAction(action);
      await setQuantity(2);
      await triggerAction(action);

      expect(gateTotal()?.getAttribute('aria-busy')).toBe('true');
      expect(gateConfirm().disabled).toBe(true);
      await forceClick(gateConfirm());
      expect(actions.saveQuoteWithItems).not.toHaveBeenCalled();

      // Advance past debounce so the deferred tax promise is requested, then resolve it.
      await settle();
      expect(gateConfirm().disabled).toBe(true);
      await act(async () => {
        resolvePreview(calculated());
      });

      expect(gateTotal()?.getAttribute('aria-busy')).toBe('false');
      expect(gateTotal()?.textContent).toBe('New total: $530.00');
      expect(gateConfirm().disabled).toBe(false);
    });

    // Case 8: Stored total differs from shown preview (submit & send)
    it.each<DraftActionKind>(['submit', 'send'])('pauses at confirmTotal when stored total differs from preview (%s)', async (action) => {
      const differentSaved = matchingSavedQuote({ total_amount: 54500 });
      actions.saveQuoteWithItems.mockResolvedValue(differentSaved);
      actions.submitQuoteForApproval.mockResolvedValue({ ...differentSaved, status: 'pending_approval' });

      await openForAction(action);
      await setQuantity(2);
      await settle();
      await triggerAction(action);

      await act(async () => {
        fireEvent.click(gateConfirm());
      });

      expect(actions.saveQuoteWithItems).toHaveBeenCalledTimes(1);
      expect(actions.submitQuoteForApproval).not.toHaveBeenCalled();
      expect(sendDialog()).toBeNull();
      expect(gateDialog()).not.toBeNull();
      expect(gateTotal()?.textContent).toBe('Changes saved. The total is now $545.00.');
      expect(gateBack().textContent).toBe('Close');
      expect(gateConfirm().textContent).toBe(action === 'submit' ? 'Submit for approval' : 'Continue to send');
      expect(gateConfirm().disabled).toBe(false);

      await act(async () => {
        fireEvent.click(gateConfirm());
      });

      expect(gateDialog()).toBeNull();
      if (action === 'submit') {
        expect(actions.submitQuoteForApproval).toHaveBeenCalledWith('quote-1');
      } else {
        expect(sendDialog()).not.toBeNull();
      }
    });

    it.each<DraftActionKind>(['submit', 'send'])('leaves edits saved without continuing when Close is clicked on confirmTotal (%s)', async (action) => {
      actions.saveQuoteWithItems.mockResolvedValue(matchingSavedQuote({ total_amount: 54500 }));
      await openForAction(action);
      await setQuantity(2);
      await settle();
      await triggerAction(action);
      await act(async () => {
        fireEvent.click(gateConfirm());
      });
      expect(gateTotal()?.textContent).toBe('Changes saved. The total is now $545.00.');

      await act(async () => {
        fireEvent.click(gateBack());
      });

      expect(gateDialog()).toBeNull();
      expect(actions.submitQuoteForApproval).not.toHaveBeenCalled();
      expect(sendDialog()).toBeNull();
      expect((document.getElementById('quote-form-save') as HTMLButtonElement).disabled).toBe(true);
    });

    // Case 9: Preview calculation failed (submit & send)
    it.each<DraftActionKind>(['submit', 'send'])('allows save when preview fails and pauses at confirmTotal to show stored total (%s)', async (action) => {
      actions.calculateQuoteDraftTax.mockRejectedValue(new Error('boom'));
      const savedAfterFailure = matchingSavedQuote({ total_amount: 53000 });
      actions.saveQuoteWithItems.mockResolvedValue(savedAfterFailure);
      actions.submitQuoteForApproval.mockResolvedValue({ ...savedAfterFailure, status: 'pending_approval' });

      await openForAction(action);
      await setQuantity(2);
      await settle();
      await triggerAction(action);

      expect(gateDialog()?.textContent).toContain(
        'The new total could not be calculated. You will see it after saving, before anything is submitted or sent.',
      );
      expect(gateConfirm().disabled).toBe(false);

      await act(async () => {
        fireEvent.click(gateConfirm());
      });

      expect(actions.saveQuoteWithItems).toHaveBeenCalledTimes(1);
      expect(actions.submitQuoteForApproval).not.toHaveBeenCalled();
      expect(sendDialog()).toBeNull();
      expect(gateTotal()?.textContent).toBe('Changes saved. The total is now $530.00.');

      await act(async () => {
        fireEvent.click(gateConfirm());
      });

      expect(gateDialog()).toBeNull();
      if (action === 'submit') {
        expect(actions.submitQuoteForApproval).toHaveBeenCalledWith('quote-1');
      } else {
        expect(sendDialog()).not.toBeNull();
      }
    });

    // Case 10: Unreadable stored total
    it.each<DraftActionKind>(['submit', 'send'])('shows Hidden and continues directly when the stored total is unreadable (%s)', async (action) => {
      const { total_amount: _hidden, ...unreadable } = savedQuote();
      const { total_amount: _savedHidden, ...unreadableSaved } = matchingSavedQuote();
      actions.saveQuoteWithItems.mockResolvedValue(unreadableSaved);
      actions.submitQuoteForApproval.mockResolvedValue({ ...unreadableSaved, status: 'pending_approval' });

      await openForAction(action, unreadable);
      await edit((items) => items.map((item) => ({ ...item, price_hidden: true, unit_price: undefined })));
      await settle();
      await triggerAction(action);

      expect(gateTotal()?.textContent).toBe('New total: Hidden');
      expect(gateSavedTotal()).toBeNull();

      await act(async () => {
        fireEvent.click(gateConfirm());
      });

      expect(gateDialog()).toBeNull();
      expect(actions.saveQuoteWithItems).toHaveBeenCalledTimes(1);
      if (action === 'submit') {
        expect(actions.submitQuoteForApproval).toHaveBeenCalledWith('quote-1');
      } else {
        expect(sendDialog()).not.toBeNull();
      }
    });

    // Case 11: Save succeeds, submit fails
    it('shows error, stays a draft, and disables Save when save succeeds but submit fails', async () => {
      actions.saveQuoteWithItems.mockResolvedValue(matchingSavedQuote());
      actions.submitQuoteForApproval.mockResolvedValue({ actionError: 'Submit blocked' });

      await openForAction('submit');
      await setQuantity(2);
      await settle();
      await triggerAction('submit');
      await act(async () => {
        fireEvent.click(gateConfirm());
      });

      expect(gateDialog()).toBeNull();
      expect(actions.saveQuoteWithItems).toHaveBeenCalledTimes(1);
      expect(actions.submitQuoteForApproval).toHaveBeenCalledTimes(1);
      expect(document.body.textContent).toContain('error');
      // Quote remains a draft and Save is disabled because nothing remains unsaved.
      expect(document.getElementById('quote-form-submit-approval')).not.toBeNull();
      expect((document.getElementById('quote-form-save') as HTMLButtonElement).disabled).toBe(true);
    });

    // Case 12: All 5 draft buttons open the gate when dirty
    it.each<[DraftActionKind, string]>([
      ['submit', 'quote-form-submit-approval'],
      ['submit', 'quote-form-submit-approval-footer'],
      ['submit', 'quote-form-sidebar-submit-approval'],
      ['send', 'quote-form-send'],
      ['send', 'quote-form-send-footer'],
    ])('opens the gate from %s button #%s when draft has unsaved changes', async (action, buttonId) => {
      await openForAction(action);
      await setQuantity(2);
      await settle();

      await triggerAction(action, buttonId);

      expect(gateDialog()).not.toBeNull();
      expect(actions.saveQuoteWithItems).not.toHaveBeenCalled();
      expect(actions.submitQuoteForApproval).not.toHaveBeenCalled();
      expect(sendDialog()).toBeNull();
    });

    // Case 13: Busy state — dialog cannot be closed while saving/submitting; Submit/Send disabled during normal save
    it('blocks closing the gate while saving or submitting', async () => {
      let resolveSave!: (value: unknown) => void;
      let resolveSubmit!: (value: unknown) => void;
      actions.saveQuoteWithItems.mockImplementation(() => new Promise((resolve) => { resolveSave = resolve; }));
      actions.submitQuoteForApproval.mockImplementation(() => new Promise((resolve) => { resolveSubmit = resolve; }));

      await openForAction('submit');
      await setQuantity(2);
      await settle();
      await triggerAction('submit');

      const confirmPromise = act(async () => {
        fireEvent.click(gateConfirm());
      });
      await waitFor(() => expect(gateBack().disabled).toBe(true));
      expect(gateConfirm().disabled).toBe(true);
      expect(gateDialog()?.getAttribute('data-hide-close-button')).toBe('true');
      expect(gateDialog()?.querySelector('[data-dialog-close-button="true"]')).toBeNull();
      await act(async () => {
        dialogCloseHandlers.get('quote-form-unsaved-dialog')?.();
      });
      expect(gateDialog()).not.toBeNull();

      // Finish save -> now submitting; still busy and close-blocked.
      await act(async () => {
        resolveSave(matchingSavedQuote());
      });
      await waitFor(() => expect(actions.submitQuoteForApproval).toHaveBeenCalledTimes(1));
      expect(gateBack().disabled).toBe(true);
      expect(gateDialog()?.getAttribute('data-hide-close-button')).toBe('true');
      await act(async () => {
        dialogCloseHandlers.get('quote-form-unsaved-dialog')?.();
      });
      expect(gateDialog()).not.toBeNull();

      await act(async () => {
        resolveSubmit(matchingSavedQuote({ status: 'pending_approval' }));
      });
      await confirmPromise;
      expect(gateDialog()).toBeNull();
    });

    it.each<DraftActionKind>(['submit', 'send'])('disables all draft %s buttons during a normal save', async (action) => {
      let resolveSave!: (value: unknown) => void;
      actions.saveQuoteWithItems.mockImplementation(() => new Promise((resolve) => { resolveSave = resolve; }));

      await openForAction(action);
      await setQuantity(2);
      await settle();

      const savePromise = act(async () => {
        fireEvent.click(document.getElementById('quote-form-save') as HTMLButtonElement);
      });
      await waitFor(() => expect(actions.saveQuoteWithItems).toHaveBeenCalledTimes(1));

      if (action === 'submit') {
        expect((document.getElementById('quote-form-submit-approval') as HTMLButtonElement).disabled).toBe(true);
        expect((document.getElementById('quote-form-submit-approval-footer') as HTMLButtonElement).disabled).toBe(true);
        expect((document.getElementById('quote-form-sidebar-submit-approval') as HTMLButtonElement).disabled).toBe(true);
      } else {
        expect((document.getElementById('quote-form-send') as HTMLButtonElement).disabled).toBe(true);
        expect((document.getElementById('quote-form-send-footer') as HTMLButtonElement).disabled).toBe(true);
      }

      await act(async () => {
        resolveSave(matchingSavedQuote());
      });
      await savePromise;
    });

    // Case 14: Opened from an opportunity — onSaved is NOT called
    it.each<DraftActionKind>(['submit', 'send'])('does not call onSaved on the save-and-%s path when opened from an opportunity', async (action) => {
      const onSaved = vi.fn();
      actions.saveQuoteWithItems.mockResolvedValue(matchingSavedQuote());
      actions.submitQuoteForApproval.mockResolvedValue(matchingSavedQuote({ status: 'pending_approval' }));

      await openForAction(action, {}, { initialContext: { opportunityId: 'opp-1' }, onSaved });
      await setQuantity(2);
      await settle();
      await triggerAction(action);
      await act(async () => {
        fireEvent.click(gateConfirm());
      });

      expect(actions.saveQuoteWithItems).toHaveBeenCalledTimes(1);
      expect(onSaved).not.toHaveBeenCalled();
      if (action === 'submit') {
        expect(actions.submitQuoteForApproval).toHaveBeenCalledWith('quote-1');
      } else {
        expect(sendDialog()).not.toBeNull();
      }
    });

    // Case 15: Approved quote Send skips the gate
    it('opens the send dialog directly for an approved quote without the unsaved gate', async () => {
      await openForAction('send', { status: 'approved' });

      await act(async () => {
        fireEvent.click(document.getElementById('quote-form-send-approved') as HTMLButtonElement);
      });

      expect(gateDialog()).toBeNull();
      expect(sendDialog()).not.toBeNull();
      expect(actions.saveQuoteWithItems).not.toHaveBeenCalled();
    });
  });
});
