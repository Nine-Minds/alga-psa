// @vitest-environment jsdom

import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import InvoicePreviewPanel from './InvoicePreviewPanel';

// Round 8: a Xero tax-only change refused because the client already has the
// invoice is filed as drift; "Accept Xero tax" applies it after confirmation.
const acceptTaxMock = vi.hoisted(() => vi.fn());
const syncStatus = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));

vi.mock('@alga-psa/ui/hooks/useFeatureFlag', () => ({ useFeatureFlag: () => ({ enabled: false, value: false, loading: false }) }));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({ default: () => null }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('../../../actions/voidInvoiceActions', () => ({ voidInvoice: vi.fn() }));
vi.mock('../../../actions/accountingSyncActions', () => ({
  queueInvoiceSync: vi.fn(),
  runAccountingSyncNow: vi.fn(),
  getInvoiceSyncOutcome: vi.fn(),
  resolveAccountingDriftReExport: vi.fn(),
  resolveAccountingDriftAccept: vi.fn(),
  resolveAccountingDriftAcceptTax: acceptTaxMock,
}));
vi.mock('../../invoices/useInvoiceSyncStatuses', () => ({
  useInvoiceSyncStatuses: () => ({ statuses: { 'inv-1': syncStatus.current }, hidden: false }),
}));
vi.mock('../../invoices/InvoiceSyncBadge', () => ({ InvoiceSyncBadge: () => null, qboInvoiceDeepLink: vi.fn(), xeroInvoiceDeepLink: vi.fn() }));
vi.mock('@alga-psa/billing/actions/invoiceQueries', () => ({
  getEnrichedInvoiceViewModel: vi.fn(async () => ({ invoiceNumber: 'INV-1', taxSource: 'external', currencyCode: 'USD', items: [], customer: {}, tenantClient: {} })),
  getInvoicePurchaseOrderSummary: vi.fn(async () => null),
  getResolvedInvoiceTemplateId: vi.fn(async () => null),
}));
vi.mock('@alga-psa/billing/actions/invoiceTemplates', () => ({ getInvoiceAnnotations: vi.fn(async () => []) }));
vi.mock('@alga-psa/billing/actions/quoteActions', () => ({ getQuoteByConvertedInvoiceId: vi.fn(async () => null) }));
vi.mock('./InvoiceHistorySection', () => ({ default: () => null }));
vi.mock('../TemplateRenderer', () => ({ TemplateRenderer: () => <div /> }));
vi.mock('../PaperInvoice', () => ({ default: (p: any) => <div>{p.children}</div> }));
vi.mock('./DraftInvoiceDetailsCard', () => ({ default: () => null }));
vi.mock('./DraftInvoiceAdjustmentsCard', () => ({ default: () => null }));
vi.mock('./PurchaseOrderSummaryBanner', () => ({ PurchaseOrderSummaryBanner: () => null }));
vi.mock('../CreditExpirationInfo', () => ({ default: () => null }));
vi.mock('../CreditApplicationUI', () => ({ default: () => null }));
vi.mock('../../invoices/InvoiceTaxSourceBadge', () => ({ InvoiceTaxSourceBadge: () => null }));

const renderPanel = () => render(
  <InvoicePreviewPanel
    invoiceId="inv-1"
    templates={[]}
    selectedTemplateId={null}
    onTemplateChange={vi.fn()}
    isFinalized
    invoiceSummary={{ status: 'sent' } as any}
  />
);

const acceptTaxButton = () => document.getElementById('invoice-drift-accept-tax-button');

describe('InvoicePreviewPanel "Accept <provider> tax" drift action', () => {
  beforeEach(() => {
    cleanup();
    acceptTaxMock.mockReset();
    syncStatus.current = { invoiceId: 'inv-1', state: 'drift', provider: 'xero', externalId: 'x-1', pendingExternalTax: 250 };
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} });
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('T077: is offered with provider-aware copy only for drift that carries a refused tax change', async () => {
    renderPanel();
    expect(await screen.findByRole('button', { name: 'Accept Xero tax' })).toBeTruthy();
    // The general drift actions stay available alongside it.
    expect(screen.getByRole('button', { name: 'Accept Xero Version' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Re-export to Xero' })).toBeTruthy();
  });

  it.each([
    ['material drift (no pending tax)', { state: 'drift', provider: 'xero', externalId: 'x-1', pendingExternalTax: null }],
    ['a synced invoice', { state: 'synced', provider: 'xero', externalId: 'x-1' }],
  ])('T077b: is not offered for %s', async (_label, status) => {
    syncStatus.current = { invoiceId: 'inv-1', ...status };
    renderPanel();
    await screen.findByRole('button', { name: 'Sync to Xero' });
    expect(acceptTaxButton()).toBeNull();
  });

  it('T078: asks for confirmation, then applies the tax and reports success', async () => {
    acceptTaxMock.mockResolvedValue({ applied: true });
    renderPanel();
    fireEvent.click(await screen.findByRole('button', { name: 'Accept Xero tax' }));
    expect(acceptTaxMock).not.toHaveBeenCalled();
    expect(await screen.findByText(/Xero calculated \$2\.50 tax for this invoice\. The client has already received it/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Apply Xero tax' }));
    await waitFor(() => expect(acceptTaxMock).toHaveBeenCalledWith('inv-1'));
    expect(await screen.findByText('Xero tax applied to this invoice.')).toBeTruthy();
    await waitFor(() => expect(acceptTaxButton()).toBeNull());
  });

  it.each([
    ['payments_recorded', 'Tax was not changed: a payment has been recorded on this invoice.'],
    ['credit_applied', 'Tax was not changed: credit has been applied to this invoice.'],
    ['export_in_progress', 'Tax was not changed: an accounting export of this invoice is in progress. Try again when it finishes.'],
    ['no_pending_tax_refresh', 'Tax was not changed. Check the invoice in Xero and try again.'],
  ])('T079: shows the refusal for %s and keeps the action', async (reason, message) => {
    acceptTaxMock.mockResolvedValue({ applied: false, reason });
    renderPanel();
    fireEvent.click(await screen.findByRole('button', { name: 'Accept Xero tax' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Apply Xero tax' }));
    expect(await screen.findByText(message)).toBeTruthy();
    expect(acceptTaxButton()).toBeTruthy();
  });
});
