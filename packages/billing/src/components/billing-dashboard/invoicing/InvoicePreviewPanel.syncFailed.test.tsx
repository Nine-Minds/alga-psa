// @vitest-environment jsdom

import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import InvoicePreviewPanel from './InvoicePreviewPanel';

const queueMock = vi.hoisted(() => vi.fn());
const runMock = vi.hoisted(() => vi.fn());
const outcomeMock = vi.hoisted(() => vi.fn());
const voidMock = vi.hoisted(() => vi.fn());

vi.mock('@alga-psa/ui/hooks/useFeatureFlag', () => ({ useFeatureFlag: () => ({ enabled: false, value: false, loading: false }) }));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({ default: () => null }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('../../../actions/voidInvoiceActions', () => ({ voidInvoice: voidMock }));
vi.mock('../../../actions/accountingSyncActions', () => ({
  queueInvoiceSync: queueMock,
  runAccountingSyncNow: runMock,
  getInvoiceSyncOutcome: outcomeMock,
  resolveAccountingDriftReExport: vi.fn(),
  resolveAccountingDriftAccept: vi.fn(),
}));
const FAILED_ERROR =
  'Invoice INV-0042 line "Managed support" (service "Managed Services") cannot be taxed by Xero: no tax type is configured for tax region US-NY. Map the region to a Xero tax type, or mark the line explicitly non-taxable.';
vi.mock('../../invoices/useInvoiceSyncStatuses', () => ({
  useInvoiceSyncStatuses: () => ({
    statuses: { 'inv-1': { invoiceId: 'inv-1', state: 'error', provider: 'xero', error: FAILED_ERROR } },
    hidden: false,
  }),
}));
vi.mock('../../invoices/InvoiceSyncBadge', () => ({ InvoiceSyncBadge: () => null, qboInvoiceDeepLink: vi.fn(), xeroInvoiceDeepLink: vi.fn() }));
vi.mock('@alga-psa/billing/actions/invoiceQueries', () => ({
  getEnrichedInvoiceViewModel: vi.fn(async () => ({ invoiceNumber: 'INV-1', taxSource: 'internal', items: [], customer: {}, tenantClient: {} })),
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


describe('InvoicePreviewPanel failed scheduled export', () => {
  beforeEach(() => {
    cleanup();
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} });
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('shows a failed Xero state with the actionable error (invoice number, line, service name, region), not a queued one', async () => {
    render(
      <InvoicePreviewPanel
        invoiceId="inv-1"
        templates={[]}
        selectedTemplateId={null}
        onTemplateChange={vi.fn()}
        isFinalized={false}
        invoiceSummary={{ status: 'draft' } as any}
      />
    );
    const alert = await screen.findByText(/Xero sync failed: Invoice INV-0042 line "Managed support"/);
    expect(alert.textContent).toContain('(service "Managed Services")');
    expect(alert.textContent).toContain('tax region US-NY');
    expect(screen.queryByText(/queued/i)).toBeNull();
  });
});
