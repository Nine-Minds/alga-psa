// @vitest-environment jsdom

import React, { useState } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import DraftsTab from '@alga-psa/billing/components/billing-dashboard/invoicing/DraftsTab';
import { deleteDraftInvoice } from '@alga-psa/billing/actions/invoiceModification';
import { fetchInvoicesPaginated, getEnrichedInvoiceViewModel, type EnrichedInvoiceViewModel } from '@alga-psa/billing/actions/invoiceQueries';
import { actionError } from '@alga-psa/ui/lib/errorHandling';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(window.location.search),
}));

vi.mock('@alga-psa/billing/actions/invoiceModification', () => ({
  deleteDraftInvoice: vi.fn(),
  finalizeInvoice: vi.fn(),
}));
vi.mock('@alga-psa/billing/actions/invoiceQueries', () => ({
  fetchInvoicesPaginated: vi.fn(),
  getEnrichedInvoiceViewModel: vi.fn(),
  getInvoicePurchaseOrderSummary: async () => null,
  getResolvedInvoiceTemplateId: async () => 'default-template',
}));
vi.mock('@alga-psa/billing/actions/invoiceTemplates', () => ({
  getInvoiceTemplates: async () => [
    { template_id: 'default-template', name: 'Default template' },
    { template_id: 'template', name: 'Selected template' },
  ],
}));
vi.mock('@alga-psa/billing/actions/invoiceGeneration', () => ({ downloadInvoicePDF: vi.fn() }));
vi.mock('@alga-psa/billing/actions/taxSourceActions', () => ({
  updateInvoiceTaxSource: vi.fn(),
  validateInvoiceFinalization: vi.fn(),
}));
vi.mock('@alga-psa/core', () => ({
  formatCurrencyFromMinorUnits: (value: number) => String(value),
  toPlainDate: (value: string) => value,
}));
vi.mock('@alga-psa/ui/hooks', async () => await import('@alga-psa/ui/hooks/useRangeSelection'));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { defaultValue?: string } & Record<string, unknown>) =>
      (options?.defaultValue ?? key).replace(/{{(\w+)}}/g, (_, name) => String(options?.[name])),
  }),
  useFormatters: () => ({ locale: 'en-US', formatDate: (value: string) => value }),
  useOptionalI18n: () => null,
}));
vi.mock('react-resizable-panels', () => ({
  PanelGroup: ({ children }: React.PropsWithChildren) => <div>{children}</div>,
  Panel: ({ children }: React.PropsWithChildren) => <div>{children}</div>,
  PanelResizeHandle: ({ children }: React.PropsWithChildren) => <div>{children}</div>,
}));
vi.mock('@alga-psa/billing/components/invoices/useInvoiceSyncStatuses', () => ({
  useInvoiceSyncStatuses: () => ({ statuses: {}, hidden: true }),
}));
vi.mock('@alga-psa/billing/components/invoices/InvoiceSyncBadge', () => ({ InvoiceSyncBadge: () => null }));
vi.mock('@alga-psa/billing/components/invoices/InvoiceSyncColumnHeader', () => ({ InvoiceSyncColumnHeader: () => null }));
vi.mock('@alga-psa/ui/hooks/useFeatureFlag', () => ({ useFeatureFlag: () => ({ enabled: false }) }));
vi.mock('@alga-psa/auth/hooks/useAccountingCapabilities', () => ({
  useAccountingCapabilities: () => ({ remoteMutate: false }),
}));
vi.mock('@alga-psa/billing/actions/quoteActions', () => ({ getQuoteByConvertedInvoiceId: async () => null }));
vi.mock('@alga-psa/billing/actions/accountingSyncActions', () => ({}));
vi.mock('@alga-psa/billing/actions/invoicePaymentLinkActions', () => ({}));
vi.mock('@alga-psa/billing/actions/voidInvoiceActions', () => ({}));
vi.mock('@alga-psa/billing/components/billing-dashboard/invoicing/DraftInvoiceDetailsCard', () => ({ default: () => null }));
vi.mock('@alga-psa/billing/components/billing-dashboard/invoicing/DraftInvoiceAdjustmentsCard', () => ({ default: () => null }));
vi.mock('@alga-psa/billing/components/billing-dashboard/invoicing/DraftInvoicePaymentsNotice', () => ({ default: () => null }));
vi.mock('@alga-psa/billing/components/billing-dashboard/invoicing/InvoiceHistorySection', () => ({ default: () => null }));
vi.mock('@alga-psa/billing/components/billing-dashboard/invoicing/AlgaPayDelegationStatusBanner', () => ({ default: () => null }));
vi.mock('@alga-psa/billing/components/billing-dashboard/invoicing/AlgaPayInvoiceTimelinePanel', () => ({ default: () => null }));
vi.mock('@alga-psa/billing/components/billing-dashboard/CreditApplicationUI', () => ({ default: () => null }));
vi.mock('@alga-psa/billing/components/billing-dashboard/TemplateRenderer', () => ({ TemplateRenderer: () => null }));

const completed = 'This invoice is synced to an accounting system — void it instead of deleting.';
const validating = 'An accounting export is being prepared for this invoice. Wait for it to finish before changing the invoice.';
const ordinary = { invoice_id: 'ordinary', invoice_number: 'INV-101' };
const protectedDraft = { invoice_id: 'protected', invoice_number: 'INV-102' };
const unattempted = { invoice_id: 'unattempted', invoice_number: 'INV-103' };
const fixtures = [ordinary, protectedDraft, unattempted].map(invoice => ({
  ...invoice,
  invoice_date: '2026-12-10',
  status: 'draft',
  total_amount: 1000,
}));
type DraftPage = Awaited<ReturnType<typeof fetchInvoicesPaginated>>;
const deleteDraft = vi.mocked(deleteDraftInvoice);
const fetchDrafts = vi.mocked(fetchInvoicesPaginated);
const fetchPreview = vi.mocked(getEnrichedInvoiceViewModel);
const refreshRequested = vi.fn();
let rows: typeof fixtures;

function draftPage() {
  return { invoices: rows, total: rows.length } as DraftPage;
}

function preview(invoiceNumber: string, canVoidExportedDraft = false): EnrichedInvoiceViewModel {
  return {
    invoiceNumber,
    canVoidExportedDraft,
    currencyCode: 'USD',
    issueDate: '2026-12-10',
    dueDate: '2026-12-31',
    items: [],
    subtotal: 1000,
    tax: 0,
    total: 1000,
    customer: { name: 'Example Client', address: '123 Main St' },
    tenantClient: { name: 'Example MSP', address: '456 Main St', logoUrl: null },
  };
}

async function renderDrafts(previewId?: string) {
  if (previewId) {
    window.history.replaceState(null, '', `/msp/billing?tab=invoicing&subtab=drafts&invoiceId=${previewId}&templateId=template`);
  }
  function InvoicingHarness() {
    const [refreshTrigger, setRefreshTrigger] = useState(0);
    return <DraftsTab refreshTrigger={refreshTrigger} onRefreshNeeded={() => {
      refreshRequested();
      setRefreshTrigger(trigger => trigger + 1);
    }} />;
  }
  // Let the initial search debounce settle before selecting rows.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await act(async () => { render(<InvoicingHarness />); });
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
  } finally {
    vi.useRealTimers();
  }
}

async function selectInvoice(invoiceNumber: string) {
  const row = (await screen.findByText(invoiceNumber)).closest('tr')!;
  fireEvent.click(within(row).getByRole('checkbox'));
}

async function reverseRow(invoiceNumber: string) {
  const row = (await screen.findByText(invoiceNumber)).closest('tr')!;
  fireEvent.keyDown(within(row).getByRole('button', { name: 'Open menu' }), { key: 'Enter' });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Reverse draft' }));
}

async function confirmReverse() {
  const dialog = await screen.findByRole('dialog');
  const confirm = within(dialog).getByRole('button', { name: 'Reverse draft' });
  expect(confirm).toHaveProperty('disabled', false);
  fireEvent.click(confirm);
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
}

function expectRefusal(reason: string) {
  expect(screen.getByRole('alert').textContent)
    .toContain(`Could not reverse ${protectedDraft.invoice_number}. ${reason}`);
}

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    disconnect() {}
  });
  window.history.replaceState(null, '', '/msp/billing?tab=invoicing&subtab=drafts');
  rows = [...fixtures];
  fetchDrafts.mockImplementation(async () => draftPage());
  fetchPreview.mockImplementation(async id => {
    const draft = fixtures.find(invoice => invoice.invoice_id === id);
    return draft ? preview(draft.invoice_number) : null;
  });
  deleteDraft.mockImplementation(async id => {
    rows = rows.filter(invoice => invoice.invoice_id !== id);
    return { success: true };
  });
});

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Drafts reversal confirmation', () => {
  it('shows a completed-export refusal from a row', async () => {
    deleteDraft.mockResolvedValueOnce(actionError(completed));
    await renderDrafts();

    await reverseRow(protectedDraft.invoice_number);
    await confirmReverse();

    expectRefusal(completed);
    expect(deleteDraft.mock.calls).toEqual([[protectedDraft.invoice_id]]);
    expect(screen.getByText(protectedDraft.invoice_number)).toBeTruthy();
    expect(refreshRequested).not.toHaveBeenCalled();
  });

  it.each([
    ['delivered', completed, 'msp/invoicing:errors.invoice.syncedVoidInstead', true],
    ['validating', validating, 'msp/invoicing:draftInvoiceAdjustments.blocked.exporting', false],
  ] as const)('revalidates the same preview after a %s export blocks reversal', async (_, reason, messageKey, canVoid) => {
    await renderDrafts(protectedDraft.invoice_id);
    const reverse = await screen.findByRole('button', { name: 'Reverse draft' });
    const heading = screen.getByRole('heading', { name: 'Invoice preview' });
    const layout = screen.getByText('Selected template');
    expect(screen.queryByRole('button', { name: 'Void invoice' })).toBeNull();
    fireEvent.click(reverse);
    await screen.findByRole('dialog');

    // The export state changes while confirmation is open. Hold the fresh
    // query to verify that the refusal itself never reveals Void.
    const freshPreview = Promise.withResolvers<EnrichedInvoiceViewModel>();
    fetchPreview.mockReturnValueOnce(freshPreview.promise);
    deleteDraft.mockResolvedValueOnce(actionError(reason, messageKey));
    await confirmReverse();

    expectRefusal(reason);
    expect(deleteDraft.mock.calls).toEqual([[protectedDraft.invoice_id]]);
    expect(screen.getByRole('heading', { name: 'Invoice preview' })).toBe(heading);
    expect(screen.getByText('Selected template')).toBe(layout);
    expect(screen.queryByRole('button', { name: 'Void invoice' })).toBeNull();
    expect(refreshRequested).not.toHaveBeenCalled();

    await act(async () => freshPreview.resolve(preview(protectedDraft.invoice_number, canVoid)));
    if (canVoid) {
      expect(await screen.findByRole('button', { name: 'Void invoice' })).toBeTruthy();
    } else {
      expect(screen.queryByRole('button', { name: 'Void invoice' })).toBeNull();
    }
    expect(fetchPreview.mock.calls).toEqual([
      [protectedDraft.invoice_id], [protectedDraft.invoice_id],
    ]);
    expect(screen.getByRole('button', { name: 'Reverse draft' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Invoice preview' })).toBe(heading);
    expect(screen.getByText('Selected template')).toBe(layout);
    expectRefusal(reason);
    const params = new URLSearchParams(window.location.search);
    expect(params.get('invoiceId')).toBe(protectedDraft.invoice_id);
    expect(params.get('templateId')).toBe('template');
  });

  it('stops a bulk reversal on the first refusal and keeps both rows selected', async () => {
    deleteDraft.mockResolvedValueOnce(actionError(completed));
    await renderDrafts();
    await selectInvoice(protectedDraft.invoice_number);
    await selectInvoice(ordinary.invoice_number);
    fireEvent.click(screen.getByRole('button', { name: 'Reverse selected' }));
    await confirmReverse();

    expectRefusal(completed);
    expect(deleteDraft.mock.calls).toEqual([[protectedDraft.invoice_id]]);
    expect(screen.getByText(ordinary.invoice_number)).toBeTruthy();
    expect(screen.getByText(protectedDraft.invoice_number)).toBeTruthy();
    expect(screen.getByText('2 selected')).toBeTruthy();
    expect(refreshRequested).not.toHaveBeenCalled();
  });

  it.each([
    ['completed', completed],
    ['validating', validating],
  ])('reconciles partial success before a %s export refusal and preserves it through refresh and retry', async (_, reason) => {
    let finishRefresh!: (page: DraftPage) => void;
    fetchDrafts.mockResolvedValueOnce(draftPage()).mockImplementationOnce(() => new Promise(resolve => {
      finishRefresh = resolve;
    }));
    const deleteOrdinary = deleteDraft.getMockImplementation()!;
    deleteDraft.mockImplementation(id =>
      id === protectedDraft.invoice_id ? Promise.resolve(actionError(reason)) : deleteOrdinary(id));
    await renderDrafts(ordinary.invoice_id);
    await selectInvoice(ordinary.invoice_number);
    await selectInvoice(protectedDraft.invoice_number);
    await selectInvoice(unattempted.invoice_number);
    fireEvent.click(screen.getByRole('button', { name: 'Reverse selected' }));
    await confirmReverse();

    expectRefusal(reason);
    expect(refreshRequested).toHaveBeenCalledTimes(1);
    expect(screen.getByText('2 selected')).toBeTruthy();
    expect(window.location.search).toBe('?tab=invoicing&subtab=drafts');
    await waitFor(() => expect(fetchDrafts).toHaveBeenCalledTimes(2));
    await act(async () => finishRefresh(draftPage()));

    expectRefusal(reason);
    expect(screen.queryByText(ordinary.invoice_number)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Reverse draft' })).toBeNull();
    for (const invoice of [protectedDraft, unattempted]) {
      const row = screen.getByText(invoice.invoice_number).closest('tr')!;
      expect(within(row).getByRole('checkbox')).toHaveProperty('checked', true);
    }

    fireEvent.click(screen.getByRole('button', { name: 'Reverse selected' }));
    await confirmReverse();
    expectRefusal(reason);
    expect(deleteDraft.mock.calls).toEqual([
      [ordinary.invoice_id], [protectedDraft.invoice_id], [protectedDraft.invoice_id],
    ]);
  });

  it('refreshes the list and clears the selected invoice and preview after an ordinary reversal', async () => {
    await renderDrafts(ordinary.invoice_id);
    await selectInvoice(ordinary.invoice_number);
    fireEvent.click(await screen.findByRole('button', { name: 'Reverse draft' }));
    await confirmReverse();

    expect(deleteDraft.mock.calls).toEqual([[ordinary.invoice_id]]);
    expect(refreshRequested).toHaveBeenCalledTimes(1);
    await screen.findByText(protectedDraft.invoice_number);
    expect(fetchDrafts).toHaveBeenCalledTimes(2);
    expect(screen.queryByText(ordinary.invoice_number)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Reverse selected' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Reverse draft' })).toBeNull();
    expect(window.location.search).toBe('?tab=invoicing&subtab=drafts');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('reconciles prior deletions and shows a safe error when a later action throws', async () => {
    const deleteOrdinary = deleteDraft.getMockImplementation()!;
    const failure = new Error('Database driver detail');
    const logError = vi.spyOn(console, 'error').mockImplementation(() => {});
    deleteDraft.mockImplementation(id =>
      id === protectedDraft.invoice_id ? Promise.reject(failure) : deleteOrdinary(id));
    await renderDrafts(ordinary.invoice_id);
    await selectInvoice(ordinary.invoice_number);
    await selectInvoice(protectedDraft.invoice_number);
    fireEvent.click(screen.getByRole('button', { name: 'Reverse selected' }));
    await confirmReverse();

    expect(logError).toHaveBeenCalledWith('Failed to reverse draft invoice(s):', failure);
    expect(screen.getByRole('alert').textContent).toContain('Failed to reverse draft invoice(s). Please try again.');
    expect(refreshRequested).toHaveBeenCalledTimes(1);
    await screen.findByText(protectedDraft.invoice_number);
    expect(screen.queryByText(ordinary.invoice_number)).toBeNull();
    expect(screen.getByText('1 selected')).toBeTruthy();
    expect(window.location.search).toBe('?tab=invoicing&subtab=drafts');

    fireEvent.click(screen.getByRole('button', { name: 'Reverse selected' }));
    await confirmReverse();
    expect(deleteDraft.mock.calls).toEqual([
      [ordinary.invoice_id], [protectedDraft.invoice_id], [protectedDraft.invoice_id],
    ]);
  });
});
