// @vitest-environment jsdom

import React, { useState } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import DraftsTab from '@alga-psa/billing/components/billing-dashboard/invoicing/DraftsTab';
import { deleteDraftInvoice } from '@alga-psa/billing/actions/invoiceModification';
import { fetchInvoicesPaginated } from '@alga-psa/billing/actions/invoiceQueries';
import { actionError } from '@alga-psa/ui/lib/errorHandling';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(window.location.search),
}));

vi.mock('@alga-psa/billing/actions/invoiceModification', () => ({
  deleteDraftInvoice: vi.fn(),
  finalizeInvoice: vi.fn(),
}));
vi.mock('@alga-psa/billing/actions/invoiceQueries', () => ({ fetchInvoicesPaginated: vi.fn() }));
vi.mock('@alga-psa/billing/actions/invoiceTemplates', () => ({ getInvoiceTemplates: async () => [] }));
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
vi.mock('@alga-psa/billing/components/billing-dashboard/invoicing/InvoicePreviewPanel', () => ({
  default: ({ invoiceId, onReverse }: { invoiceId: string | null; onReverse: () => void }) =>
    invoiceId ? <button onClick={onReverse}>Reverse from preview</button> : null,
}));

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
const refreshRequested = vi.fn();
let rows: typeof fixtures;

function draftPage() {
  return { invoices: rows, total: rows.length } as DraftPage;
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
  window.history.replaceState(null, '', '/msp/billing?tab=invoicing&subtab=drafts');
  rows = [...fixtures];
  fetchDrafts.mockImplementation(async () => draftPage());
  deleteDraft.mockImplementation(async id => {
    rows = rows.filter(invoice => invoice.invoice_id !== id);
    return { success: true };
  });
});

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  vi.restoreAllMocks();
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

  it('shows a validating-export refusal from the preview and keeps it open', async () => {
    deleteDraft.mockResolvedValueOnce(actionError(validating));
    await renderDrafts(protectedDraft.invoice_id);
    fireEvent.click(await screen.findByRole('button', { name: 'Reverse from preview' }));
    await confirmReverse();

    expectRefusal(validating);
    expect(deleteDraft.mock.calls).toEqual([[protectedDraft.invoice_id]]);
    expect(screen.getByRole('button', { name: 'Reverse from preview' })).toBeTruthy();
    expect(new URLSearchParams(window.location.search).get('invoiceId')).toBe(protectedDraft.invoice_id);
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
    expect(screen.queryByRole('button', { name: 'Reverse from preview' })).toBeNull();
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
    fireEvent.click(screen.getByRole('button', { name: 'Reverse from preview' }));
    await confirmReverse();

    expect(deleteDraft.mock.calls).toEqual([[ordinary.invoice_id]]);
    expect(refreshRequested).toHaveBeenCalledTimes(1);
    await screen.findByText(protectedDraft.invoice_number);
    expect(fetchDrafts).toHaveBeenCalledTimes(2);
    expect(screen.queryByText(ordinary.invoice_number)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Reverse selected' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Reverse from preview' })).toBeNull();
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
