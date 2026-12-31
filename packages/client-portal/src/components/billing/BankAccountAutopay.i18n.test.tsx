/**
 * @vitest-environment jsdom
 */
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

const actions = vi.hoisted(() => ({
  getPortalBillingProfiles: vi.fn(), getPaymentMethods: vi.fn(), getClientPortalAutopayProfile: vi.fn(),
  enrollClientPortalAutopay: vi.fn(), disableClientPortalAutopay: vi.fn(), removePaymentMethod: vi.fn(),
  setDefaultPaymentMethod: vi.fn(), startClientPortalCardSetup: vi.fn(),
  getClientInvoices: vi.fn(), downloadClientInvoicePdf: vi.fn(), sendClientInvoiceEmail: vi.fn(),
  getInvoiceAutopayContexts: vi.fn(),
}));

// Translates from the shipped German files. A missing key renders as MISSING:<key>
// instead of falling back to the component's English defaultValue.
vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  const translators = new Map<string, (key: string, options?: unknown) => string>();
  const translator = (namespace: string) => {
    const file = path.resolve(__dirname, `../../../../../server/public/locales/de/${namespace}.json`);
    const messages = JSON.parse(fs.readFileSync(file, 'utf8'));
    return (key: string, options?: unknown) => {
      const value = key.split('.').reduce<any>((node, part) => node?.[part], messages);
      if (typeof value !== 'string') return `MISSING:${key}`;
      return value.replace(/\{\{(\w+)\}\}/g, (match, name) => String((options as Record<string, unknown>)?.[name] ?? match));
    };
  };
  return {
    useTranslation: (namespace: string) => {
      if (!translators.has(namespace)) translators.set(namespace, translator(namespace));
      return { t: translators.get(namespace)! };
    },
  };
});
vi.mock('../../actions/client-portal-actions/client-billing-segments', () => ({ getPortalBillingProfiles: actions.getPortalBillingProfiles }));
vi.mock('../../actions', () => actions);
vi.mock('@alga-psa/client-portal/actions', () => actions);
vi.mock('@alga-psa/billing/actions/paymentActions', () => ({ getInvoiceAutopayContexts: actions.getInvoiceAutopayContexts }));
vi.mock('@alga-psa/ui/hooks/useFeatureFlag', () => ({
  useFeatureFlag: () => ({ enabled: false, loading: false, error: null, resolved: true }),
}));
vi.mock('next/navigation', () => {
  const search = new URLSearchParams();
  return { useRouter: () => ({ push: vi.fn() }), useSearchParams: () => search };
});
vi.mock('@alga-psa/ui/components/Button', () => ({ Button: ({ children, ...props }: any) => <button {...props}>{children}</button> }));
vi.mock('@alga-psa/ui/components/Card', () => ({ Card: ({ children }: any) => <section>{children}</section> }));
vi.mock('@alga-psa/ui/components/Checkbox', () => ({ Checkbox: ({ id, label, checked, onChange }: any) => <label>{label}<input id={id} type="checkbox" checked={checked} onChange={onChange} /></label> }));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({ default: ({ id, value, onValueChange, options }: any) => <select id={id} value={value} onChange={(event) => onValueChange(event.target.value)}>{options.map((option: any) => <option key={option.value} value={option.value}>{option.label}</option>)}</select> }));
vi.mock('@alga-psa/ui/components/DataTable', () => ({
  DataTable: ({ data, columns }: any) => <table><tbody>{data.map((record: any) => <tr key={record.invoice_id}>{columns.map((column: any) => <td key={column.dataIndex}>{column.render ? column.render(record[column.dataIndex], record) : record[column.dataIndex]}</td>)}</tr>)}</tbody></table>,
}));
vi.mock('@alga-psa/ui/components/Skeleton', () => ({ Skeleton: () => <div /> }));
vi.mock('@alga-psa/ui/components/Badge', () => ({ Badge: ({ children }: any) => <span>{children}</span> }));
vi.mock('@alga-psa/ui/components/DropdownMenu', () => ({ DropdownMenu: ({ children }: any) => <>{children}</>, DropdownMenuTrigger: ({ children }: any) => <>{children}</>, DropdownMenuContent: ({ children }: any) => <>{children}</>, DropdownMenuItem: ({ children }: any) => <div>{children}</div> }));
vi.mock('./ClientInvoicePreview', () => ({ default: () => null }));

import InvoicesTab from './InvoicesTab';
import PaymentMethodsTab from './PaymentMethodsTab';

afterEach(() => { cleanup(); vi.clearAllMocks(); });

const card = { payment_method_id: 'card-a', brand: 'Visa', last4: '4242', exp_month: '12', exp_year: '2030', status: 'active' };
const bank = { payment_method_id: 'bank-a', type: 'bank_account', bank_name: null, last4: '4321', status: 'active' };

function renderPaymentMethods(overview: Record<string, unknown>, savedMethods: unknown[] = []) {
  actions.getPortalBillingProfiles.mockResolvedValue([{ billingProfileId: 'profile-1', name: 'Main', isDefault: true }]);
  actions.getPaymentMethods.mockResolvedValue(savedMethods);
  actions.getClientPortalAutopayProfile.mockResolvedValue({
    enabled: true, consentText: '', consentTextVersion: 'v1', enrollment: null,
    bankSetupAvailable: true, methods: [], chargeableMethods: [], ...overview,
  });
  return render(<PaymentMethodsTab />);
}

const expectNoMissingKeys = () => expect(document.body.textContent).not.toContain('MISSING:');

describe('bank-account auto-pay text in German', () => {
  it('labels a selectable bank account and its debit authorization', async () => {
    renderPaymentMethods({ methods: [bank], chargeableMethods: [bank] });

    expect(await screen.findByRole('option', { name: 'US-Bankkonto •••• 4321' })).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: 'Ich autorisiere wiederkehrende Banklastschriften für abgeschlossene Rechnungen.' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'US-Bankkonto hinzufügen' })).toBeInTheDocument();
    expectNoMissingKeys();
  });

  it.each([
    ['pending verification', { bank_verification_status: 'pending' }, true, 'Verifizierung ausstehend'],
    ['expired verification', { bank_verification_status: 'expired' }, true, 'Verifizierung abgelaufen'],
    ['authorization to renew', { status: 'requires_update' }, true, 'Autorisierung aktualisieren oder erneuern'],
    ['non-USD billing', {}, false, 'Die automatische Zahlung erfordert eine Abrechnung in USD'],
  ])('shows the status for %s', async (_name, state, bankSetupAvailable, expected) => {
    renderPaymentMethods(
      { bankSetupAvailable, methods: [{ ...bank, ...state }] },
      [{ id: 'bank-a', billingProfileId: 'profile-1', type: 'bank_account', last4: '4321', isDefault: false }],
    );

    expect(await screen.findByText(`US-Bankkonto •••• 4321 · ${expected}`)).toBeInTheDocument();
    expectNoMissingKeys();
  });

  it('warns on the row of a stopped card', async () => {
    renderPaymentMethods(
      { methods: [{ ...card, status: 'requires_update' }] },
      [{ id: 'card-a', billingProfileId: 'profile-1', type: 'credit_card', last4: '4242', expMonth: '12', expYear: '2030', isDefault: true }],
    );

    expect(await screen.findByText('Kann nicht belastet werden. Fügen Sie diese Karte erneut hinzu oder verwenden Sie eine andere.')).toBeInTheDocument();
    expectNoMissingKeys();
  });

  it('asks for an eligible payment method when none can be charged', async () => {
    renderPaymentMethods({});

    expect(await screen.findByText('Fügen Sie eine geeignete Zahlungsmethode hinzu, um die automatische Zahlung zu aktivieren.')).toBeInTheDocument();
    expectNoMissingKeys();
  });

  it.each([
    ['bank account', bank, 'Die automatische Zahlung zieht derzeit nichts ein: US-Bankkonto •••• 4321 benötigt eine neue Autorisierung. Fügen Sie diese Zahlungsmethode erneut hinzu und wählen Sie sie dann für die automatische Zahlung aus.'],
    ['card', card, 'Die automatische Zahlung zieht derzeit nichts ein: Visa •••• 4242 kann nicht belastet werden. Fügen Sie diese Karte erneut hinzu oder verwenden Sie eine andere und wählen Sie sie dann für die automatische Zahlung aus.'],
  ])('says auto-pay is not collecting for a parked %s', async (_name, method, expected) => {
    renderPaymentMethods({
      enrollment: { is_enabled: true, payment_method_id: method.payment_method_id },
      methods: [{ ...method, status: 'requires_update' }],
    });

    expect(await screen.findByRole('alert')).toHaveTextContent(expected);
    expect(screen.queryByText('Die automatische Zahlung ist aktiviert.')).not.toBeInTheDocument();
    expectNoMissingKeys();
  });

  it('offers to switch an enrolled profile to a bank account', async () => {
    renderPaymentMethods({
      enrollment: { is_enabled: true, payment_method_id: 'card-a' },
      methods: [card, bank], chargeableMethods: [card, bank],
    });

    fireEvent.change(await screen.findByRole('combobox'), { target: { value: 'bank-a' } });
    expect(screen.getByRole('button', { name: 'Dieses Bankkonto für die automatische Zahlung verwenden' })).toBeInTheDocument();
    expectNoMissingKeys();
  });

  it.each([['First Platypus Bank', 'First Platypus Bank'], [null, 'US-Bankkonto']])(
    'names the bank account of a scheduled debit (bank name %s)', async (brand, label) => {
      actions.getClientInvoices.mockResolvedValue([{
        invoice_id: 'inv-1', invoice_number: 'INV-001', finalized_at: '2026-09-01', invoice_date: '2026-09-01', total: 1000, currencyCode: 'USD',
        credit_applied: 0, invoice_type: 'standard',
      }]);
      actions.getInvoiceAutopayContexts.mockResolvedValue({
        'inv-1': { scheduledFor: '2026-09-30', type: 'bank_account', brand, last4: '4321', status: 'scheduled' },
      });

      render(<InvoicesTab formatCurrency={(amount) => `$${amount}`} formatDate={(date) => String(date)} />);

      const notice = await screen.findByText(`Wird am 2026-09-30 von ${label} •••• 4321 abgebucht`);
      // Table cells clip on one line; without wrapping, the account name is cut off.
      expect(notice).toHaveClass('whitespace-normal');
      expectNoMissingKeys();
    },
  );

  it('marks an invoice whose bank debit is processing', async () => {
    actions.getClientInvoices.mockResolvedValue([{
      invoice_id: 'inv-1', invoice_number: 'INV-001', finalized_at: '2026-09-01', invoice_date: '2026-09-01', total: 1000, currencyCode: 'USD',
      credit_applied: 0, invoice_type: 'standard',
    }]);
    actions.getInvoiceAutopayContexts.mockResolvedValue({ 'inv-1': { scheduledFor: '2026-09-30', brand: null, last4: '4321', status: 'bank_processing' } });

    render(<InvoicesTab formatCurrency={(amount) => `$${amount}`} formatDate={(date) => String(date)} />);

    expect(await screen.findByText('Bankzahlung wird verarbeitet')).toBeInTheDocument();
    expectNoMissingKeys();
  });
});
