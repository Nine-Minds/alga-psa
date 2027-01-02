// @vitest-environment jsdom

import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import InvoicePreviewPanel from './InvoicePreviewPanel';
import { voidInvoice } from '../../../actions/voidInvoiceActions';

const getEnrichedInvoiceViewModelMock = vi.fn();
const getInvoicePurchaseOrderSummaryMock = vi.fn();
const getResolvedInvoiceTemplateIdMock = vi.fn();
const getInvoiceAnnotationsMock = vi.fn();
const getQuoteByConvertedInvoiceIdMock = vi.fn();
const templateRendererMock = vi.fn();
const paperInvoiceMock = vi.fn();
const draftInvoiceAdjustmentsCardMock = vi.fn();
const routerPushMock = vi.fn();

vi.mock('@alga-psa/ui/hooks/useFeatureFlag', () => ({
  useFeatureFlag: () => ({ enabled: true, loading: false, error: null }),
}));

vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  default: ({ options, value, onValueChange }: any) => (
    <select aria-label="Invoice layout" value={value} onChange={event => onValueChange(event.target.value)}>
      {options.map((option: any) => <option key={option.value} value={option.value}>{option.label}</option>)}
    </select>
  ),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({
    push: routerPushMock,
  }),
}));

vi.mock('../../../actions/voidInvoiceActions', () => ({ voidInvoice: vi.fn() }));
const getInvoicePaymentLinkActionMock = vi.fn();
vi.mock('../../../actions/invoicePaymentLinkActions', () => ({
  getInvoicePaymentLinkAction: (...args: unknown[]) => getInvoicePaymentLinkActionMock(...args),
}));
vi.mock('../../../actions/accountingSyncActions', () => ({
  queueInvoiceSync: vi.fn(), runAccountingSyncNow: vi.fn(),
  resolveAccountingDriftReExport: vi.fn(), resolveAccountingDriftAccept: vi.fn(),
}));
vi.mock('../../invoices/useInvoiceSyncStatuses', () => ({ useInvoiceSyncStatuses: () => ({ statuses: {}, hidden: true }) }));
vi.mock('../../invoices/InvoiceSyncBadge', () => ({ InvoiceSyncBadge: () => null, qboInvoiceDeepLink: vi.fn(), xeroInvoiceDeepLink: vi.fn() }));

vi.mock('@alga-psa/billing/actions/invoiceQueries', () => ({
  getEnrichedInvoiceViewModel: (...args: unknown[]) => getEnrichedInvoiceViewModelMock(...args),
  getInvoicePurchaseOrderSummary: (...args: unknown[]) => getInvoicePurchaseOrderSummaryMock(...args),
  getResolvedInvoiceTemplateId: (...args: unknown[]) => getResolvedInvoiceTemplateIdMock(...args),
}));

vi.mock('@alga-psa/billing/actions/invoiceTemplates', () => ({
  getInvoiceAnnotations: (...args: unknown[]) => getInvoiceAnnotationsMock(...args),
}));

vi.mock('@alga-psa/billing/actions/quoteActions', () => ({
  getQuoteByConvertedInvoiceId: (...args: unknown[]) => getQuoteByConvertedInvoiceIdMock(...args),
}));

vi.mock('./AlgaPayDelegationStatusBanner', () => ({ default: () => null }));
vi.mock('./AlgaPayInvoiceTimelinePanel', () => ({
  default: ({ onUpdated, refreshKey }: { onUpdated: () => void; refreshKey: number }) => (
    <button data-testid="payment-timeline-probe" data-refresh-key={refreshKey} onClick={onUpdated}>Refresh invoice</button>
  ),
}));

vi.mock('./InvoiceHistorySection', () => ({ default: () => null }));
vi.mock('../TemplateRenderer', () => ({
  TemplateRenderer: (props: any) => {
    templateRendererMock(props);
    return (
      <div data-automation-id="template-renderer-mock">
        {props?.invoiceData?.invoiceNumber ?? 'NO_INVOICE'}::{props?.template?.template_id ?? 'NO_TEMPLATE'}
      </div>
    );
  },
}));

vi.mock('../PaperInvoice', () => ({
  default: (props: { children: React.ReactNode; templateAst?: unknown }) => {
    paperInvoiceMock(props);
    return <div data-automation-id="paper-invoice-mock">{props.children}</div>;
  },
}));

vi.mock('./DraftInvoiceDetailsCard', () => ({
  default: (props: any) => (
    <div data-automation-id="draft-invoice-details-card-mock">
      <button
        onClick={() =>
          props.onSaved?.({
            invoiceId: props.invoice?.invoice_id ?? 'inv-1',
            invoiceNumber: 'INV-1001',
            invoiceDate: '2026-04-01',
            dueDate: '2026-04-16',
            paymentMethod: 'credit_card',
            billingProfileId: 'profile-2',
            billingProfileName: 'Branch Profile',
          })
        }
      >
        Save draft details
      </button>
    </div>
  ),
}));

vi.mock('./DraftInvoiceAdjustmentsCard', () => ({
  default: (props: any) => {
    draftInvoiceAdjustmentsCardMock(props);
    return (
      <div data-automation-id="draft-invoice-adjustments-card-mock" data-refresh-key={String(props.refreshKey ?? '')}>
        <button onClick={() => props.onUpdated?.()}>Save draft adjustment</button>
      </div>
    );
  },
}));

vi.mock('./PurchaseOrderSummaryBanner', () => ({
  PurchaseOrderSummaryBanner: () => <div data-automation-id="po-summary-banner-mock" />,
}));

vi.mock('../CreditExpirationInfo', () => ({
  default: () => <div data-automation-id="credit-expiration-mock" />,
}));

// CreditApplicationUI pulls in server actions (next-auth) that cannot load in
// this environment; the panel only mounts it inside the Apply Credit dialog.
vi.mock('../CreditApplicationUI', () => ({
  default: () => <div data-automation-id="credit-application-mock" />,
}));

vi.mock('../../invoices/InvoiceTaxSourceBadge', () => ({
  InvoiceTaxSourceBadge: ({ taxSource }: { taxSource: string }) => (
    <div data-automation-id="invoice-tax-source-badge-mock">{taxSource}</div>
  ),
}));

const defaultTemplates = [
  {
    template_id: 'tpl-first',
    name: 'First Template',
    isStandard: false,
    is_default: false,
  },
  {
    template_id: 'tpl-resolved',
    name: 'Resolved Template',
    isStandard: false,
    is_default: true,
  },
];

const defaultViewModel = {
  invoiceNumber: 'INV-1001',
  taxSource: 'internal',
  issueDate: '2026-04-01',
  dueDate: '2026-04-15',
  currencyCode: 'USD',
  poNumber: null,
  customer: { name: 'AI Med Consult', address: '123 Main St' },
  tenantClient: { name: 'Northwind MSP', address: '400 SW Main', logoUrl: null },
  items: [],
  subtotal: 1000,
  tax: 100,
  total: 1100,
};

describe('InvoicePreviewPanel', () => {
  beforeEach(() => {
    cleanup();
    routerPushMock.mockReset();
    getEnrichedInvoiceViewModelMock.mockReset();
    getInvoicePurchaseOrderSummaryMock.mockReset();
    getResolvedInvoiceTemplateIdMock.mockReset();
    getInvoiceAnnotationsMock.mockReset();
    getQuoteByConvertedInvoiceIdMock.mockReset();
    templateRendererMock.mockReset();
    paperInvoiceMock.mockReset();
    draftInvoiceAdjustmentsCardMock.mockReset();

    class ResizeObserverMock {
      observe() {}
      disconnect() {}
      unobserve() {}
    }

    vi.stubGlobal('ResizeObserver', ResizeObserverMock);

    getEnrichedInvoiceViewModelMock.mockResolvedValue(defaultViewModel);
    getInvoicePurchaseOrderSummaryMock.mockResolvedValue(null);
    getResolvedInvoiceTemplateIdMock.mockResolvedValue('tpl-resolved');
    getInvoiceAnnotationsMock.mockResolvedValue([]);
    getQuoteByConvertedInvoiceIdMock.mockResolvedValue(null);
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('uses the invoice-resolved template when no explicit template is selected', async () => {
    render(
      <InvoicePreviewPanel
        invoiceId="inv-1"
        templates={defaultTemplates as any}
        selectedTemplateId={null}
        onTemplateChange={vi.fn()}
        isFinalized={false}
      />
    );

    await waitFor(() => expect(getResolvedInvoiceTemplateIdMock).toHaveBeenCalledWith('inv-1'));
    expect(await screen.findByText('INV-1001::tpl-resolved')).toBeTruthy();
    expect(templateRendererMock.mock.calls.at(-1)?.[0]?.template?.template_id).toBe('tpl-resolved');
  });

  it('shows the invoice as the pages it prints as, keeping the paper shell for the fallback', async () => {
    // A layout with page breaks has to read as separate sheets here, not as one roll.
    render(
      <InvoicePreviewPanel
        invoiceId="inv-1"
        templates={defaultTemplates as any}
        selectedTemplateId={null}
        onTemplateChange={vi.fn()}
        isFinalized={false}
      />
    );

    await waitFor(() => expect(templateRendererMock).toHaveBeenCalled());
    const props = templateRendererMock.mock.calls.at(-1)?.[0];
    expect(props?.paginated).toBe(true);
    expect(typeof props?.fallbackWrapper).toBe('function');
  });

  it('keeps an explicit template selection over the resolved invoice template', async () => {
    render(
      <InvoicePreviewPanel
        invoiceId="inv-1"
        templates={defaultTemplates as any}
        selectedTemplateId="tpl-first"
        onTemplateChange={vi.fn()}
        isFinalized={false}
      />
    );

    expect(await screen.findByText('INV-1001::tpl-first')).toBeTruthy();
    expect(templateRendererMock.mock.calls.at(-1)?.[0]?.template?.template_id).toBe('tpl-first');
  });

  it('offers sign-in and explicit preview retry after an authentication failure', async () => {
    getEnrichedInvoiceViewModelMock.mockResolvedValueOnce({ success: false, code: 'UNAUTHENTICATED', params: {}, message: 'Authentication required', error: 'Authentication required' });
    render(<InvoicePreviewPanel invoiceId="inv-1" templates={defaultTemplates as any} selectedTemplateId={null} onTemplateChange={vi.fn()} isFinalized={false} />);

    expect(await screen.findByText(/Your session expired while loading this invoice/)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Sign in' }).getAttribute('target')).toBe('_blank');
    getEnrichedInvoiceViewModelMock.mockResolvedValue(defaultViewModel);
    fireEvent.click(screen.getByRole('button', { name: 'Retry loading' }));
    await waitFor(() => expect(templateRendererMock).toHaveBeenCalled());
    expect(getEnrichedInvoiceViewModelMock).toHaveBeenCalledTimes(2);
  });

  it('says the invoice was not found without a hard-coded English sentence', async () => {
    getEnrichedInvoiceViewModelMock.mockResolvedValue(null);
    render(<InvoicePreviewPanel invoiceId="inv-1" templates={defaultTemplates as any} selectedTemplateId={null} onTemplateChange={vi.fn()} isFinalized={false} />);

    expect(await screen.findByText(/Invoice not found\./)).toBeTruthy();
    expect(screen.queryByText(/Invoice data for ID/)).toBeNull();
  });

  it('refreshes the parent DraftsTab summary after an adjustment save', async () => {
    const onDraftInvoiceUpdated = vi.fn(async () => {});
    render(<InvoicePreviewPanel
      invoiceId="inv-1"
      templates={defaultTemplates as any}
      selectedTemplateId={null}
      onTemplateChange={vi.fn()}
      onDraftInvoiceUpdated={onDraftInvoiceUpdated}
      isFinalized={false}
      draftInvoiceSummary={{ invoice_id: 'inv-1', status: 'draft', draft_adjustment_revision: 7 } as any}
    />);
    fireEvent.click(await screen.findByRole('button', { name: 'Save draft adjustment' }));
    await waitFor(() => expect(onDraftInvoiceUpdated).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(getEnrichedInvoiceViewModelMock).toHaveBeenCalledTimes(2));
  });

  it('increments refreshKey passed to DraftInvoiceAdjustmentsCard when DraftInvoiceDetailsCard saves', async () => {
    const onDraftInvoiceUpdated = vi.fn(async () => {});
    render(<InvoicePreviewPanel
      invoiceId="inv-1"
      templates={defaultTemplates as any}
      selectedTemplateId={null}
      onTemplateChange={vi.fn()}
      onDraftInvoiceUpdated={onDraftInvoiceUpdated}
      isFinalized={false}
      draftInvoiceSummary={{ invoice_id: 'inv-1', status: 'draft', draft_adjustment_revision: 7 } as any}
    />);

    await waitFor(() => expect(draftInvoiceAdjustmentsCardMock).toHaveBeenCalled());
    const initialRefreshKey = draftInvoiceAdjustmentsCardMock.mock.calls.at(-1)?.[0]?.refreshKey;
    expect(initialRefreshKey).toBe(0);

    fireEvent.click(await screen.findByRole('button', { name: 'Save draft details' }));

    await waitFor(() => {
      const latestRefreshKey = draftInvoiceAdjustmentsCardMock.mock.calls.at(-1)?.[0]?.refreshKey;
      expect(latestRefreshKey).toBe(1);
    });
    expect(onDraftInvoiceUpdated).toHaveBeenCalledWith(expect.objectContaining({
      invoiceId: 'inv-1',
      billingProfileId: 'profile-2',
      dueDate: '2026-04-16',
    }));
  });

  it('recovers when the auxiliary source quote read returns an unauthenticated action result', async () => {
    getQuoteByConvertedInvoiceIdMock.mockResolvedValueOnce({ success: false, code: 'UNAUTHENTICATED', params: {}, message: 'Authentication required' });
    render(<InvoicePreviewPanel invoiceId="inv-1" templates={defaultTemplates as any} selectedTemplateId={null} onTemplateChange={vi.fn()} isFinalized={false} />);
    expect(await screen.findByText(/Your session expired while loading this invoice/)).toBeTruthy();
    getQuoteByConvertedInvoiceIdMock.mockResolvedValue(null);
    fireEvent.click(screen.getByRole('button', { name: 'Retry loading' }));
    await waitFor(() => expect(getQuoteByConvertedInvoiceIdMock).toHaveBeenCalledTimes(2));
    expect(await screen.findByText('INV-1001::tpl-resolved')).toBeTruthy();
    expect(screen.queryByText(/Your session expired while loading this invoice/)).toBeNull();
  });

  it('ignores late Void eligibility from a previous invoice revalidation', async () => {
    const eligibleDraft = { ...defaultViewModel, invoiceNumber: 'INV-OLD', canVoidExportedDraft: true };
    const revalidation = Promise.withResolvers<typeof eligibleDraft>();
    getEnrichedInvoiceViewModelMock
      .mockResolvedValueOnce({ ...eligibleDraft, canVoidExportedDraft: false })
      .mockReturnValueOnce(revalidation.promise);
    const props = { templates: defaultTemplates as any, selectedTemplateId: null, onTemplateChange: vi.fn(), isFinalized: false };
    const view = render(<InvoicePreviewPanel {...props} invoiceId="inv-old" />);
    await screen.findByText('INV-OLD::tpl-resolved');
    view.rerender(<InvoicePreviewPanel {...props} invoiceId="inv-old" invoiceDataRefreshVersion={1} />);
    expect(getEnrichedInvoiceViewModelMock).toHaveBeenNthCalledWith(2, 'inv-old');

    view.rerender(<InvoicePreviewPanel {...props} invoiceId="inv-new" invoiceDataRefreshVersion={1} />);
    await screen.findByText('INV-1001::tpl-resolved');
    await act(async () => revalidation.resolve(eligibleDraft));
    expect(screen.getByText('INV-1001::tpl-resolved')).toBeTruthy();
    expect(screen.queryByText('INV-OLD::tpl-resolved')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Void invoice' })).toBeNull();
  });

  it('ignores a late source quote authentication failure after invoice reselection', async () => {
    let rejectPrevious!: (error: unknown) => void;
    getQuoteByConvertedInvoiceIdMock.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectPrevious = reject; }));
    const props = { templates: defaultTemplates as any, selectedTemplateId: null, onTemplateChange: vi.fn(), isFinalized: false };
    const view = render(<InvoicePreviewPanel {...props} invoiceId="inv-old" />);
    await waitFor(() => expect(getQuoteByConvertedInvoiceIdMock).toHaveBeenCalledTimes(1));
    view.rerender(<InvoicePreviewPanel {...props} invoiceId="inv-new" />);
    await waitFor(() => expect(getQuoteByConvertedInvoiceIdMock).toHaveBeenCalledTimes(2));
    rejectPrevious({ success: false, code: 'UNAUTHENTICATED', params: {}, message: 'Authentication required' });
    await waitFor(() => expect(screen.getByText('INV-1001::tpl-resolved')).toBeTruthy());
    expect(screen.queryByText(/session expired while loading this invoice/i)).toBeNull();
  });

  describe('Draft void recovery', () => {
    const renderDraft = (onInvoiceVoided = vi.fn()) => render(
      <InvoicePreviewPanel
        invoiceId="inv-1"
        templates={defaultTemplates as any}
        selectedTemplateId={null}
        onTemplateChange={vi.fn()}
        isFinalized={false}
        onInvoiceVoided={onInvoiceVoided}
      />
    );

    it('keeps Void hidden when the preview says the draft is ineligible', async () => {
      getEnrichedInvoiceViewModelMock.mockResolvedValue({ ...defaultViewModel, canVoidExportedDraft: false });
      renderDraft();
      await screen.findByText('INV-1001::tpl-resolved');
      expect(screen.queryByRole('button', { name: 'Void invoice' })).toBeNull();
    });

    it('uses the existing void dialog and action for an eligible draft', async () => {
      getEnrichedInvoiceViewModelMock.mockResolvedValue({ ...defaultViewModel, canVoidExportedDraft: true });
      vi.mocked(voidInvoice).mockResolvedValueOnce({ success: true });
      const onInvoiceVoided = vi.fn();
      renderDraft(onInvoiceVoided);

      fireEvent.click(await screen.findByRole('button', { name: 'Void invoice' }));
      fireEvent.change(screen.getByPlaceholderText('Reason for voiding...'), { target: { value: 'Duplicate invoice' } });
      fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Void invoice' }));
      await waitFor(() => expect(onInvoiceVoided).toHaveBeenCalledOnce());
      expect(voidInvoice).toHaveBeenCalledWith('inv-1', 'Duplicate invoice');
      expect(screen.queryByRole('button', { name: 'Void invoice' })).toBeNull();
    });
  });

  it('keeps the payment timeline mounted while the invoice preview refreshes', async () => {
    let finish!: (value: typeof defaultViewModel) => void;
    const pending = new Promise<typeof defaultViewModel>(resolve => { finish = resolve; });
    getEnrichedInvoiceViewModelMock.mockResolvedValueOnce(defaultViewModel).mockReturnValueOnce(pending);
    render(<InvoicePreviewPanel invoiceId="inv-1" templates={defaultTemplates as any}
      selectedTemplateId={null} onTemplateChange={vi.fn()} isFinalized />);
    const timeline = await screen.findByTestId('payment-timeline-probe');
    fireEvent.click(timeline);
    await waitFor(() => expect(getEnrichedInvoiceViewModelMock).toHaveBeenCalledTimes(2));
    expect(screen.queryByTestId('payment-timeline-probe')).toBe(timeline);
    expect(timeline.getAttribute('data-refresh-key')).toBe('1');
    finish(defaultViewModel);
    await screen.findByText('INV-1001::tpl-resolved');
    expect(screen.getByTestId('payment-timeline-probe')).toBe(timeline);
  });

  describe('Copy payment link', () => {
    const PAY_URL = 'https://portal.example.test/pay/token-abc';
    const renderFinalized = () => render(
      <InvoicePreviewPanel invoiceId="inv-1" templates={defaultTemplates as any} selectedTemplateId={null} onTemplateChange={vi.fn()} isFinalized />
    );

    beforeEach(() => {
      getInvoicePaymentLinkActionMock.mockReset();
      getInvoicePaymentLinkActionMock.mockResolvedValue({ url: PAY_URL });
    });

    it('writes the payment link to the clipboard', async () => {
      const writeText = vi.fn().mockResolvedValue(undefined);
      vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
      renderFinalized();
      fireEvent.click(await screen.findByRole('button', { name: 'Copy payment link' }));
      await waitFor(() => expect(writeText).toHaveBeenCalledWith(PAY_URL));
      expect(getInvoicePaymentLinkActionMock).toHaveBeenCalledWith('inv-1');
      expect(document.querySelector('#invoice-payment-link-url')).toBeNull();
    });

    it('shows the link for manual copying when the browser blocks the clipboard', async () => {
      const writeText = vi.fn().mockRejectedValue(new DOMException('Write permission denied.', 'NotAllowedError'));
      vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
      renderFinalized();
      fireEvent.click(await screen.findByRole('button', { name: 'Copy payment link' }));
      await waitFor(() => expect((document.querySelector('#invoice-payment-link-url') as HTMLInputElement | null)?.value).toBe(PAY_URL));
      expect(screen.queryByText(/Write permission denied/)).toBeNull();
    });

    it('shows the link when the Clipboard API is missing (non-secure context)', async () => {
      vi.stubGlobal('navigator', { ...navigator, clipboard: undefined });
      renderFinalized();
      fireEvent.click(await screen.findByRole('button', { name: 'Copy payment link' }));
      await waitFor(() => expect((document.querySelector('#invoice-payment-link-url') as HTMLInputElement | null)?.value).toBe(PAY_URL));
    });

    it('shows the refusal reason, never a link, for an ineligible invoice', async () => {
      getInvoicePaymentLinkActionMock.mockResolvedValue({ reason: 'invoice-voided', message: 'This invoice has been voided, so it has no payment link.' });
      renderFinalized();
      fireEvent.click(await screen.findByRole('button', { name: 'Copy payment link' }));
      expect(await screen.findByText('This invoice has been voided, so it has no payment link.')).toBeTruthy();
      expect(document.querySelector('#invoice-payment-link-url')).toBeNull();
    });
  });
});
