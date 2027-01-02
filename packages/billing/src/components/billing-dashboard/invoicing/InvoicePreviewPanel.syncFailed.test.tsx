// @vitest-environment jsdom

import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import InvoicePreviewPanel from './InvoicePreviewPanel';

const localeRef = vi.hoisted(() => ({ current: null as string | null }));
const queueMock = vi.hoisted(() => vi.fn());
const runMock = vi.hoisted(() => vi.fn());
const outcomeMock = vi.hoisted(() => vi.fn());
const voidMock = vi.hoisted(() => vi.fn());

// With no locale selected `t` returns the component's English defaultValue (the
// original behaviour of this suite). Selecting a locale resolves keys from the
// shipped msp/invoicing.json, so a missing translation shows up as English.
vi.mock('@alga-psa/ui/lib/i18n/client', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  const fs = await import('node:fs');
  const path = await import('node:path');
  const interpolate = (template: string, values: Record<string, unknown>) =>
    template.replace(/\{\{(\w+)\}\}/g, (_m, name) => String(values[name] ?? ''));
  return {
    ...actual,
    useTranslation: () => ({
      t: (key: string, options: Record<string, unknown> = {}) => {
        let template = typeof options.defaultValue === 'string' ? options.defaultValue : key;
        if (localeRef.current) {
          const file = path.resolve(__dirname, '../../../../../../server/public/locales', localeRef.current, 'msp/invoicing.json');
          const resolved = key.split('.').reduce<any>((node, part) => node?.[part], JSON.parse(fs.readFileSync(file, 'utf8')));
          if (typeof resolved === 'string') template = resolved;
        }
        return interpolate(template, options);
      },
      i18n: { language: localeRef.current ?? 'en' },
    }),
  };
});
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
const syncStatusRef = vi.hoisted(() => ({
  current: {
    invoiceId: 'inv-1',
    state: 'error',
    provider: 'xero',
    error:
      'Invoice INV-0042 line "Managed support" (service "Managed Services") cannot be taxed by Xero: no tax type is configured for tax region US-NY. Map the region to a Xero tax type, or mark the line explicitly non-taxable.',
    errorCode: 'missing_tax_mapping',
    unmappedTaxRegions: [{ code: 'US-NY', name: 'New York' }]
  } as Record<string, unknown>
}));
vi.mock('../../invoices/useInvoiceSyncStatuses', () => ({
  useInvoiceSyncStatuses: () => ({
    statuses: { 'inv-1': syncStatusRef.current },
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
    localeRef.current = null;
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

  it('renders the failed state in German with the provider substituted and no English default text', async () => {
    localeRef.current = 'de';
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
    const alert = await screen.findByText(/Xero-Synchronisierung fehlgeschlagen: Invoice INV-0042 line "Managed support"/);
    expect(alert.textContent).toContain('tax region US-NY');
    expect(screen.queryByText(/Xero sync failed/)).toBeNull();
  });

  it.each([
    { label: 'draft', isFinalized: false, status: 'draft' },
    { label: 'finalized', isFinalized: true, status: 'finalized' },
  ])('renders the unmapped tax region hint and direct Xero tax-code settings link for a $label invoice', async ({ isFinalized, status }) => {
    render(
      <InvoicePreviewPanel
        invoiceId="inv-1"
        templates={[]}
        selectedTemplateId={null}
        onTemplateChange={vi.fn()}
        isFinalized={isFinalized}
        invoiceSummary={{ status } as any}
      />
    );

    const alert = await waitFor(() => {
      const el = document.getElementById('invoice-sync-failed-alert');
      expect(el).toBeTruthy();
      return el!;
    });
    expect(alert.textContent).toContain('Unmapped tax region(s): New York (US-NY)');

    const link = document.getElementById('invoice-sync-xero-tax-mappings-link') as HTMLAnchorElement | null;
    expect(link).toBeTruthy();
    expect(link!.getAttribute('href')).toBe(
      '/msp/settings/integrations?category=accounting&accounting_integration=xero&xeroMappingTab=xero-live-tax-code-mappings'
    );
  });
});
