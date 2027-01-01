/**
 * @vitest-environment jsdom
 *
 * T001 — renders the real InvoicePreviewPanel and asserts the visible Sync /
 * drift actions and sync feedback name the invoice's accounting provider, using
 * the shipped locale files (English and Spanish) interpolated by i18next.
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import fs from 'node:fs';
import path from 'node:path';
import i18next from 'i18next';

const state = vi.hoisted(() => ({
  provider: 'xero' as 'xero' | 'quickbooks_online',
  lng: 'en',
  syncState: 'drift' as string,
}));
const mockQueueInvoiceSync = vi.hoisted(() => vi.fn());
const mockRunNow = vi.hoisted(() => vi.fn());
const mockOutcome = vi.hoisted(() => vi.fn());
const mockReExport = vi.hoisted(() => vi.fn());
const mockAccept = vi.hoisted(() => vi.fn());

const localeDir = path.resolve(__dirname, '../../../server/public/locales');
const loadLocale = (lng: string) =>
  JSON.parse(fs.readFileSync(path.join(localeDir, lng, 'msp/invoicing.json'), 'utf8'));

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useOptionalI18n: () => null,
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => i18next.t(key, { lng: state.lng, ...opts }),
  }),
  useFormatters: () => ({ formatDate: String, formatCurrency: (v: number) => `$${v}` }),
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }) }));
vi.mock('react-hot-toast', () => ({ default: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@alga-psa/billing/actions/invoiceModification', () => ({}));
vi.mock('@alga-psa/billing/actions/invoiceQueries', () => ({
  getEnrichedInvoiceViewModel: vi.fn(async () => null),
  getInvoicePurchaseOrderSummary: vi.fn(async () => null),
  getResolvedInvoiceTemplateId: vi.fn(async () => null),
}));
vi.mock('@alga-psa/billing/actions/invoiceTemplates', () => ({ getInvoiceAnnotations: vi.fn(async () => []) }));
vi.mock('@alga-psa/billing/actions/quoteActions', () => ({ getQuoteByConvertedInvoiceId: vi.fn(async () => null) }));
vi.mock('@alga-psa/billing/actions/taxSourceActions', () => ({
  getEffectiveTaxSourceForClient: vi.fn(async () => ({ taxSource: 'internal' })),
  updateInvoiceTaxSource: vi.fn(),
}));
vi.mock('../src/actions/invoicePaymentLinkActions', () => ({ getInvoicePaymentLinkAction: vi.fn(), retryAlgaPayInvoicePaymentLinkAction: vi.fn() }));
vi.mock('@alga-psa/ui/hooks/useFeatureFlag', () => ({ useFeatureFlag: () => ({ enabled: false, value: false, loading: false }) }));
vi.mock('../src/actions/voidInvoiceActions', () => ({ voidInvoice: vi.fn(), voidInvoiceInAlgaOnly: vi.fn() }));
vi.mock('@alga-psa/auth/hooks/useAccountingCapabilities', () => ({ useAccountingCapabilities: () => ({}) }));
vi.mock('../src/components/invoices/InvoiceTaxSourceBadge', () => ({ InvoiceTaxSourceBadge: () => null }));
vi.mock('../src/components/invoices/InvoiceSyncBadge', () => ({
  InvoiceSyncBadge: () => null,
  qboInvoiceDeepLink: () => '#',
  xeroInvoiceDeepLink: () => '#',
}));
vi.mock('../src/components/invoices/useInvoiceSyncStatuses', () => ({
  useInvoiceSyncStatuses: (ids: string[]) => ({
    hidden: false,
    loading: false,
    statuses: Object.fromEntries(
      ids.map((id) => [id, { state: state.syncState, provider: state.provider, externalId: null }]),
    ),
  }),
}));
vi.mock('../src/actions/accountingSyncActions', () => ({
  queueInvoiceSync: mockQueueInvoiceSync,
  runAccountingSyncNow: mockRunNow,
  getInvoiceSyncOutcome: mockOutcome,
  resolveAccountingDriftReExport: mockReExport,
  resolveAccountingDriftAccept: mockAccept,
}));
vi.mock('../src/components/billing-dashboard/invoicing/InvoiceHistorySection', () => ({ default: () => null }));
vi.mock('../src/components/billing-dashboard/invoicing/PurchaseOrderSummaryBanner', () => ({ PurchaseOrderSummaryBanner: () => null }));
vi.mock('../src/components/billing-dashboard/invoicing/DraftInvoiceDetailsCard', () => ({ default: () => null }));
vi.mock('../src/components/billing-dashboard/invoicing/DraftInvoiceAdjustmentsCard', () => ({ default: () => null }));
vi.mock('../src/components/billing-dashboard/invoicing/DraftInvoicePaymentsNotice', () => ({ default: () => null }));
vi.mock('../src/components/billing-dashboard/TemplateRenderer', () => ({ TemplateRenderer: () => null }));
vi.mock('../src/components/billing-dashboard/PaperInvoice', () => ({ default: () => null }));
vi.mock('../src/components/billing-dashboard/CreditExpirationInfo', () => ({ default: () => null }));
vi.mock('../src/components/billing-dashboard/CreditApplicationUI', () => ({ default: () => null }));

import InvoicePreviewPanel from '../src/components/billing-dashboard/invoicing/InvoicePreviewPanel';

const renderPanel = () =>
  render(
    <InvoicePreviewPanel
      invoiceId="inv-1"
      templates={[]}
      selectedTemplateId={null}
      onTemplateChange={() => undefined}
      isFinalized={false}
      invoiceSummary={{ status: 'draft' } as any}
    />,
  );

describe('InvoicePreviewPanel provider copy (rendered)', () => {
  beforeEach(async () => {
    await i18next.init({
      lng: 'en',
      fallbackLng: false,
      interpolation: { escapeValue: false },
      resources: {
        en: { translation: loadLocale('en') },
        es: { translation: loadLocale('es') },
      },
    });
    state.syncState = 'drift';
    mockQueueInvoiceSync.mockReset().mockResolvedValue({ queued: true, opId: 'op-1' });
    mockRunNow.mockReset().mockResolvedValue({ success: true });
    mockOutcome.mockReset().mockResolvedValue({ status: 'completed' });
    mockReExport.mockReset().mockResolvedValue(undefined);
    mockAccept.mockReset().mockResolvedValue(undefined);
  });
  afterEach(cleanup);

  const cases = [
    { lng: 'en', provider: 'xero' as const, name: 'Xero', other: 'QuickBooks', sync: /Sync to Xero/ },
    { lng: 'en', provider: 'quickbooks_online' as const, name: 'QuickBooks', other: 'Xero', sync: /Sync to QuickBooks/ },
    { lng: 'es', provider: 'xero' as const, name: 'Xero', other: 'QuickBooks', sync: /Xero/ },
    { lng: 'es', provider: 'quickbooks_online' as const, name: 'QuickBooks', other: 'Xero', sync: /QuickBooks/ },
  ];

  for (const c of cases) {
    it(`${c.lng}/${c.provider}: buttons and drift feedback name ${c.name}`, async () => {
      state.lng = c.lng;
      state.provider = c.provider;
      renderPanel();

      await waitFor(() => expect(document.getElementById('invoice-sync-now-button')).not.toBeNull());
      const syncBtn = document.getElementById('invoice-sync-now-button')!;
      expect(syncBtn.textContent).toContain(c.name);
      expect(syncBtn.textContent).not.toContain(c.other);
      expect(syncBtn.textContent).not.toContain('{{');

      const reexport = document.getElementById('invoice-drift-reexport-button')!;
      const accept = document.getElementById('invoice-drift-accept-button')!;
      for (const el of [reexport, accept]) {
        expect(el.textContent).toContain(c.name);
        expect(el.textContent).not.toContain(c.other);
        expect(el.textContent).not.toContain('{{');
      }

      fireEvent.click(reexport);
      await waitFor(() => expect(mockReExport).toHaveBeenCalled());
      await waitFor(() => expect(document.querySelectorAll('[role="alert"]').length).toBeGreaterThan(0));
      const alertText = Array.from(document.querySelectorAll('[role="alert"]')).map((n) => n.textContent).join(' ');
      expect(alertText).toContain(c.name);
      expect(alertText).not.toContain(c.other);
      expect(alertText).not.toContain('{{');

      fireEvent.click(accept);
      await waitFor(() => expect(mockAccept).toHaveBeenCalled());
    });

    it(`${c.lng}/${c.provider}: Sync action targets the provider and feedback names it`, async () => {
      state.lng = c.lng;
      state.provider = c.provider;
      state.syncState = 'synced';
      mockQueueInvoiceSync.mockResolvedValue({ queued: false, reason: 'paid' });
      renderPanel();
      await waitFor(() => expect(document.getElementById('invoice-sync-now-button')).not.toBeNull());
      fireEvent.click(document.getElementById('invoice-sync-now-button')!);
      await waitFor(() =>
        expect(mockQueueInvoiceSync).toHaveBeenCalledWith('inv-1', {
          preferredAdapterType: c.provider === 'xero' ? 'xero' : 'quickbooks_online',
        }),
      );
      await waitFor(() => expect(document.querySelectorAll('[role="alert"]').length).toBeGreaterThan(0));
      const alertText = Array.from(document.querySelectorAll('[role="alert"]')).map((n) => n.textContent).join(' ');
      expect(alertText).toContain(c.name);
      expect(alertText).not.toContain(c.other);
    });
  }
});
