// @vitest-environment jsdom
import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const taxSource = vi.hoisted(() => vi.fn());
// The editor reads the Xero-only line-tax signal; the legacy effective-source
// action is mocked too so a regression back to it is observable.
const lineTaxContext = vi.hoisted(() => vi.fn());
const mocks = vi.hoisted(() => ({
  update: vi.fn(), warnings: vi.fn(async () => []), lineItems: vi.fn(async (_invoiceId?: string): Promise<any> => []),
  snapshot: vi.fn(async (_invoiceId?: string): Promise<any> => null), locations: vi.fn(async (): Promise<any> => []), profiles: vi.fn(async (): Promise<any> => []),
}));
vi.mock('../../actions/invoiceExportWarnings', () => ({ getInvoiceAdjustmentExportWarnings: mocks.warnings }));
vi.mock('@alga-psa/billing/actions/manualInvoiceActions', () => ({ generateManualInvoice: vi.fn(), getClientBillingEmailStatus: vi.fn(async () => ({ hasBillingEmail: true })) }));
vi.mock('@alga-psa/billing/actions/salesOrderInvoicingActions', () => ({ generateInvoiceForSalesOrder: vi.fn() }));
vi.mock('@alga-psa/billing/actions/invoiceModification', () => ({ updateInvoiceManualItems: mocks.update }));
vi.mock('@alga-psa/billing/actions/invoiceQueries', () => ({ getInvoiceLineItems: mocks.lineItems, getInvoiceAdjustmentSnapshot: mocks.snapshot }));
vi.mock('@alga-psa/billing/actions/billingClientLocationActions', () => ({ getActiveClientLocationsForBillingRecoverable: mocks.locations }));
vi.mock('@alga-psa/billing/actions/taxSourceActions', () => ({ getEffectiveTaxSourceForClient: taxSource, getDelegatedLineTaxContext: lineTaxContext }));
vi.mock('@alga-psa/billing/actions/taxRateActions', () => ({ getTaxRates: vi.fn(async () => []) }));
vi.mock('@alga-psa/billing/actions/billingProfileActions', () => ({ getClientBillingProfilesForBilling: mocks.profiles }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('@alga-psa/ui/context', () => ({ useQuickAddClient: () => ({ renderQuickAddClient: () => null }) }));
vi.mock('@alga-psa/ui/components/ClientPicker', () => ({ ClientPicker: () => null }));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({ __esModule: true, default: ({ id, options = [], value, onValueChange }: any) => <select id={id} value={value ?? ''} onChange={(e) => onValueChange(e.target.value)}><option value="">Select</option>{options.map((o: any) => <option key={o.value} value={o.value}>{o.label}</option>)}</select> }));
vi.mock('@alga-psa/ui/components/SearchableSelect', () => ({ default: () => null }));
vi.mock('./contracts/ServicePicker', () => ({ ServicePicker: ({ id, options = [], value, onChange }: any) => <select id={id} value={value ?? ''} onChange={(e) => onChange(e.target.value)}><option value="">Select</option>{options.map((o: any) => <option key={o.value} value={o.value}>{o.label}</option>)}</select> }));
vi.mock('@alga-psa/ui/components/DatePicker', () => ({ DatePicker: () => null }));
vi.mock('@alga-psa/ui/components/Button', () => ({ Button: ({ children, ...props }: any) => <button {...props}>{children}</button> }));
vi.mock('@alga-psa/ui/components/Input', () => ({ Input: (props: any) => <input {...props} /> }));
vi.mock('@alga-psa/ui/components/Checkbox', () => ({ Checkbox: (props: any) => <input type="checkbox" {...props} /> }));
vi.mock('@alga-psa/ui/components/Card', () => ({ Card: ({ children }: any) => <div>{children}</div> }));
vi.mock('@alga-psa/ui/components/Alert', () => ({ Alert: ({ children }: any) => <div role="alert">{children}</div>, AlertDescription: ({ children }: any) => <div>{children}</div> }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({ useOptionalI18n: () => undefined, useTranslation: () => ({ t: (_k: string, o?: Record<string, unknown>) => (o?.defaultValue as string | undefined) ?? _k }), useFormatters: () => ({ formatCurrency: (v: number) => `$${v.toFixed(2)}` }) }));

import ManualInvoices from './ManualInvoices';

afterEach(cleanup);
beforeEach(() => {
  vi.resetAllMocks();
  mocks.warnings.mockResolvedValue([]);
  mocks.locations.mockResolvedValue([]);
  mocks.profiles.mockResolvedValue([]);
  mocks.snapshot.mockImplementation(async () => ({ ...invoice }));
});

const invoice: any = {
  invoice_id: 'invoice-1', client_id: 'client-1', invoice_number: 'INV-1', currencyCode: 'USD', is_manual: false,
  draft_adjustment_revision: 1, subtotal: 5000, total_amount: 5000,
  invoice_charges: [{ item_id: 'c1', invoice_id: 'invoice-1', service_id: 'svc-1', description: 'Managed', quantity: 1, unit_price: 5000, total_price: 5000, net_amount: 5000, tax_amount: 0, is_manual: true, is_discount: false, is_taxable: true, tax_treatment: 'taxable' }],
};
const services: any[] = [{ service_id: 'svc-1', service_name: 'Support', item_kind: 'service', is_active: true, default_rate: 5000, prices: [{ currency_code: 'USD', rate: 5000 }] }];
/** Xero tenant (adapter taxes unrated lines), QuickBooks tenant (it does not), client delegating or not. */
const provider = (name: 'xero' | 'quickbooks', clientDelegates: boolean) => {
  taxSource.mockResolvedValue({ taxSource: clientDelegates ? 'external' : 'internal', isOverride: false });
  lineTaxContext.mockResolvedValue({ clientDelegatesTax: clientDelegates, accountingSystemTaxesUnratedLines: name === 'xero' });
};
const renderDraft = (inv: any = invoice) => render(<ManualInvoices services={services} invoice={inv} variant="draftAdjustments" onSaved={vi.fn()} onGenerateSuccess={vi.fn()} />);

describe('manual invoice editor taxability label', () => {
  it('omits "(Non-Taxable)" for a null-rate service when the client delegates tax (Xero)', async () => {
    provider('xero', true);
    renderDraft();
    await waitFor(() => expect(lineTaxContext).toHaveBeenCalledWith('client-1'));
    await screen.findByText('Support');
    expect(screen.queryByText('(Non-taxable)')).toBeNull();
  });

  it('T012e: keeps "(Non-Taxable)" for a saved charge persisted as non_taxable on a delegated draft', async () => {
    provider('xero', true);
    const saved = { ...invoice, invoice_charges: [{ ...invoice.invoice_charges[0], is_taxable: false, tax_treatment: 'non_taxable' }] };
    mocks.snapshot.mockImplementation(async () => ({ ...saved }));
    renderDraft(saved);
    await waitFor(() => expect(lineTaxContext).toHaveBeenCalledWith('client-1'));
    expect(await screen.findByText('(Non-taxable)')).toBeTruthy();
  });

  it('keeps "(Non-Taxable)" when the client uses internal tax', async () => {
    provider('xero', false);
    renderDraft();
    await waitFor(() => expect(lineTaxContext).toHaveBeenCalledWith('client-1'));
    expect(await screen.findByText('(Non-taxable)')).toBeTruthy();
  });

  it('T063: keeps the "(Non-Taxable)" label for a null-rate service on a QuickBooks delegated draft (unchanged from main)', async () => {
    provider('quickbooks', true);
    renderDraft();
    await waitFor(() => expect(lineTaxContext).toHaveBeenCalledWith('client-1'));
    expect(await screen.findByText('(Non-taxable)')).toBeTruthy();
  });

  it.each([
    ['delegated (Xero)', 'xero', true, true],
    ['internal', 'xero', false, false],
    ['T063b: delegated (QuickBooks)', 'quickbooks', true, false],
  ] as const)('a no-rate service added on a %s draft is saved with the matching tax intent', async (_label, name, clientDelegates, delegated) => {
    provider(name, clientDelegates);
    mocks.update.mockImplementation(async () => ({ ...invoice, draft_adjustment_revision: 2 }));
    renderDraft();
    await waitFor(() => expect(lineTaxContext).toHaveBeenCalledWith('client-1'));
    await waitFor(() => expect(document.getElementById('add-line-item-button')).toBeTruthy());
    fireEvent.click(document.getElementById('add-line-item-button')!);
    let serviceSelect: HTMLSelectElement | null = null;
    await waitFor(() => {
      serviceSelect = document.querySelector('[id^="service-select-"]');
      expect(serviceSelect).toBeTruthy();
    });
    fireEvent.change(serviceSelect!, { target: { value: 'svc-1' } });
    fireEvent.click(screen.getByRole('button', { name: 'common:actions.saveChanges' }));
    await waitFor(() => expect(mocks.update).toHaveBeenCalledTimes(1));
    const [added] = mocks.update.mock.calls[0][1].newItems;
    expect(added).toMatchObject({ service_id: 'svc-1' });
    if (delegated) {
      // No explicit choice: the server applies the delegation default (taxable).
      expect(added.tax_rate_id).toBeUndefined();
      expect(added.is_taxable).toBe(true);
    } else {
      expect(added.tax_rate_id).toBeNull();
      expect(added.is_taxable).toBe(false);
    }
  });
});
