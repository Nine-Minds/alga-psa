// @vitest-environment jsdom

import React, { useEffect } from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PartialBlock } from '@blocknote/core';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), back: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock('@alga-psa/email/senderActions', () => ({
  listSelectableSenders: vi.fn(async () => ({ senders: [], effectiveSenderId: null, effectiveSenderAddress: 'provider@example.test', effectiveSenderDisplayName: 'Provider', allowOverride: false })),
}));

const editorMounts: Array<{ initialContent: unknown; mountedAt: number }> = [];
let editorMountSeq = 0;
let latestOnChange: ((blocks: PartialBlock[]) => void) | null = null;

const actionMocks = vi.hoisted(() => ({
  createQuote: vi.fn(),
  createQuoteFromTemplate: vi.fn(),
  updateQuote: vi.fn(),
  getQuote: vi.fn(),
  getQuoteDocumentTemplates: vi.fn(),
  getQuoteApprovalSettings: vi.fn(),
  getQuoteConversionPreview: vi.fn(),
  listQuotes: vi.fn(),
  getClientByIdForBilling: vi.fn(),
  getActiveClientLocationsForBilling: vi.fn(),
  getContactsForPicker: vi.fn(),
  getDefaultBillingSettings: vi.fn(),
}));

vi.mock('@alga-psa/ui/editor', () => ({
  TextEditor: ({ initialContent, onContentChange }: { initialContent?: PartialBlock[]; onContentChange?: (blocks: PartialBlock[]) => void }) => {
    useEffect(() => {
      editorMountSeq += 1;
      editorMounts.push({ initialContent, mountedAt: editorMountSeq });
    }, []); // eslint-disable-line react-hooks/exhaustive-deps
    latestOnChange = onContentChange ?? null;
    return (
      <div>
        <pre data-testid="quote-terms-editor-content">{JSON.stringify(initialContent)}</pre>
        <button type="button" data-testid="quote-terms-editor-edit" onClick={() => onContentChange?.([{ type: 'paragraph', content: [{ type: 'text', text: 'Edited visible terms' }] }] as PartialBlock[])}>
          edit
        </button>
      </div>
    );
  },
  QuoteTermsContent: ({ block, text }: { block?: unknown; text?: string | null }) => (
    <div data-testid="quote-terms-readonly-content">{JSON.stringify(block ?? text)}</div>
  ),
}));

vi.mock('../../../actions/quoteActions', () => ({
  createQuote: (...args: unknown[]) => actionMocks.createQuote(...args),
  createQuoteFromTemplate: (...args: unknown[]) => actionMocks.createQuoteFromTemplate(...args),
  updateQuote: (...args: unknown[]) => actionMocks.updateQuote(...args),
  getQuote: (...args: unknown[]) => actionMocks.getQuote(...args),
  getQuoteApprovalSettings: (...args: unknown[]) => actionMocks.getQuoteApprovalSettings(...args),
  getQuoteConversionPreview: (...args: unknown[]) => actionMocks.getQuoteConversionPreview(...args),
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
  saveQuoteWithItems: vi.fn(),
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
  useFormatters: () => ({
    formatCurrency: (v: number) => `$${v}`,
    // With options, format as a German user would see it, whatever the test machine's own language.
    formatDate: (v: Date | string, options?: Intl.DateTimeFormatOptions) =>
      options ? new Intl.DateTimeFormat('de-DE', { ...options, timeZone: 'UTC' }).format(new Date(v)) : v,
  }),
  useTranslation: () => ({
    t: (key: string, options?: { defaultValue?: string }) =>
      (options?.defaultValue ?? key).replace(/\{\{(\w+)\}\}/g, (_m: string, name: string) => String((options as any)?.[name] ?? '')),
  }),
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

import { usePageCrumb } from '@alga-psa/ui/components/RecordCrumb';
import QuoteForm from './QuoteForm';

const TopBar = () => <output id="top-bar">{JSON.stringify(usePageCrumb())}</output>;
const topBar = () => JSON.parse(document.getElementById('top-bar')!.textContent!);

const RICH_TEMPLATE_BLOCK: PartialBlock[] = [
  { type: 'paragraph', content: [{ type: 'text', text: 'Template rich terms', styles: {} }] },
];

const RICH_TEMPLATE = {
  quote_id: 'template-1',
  title: 'Rich Terms Template',
  terms_and_conditions: 'Template rich terms',
  terms_and_conditions_block: RICH_TEMPLATE_BLOCK,
  quote_items: [],
  currency_code: 'USD',
};

describe('QuoteForm terms authoring', () => {
  beforeEach(() => {
    editorMounts.length = 0;
    editorMountSeq = 0;
    latestOnChange = null;
    vi.clearAllMocks();

    actionMocks.getDefaultBillingSettings.mockResolvedValue({ default_currency_code: 'USD' });
    actionMocks.getClientByIdForBilling.mockResolvedValue(null);
    actionMocks.getContactsForPicker.mockResolvedValue([]);
    actionMocks.getActiveClientLocationsForBilling.mockResolvedValue([]);
    actionMocks.getQuoteDocumentTemplates.mockResolvedValue([]);
    actionMocks.getQuoteApprovalSettings.mockResolvedValue({ approvalRequired: false });
    actionMocks.listQuotes.mockResolvedValue({ data: [RICH_TEMPLATE], total: 1, page: 1, pageSize: 200, totalPages: 1 });
    actionMocks.getQuote.mockResolvedValue(RICH_TEMPLATE);
    actionMocks.createQuoteFromTemplate.mockResolvedValue({ quote_id: 'quote-new', quote_number: 'Q-100', quote_items: [] });
    actionMocks.createQuote.mockResolvedValue({ quote_id: 'quote-new', quote_number: 'Q-100', quote_items: [] });
    actionMocks.updateQuote.mockResolvedValue({ quote_id: 'quote-1', quote_number: 'Q-001', quote_items: [] });
  });

  afterEach(() => {
    cleanup();
  });

  it('seeds new quote validity from settings and falls back to 30 days for invalid settings', async () => {
    const expectedDate = (days: number) => {
      const date = new Date();
      date.setDate(date.getDate() + days);
      return date.toISOString().slice(0, 10);
    };

    actionMocks.getDefaultBillingSettings.mockResolvedValueOnce({ defaultQuoteValidityDays: 15, defaultCurrencyCode: 'USD' });
    const configured = render(<QuoteForm quoteId={null} onCancel={vi.fn()} onSaved={vi.fn()} />);
    await waitFor(() => expect((document.getElementById('quote-valid-until') as HTMLInputElement).value).toBe(expectedDate(15)));
    configured.unmount();

    actionMocks.getDefaultBillingSettings.mockResolvedValueOnce({ defaultQuoteValidityDays: 366, defaultCurrencyCode: 'USD' });
    render(<QuoteForm quoteId={null} onCancel={vi.fn()} onSaved={vi.fn()} />);
    await waitFor(() => expect((document.getElementById('quote-valid-until') as HTMLInputElement).value).toBe(expectedDate(30)));
  });

  it.each([
    ['a new quote', { quoteId: 'new' }, null, { record: 'New quote', under: null }],
    ['a new template', { quoteId: 'new', initialIsTemplate: true }, null, { record: 'New quote template', under: '/msp/billing?tab=quote-business-templates' }],
    ['a saved quote', { quoteId: 'quote-1' }, { quote_number: 'Q-0012' }, { record: 'Rich Terms Template', number: 'Q-0012', under: null }],
    ['a saved template', { quoteId: 'template-1' }, { is_template: true }, { record: 'Rich Terms Template', under: '/msp/billing?tab=quote-business-templates' }],
  ])('names %s and its list in the top bar', async (_case, props, saved, crumb) => {
    if (saved) actionMocks.getQuote.mockResolvedValueOnce({ ...RICH_TEMPLATE, ...saved });
    render(<><TopBar /><QuoteForm {...props} onCancel={vi.fn()} onSaved={vi.fn()} /></>);
    await waitFor(() => expect(topBar()).toMatchObject(crumb));
    // The trail is the top bar's alone; the form draws none of its own.
    await waitFor(() => expect(document.getElementById('quote-form-back-to-list')).toBeTruthy());
    expect(screen.queryByRole('navigation')).toBeNull();
    // The heading is the record's name, as in the trail; no list name or "Edit …" stands in its place.
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe(crumb.record);
  });

  it('keeps the stored validity date when editing a quote', async () => {
    actionMocks.getQuote.mockResolvedValueOnce({ ...RICH_TEMPLATE, quote_date: '2026-09-01', valid_until: '2026-10-17' });
    render(<QuoteForm quoteId="quote-1" onCancel={vi.fn()} onSaved={vi.fn()} />);
    await waitFor(() => expect((document.getElementById('quote-valid-until') as HTMLInputElement).value).toBe('2026-10-17'));
  });

  it('shows a last save older than 24 hours in the app date format, not the browser one', async () => {
    actionMocks.getQuote.mockResolvedValueOnce({ ...RICH_TEMPLATE, updated_at: '2026-01-21T15:05:00Z' });
    render(<QuoteForm quoteId="quote-1" onCancel={vi.fn()} onSaved={vi.fn()} />);
    await waitFor(() => expect(document.getElementById('quote-form-autosave-indicator')?.textContent)
      .toBe('Changes saved · 21.01.2026, 15:05'));
  });

  it('labels stored billing methods in the conversion dialog', async () => {
    const line = (billing_method: string | null, extra = {}) => ({
      quote_item_id: `item-${billing_method}`, description: 'Line', quantity: 2, total_price: 100, billing_method, ...extra,
    });
    actionMocks.getQuote.mockResolvedValueOnce({
      ...RICH_TEMPLATE,
      quote_number: 'Q-0012',
      status: 'accepted',
      quote_items: [{ ...line('hourly'), unit_price: 50, is_recurring: true, is_optional: false }],
    });
    actionMocks.getQuoteConversionPreview.mockResolvedValueOnce({
      quote_id: 'quote-1',
      available_actions: ['both'],
      sales_order_items: [line('per_unit')],
      contract_items: [line('hourly')],
      invoice_items: [line('usage'), line(null), line('fixed', { is_discount: true })],
      excluded_items: [],
      contract_discounts: [],
      contract_monthly_total: 100,
      existing_sales_order: null,
    });
    render(<QuoteForm quoteId="quote-1" onCancel={vi.fn()} onSaved={vi.fn()} />);
    await waitFor(() => expect(document.getElementById('quote-form-convert')).toBeTruthy());
    fireEvent.click(document.getElementById('quote-form-convert')!);

    const summaries = await screen.findAllByText(/· Qty 2 ·/);
    expect(summaries.map((summary) => summary.textContent!.split(' · ')[0]))
      .toEqual(['Per unit', 'Hourly', 'Usage based', 'fixed', 'Discount']);
  });

  it('keeps quote creation available when billing settings rejects', async () => {
    actionMocks.getDefaultBillingSettings.mockRejectedValueOnce(new Error('Billing settings unavailable'));
    render(<QuoteForm quoteId={null} onCancel={vi.fn()} onSaved={vi.fn()} />);
    const expectedDate = new Date();
    expectedDate.setDate(expectedDate.getDate() + 30);
    await waitFor(() => {
      expect(document.getElementById('quote-valid-until')).toBeTruthy();
      expect((document.getElementById('quote-valid-until') as HTMLInputElement).value)
        .toBe(expectedDate.toISOString().slice(0, 10));
    });
  });

  it('falls back to 30 days when billing settings returns a permission error', async () => {
    actionMocks.getDefaultBillingSettings.mockResolvedValueOnce({
      permissionError: 'Permission denied',
      messageKey: 'msp/billing-settings:errors.permissions.readSettings',
    });
    render(<QuoteForm quoteId={null} onCancel={vi.fn()} onSaved={vi.fn()} />);
    const expectedDate = new Date();
    expectedDate.setDate(expectedDate.getDate() + 30);
    await waitFor(() => expect((document.getElementById('quote-valid-until') as HTMLInputElement).value)
      .toBe(expectedDate.toISOString().slice(0, 10)));
  });

  it('T019/T020: selecting a rich template after mount shows its terms, and edits save instead of being clobbered', async () => {
    render(
      <QuoteForm
        quoteId={null}
        initialIsTemplate={false}
        initialContext={{ clientId: 'client-1' }}
        onCancel={vi.fn()}
        onSaved={vi.fn()}
      />,
    );

    await waitFor(() => expect(document.getElementById('quote-form-template-picker')).toBeTruthy());
    // The editor mounts once with the empty default before a template is
    // chosen, but it mounts after the picker appears, so wait for it.
    await waitFor(() => expect(editorMounts.length).toBe(1));

    fireEvent.change(document.getElementById('quote-form-template-picker') as HTMLSelectElement, {
      target: { value: 'template-1' },
    });

    // Choosing the template replaces the editor document (remount) with the
    // template's rich terms rather than leaving the stale empty document.
    await waitFor(() => expect(editorMounts.length).toBe(2));
    expect(editorMounts[1].initialContent).toEqual(RICH_TEMPLATE_BLOCK);
    expect(screen.getByTestId('quote-terms-editor-content').textContent).toContain('Template rich terms');

    // Editing the visible terms must not remount the editor.
    fireEvent.click(screen.getByTestId('quote-terms-editor-edit'));
    expect(editorMounts.length).toBe(2);

    fireEvent.click(document.getElementById('quote-form-save') as HTMLButtonElement);

    await waitFor(() => expect(actionMocks.createQuoteFromTemplate).toHaveBeenCalled());
    const [, payload] = actionMocks.createQuoteFromTemplate.mock.calls[0];
    expect(payload.terms_and_conditions_block).toEqual([
      { type: 'paragraph', content: [{ type: 'text', text: 'Edited visible terms' }] },
    ]);
  });

  it('T019: reopening a saved rich quote seeds the editor from the stored block', async () => {
    render(
      <QuoteForm
        quoteId="quote-1"
        initialIsTemplate={false}
        onCancel={vi.fn()}
        onSaved={vi.fn()}
      />,
    );

    await waitFor(() => expect(editorMounts.length).toBeGreaterThan(0));
    expect(editorMounts[editorMounts.length - 1].initialContent).toEqual(RICH_TEMPLATE_BLOCK);
  });

  it('seeds new quote validity from tenant setting and falls back to 30 days', async () => {
    actionMocks.getDefaultBillingSettings.mockResolvedValue({ defaultCurrencyCode: 'USD', defaultQuoteValidityDays: 15 });
    const { unmount } = render(<QuoteForm quoteId={null} onCancel={vi.fn()} onSaved={vi.fn()} />);
    await waitFor(() => expect(document.querySelectorAll('input[type="date"]')[1]?.getAttribute('value')).toBeTruthy());
    const expected = (days: number) => {
      const date = new Date(`${(document.querySelectorAll('input[type="date"]')[0] as HTMLInputElement).value}T00:00:00`);
      date.setDate(date.getDate() + days);
      return date.toISOString().slice(0, 10);
    };
    await waitFor(() => expect((document.querySelectorAll('input[type="date"]')[1] as HTMLInputElement).value).toBe(expected(15)));
    unmount();

    actionMocks.getDefaultBillingSettings.mockResolvedValue({ defaultCurrencyCode: 'USD' });
    render(<QuoteForm quoteId={null} onCancel={vi.fn()} onSaved={vi.fn()} />);
    await waitFor(() => expect((document.querySelectorAll('input[type="date"]')[1] as HTMLInputElement).value).toBe(expected(30)));
  });
});
