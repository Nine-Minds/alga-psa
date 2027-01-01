/* @vitest-environment jsdom */

/**
 * What the Billing tab sends when it saves, and what a user without billing:update can change.
 *
 * Real BillingConfiguration and BillingConfigForm; the data layer, the pickers and the other settings
 * sections are replaced.
 */

import React from 'react';
import type { ClientBillingConfigurationPatch } from '../../lib/clientBillingConfigurationFields';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';

const mocks = vi.hoisted(() => ({
  canUpdateBilling: true,
  canUpdateClient: true,
  copyRecipients: null as any,
  sectionReadOnly: {} as Record<string, boolean | undefined>,
}));

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('react-hot-toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

vi.mock('@alga-psa/clients/actions', () => ({
  getClientBillingSetupBundle: vi.fn().mockResolvedValue({
    taxRates: { ok: true, data: [] },
    clientTaxRates: { ok: true, data: [] },
  }),
  getClientTaxRates: vi.fn().mockResolvedValue([]),
  getInvoiceCopyRecipients: vi.fn(async () => mocks.copyRecipients),
  addClientTaxRate: vi.fn(),
  updateDefaultClientTaxRate: vi.fn(),
}));
vi.mock('./loadInvoiceCopyGroups', () => ({ loadInvoiceCopyGroups: vi.fn().mockResolvedValue([]) }));
vi.mock('../../lib/billingHelpers', () => ({
  getClientBillingWritePermissions: vi.fn(async () => ({ canUpdateBilling: mocks.canUpdateBilling, canUpdateClient: mocks.canUpdateClient })),
  getTaxRatesAsync: vi.fn().mockResolvedValue([]),
  getInvoiceTemplatesAsync: vi.fn().mockResolvedValue([{ template_id: 'template-1', name: 'Template 1' }]),
  getDefaultTemplateAsync: vi.fn().mockResolvedValue(null),
  getActiveTaxRegionsAsync: vi.fn().mockResolvedValue([{ region_code: 'US-NY', region_name: 'New York' }]),
}));
vi.mock('../../actions/clientBillingProfileActions', () => ({
  getClientPaymentTerms: vi.fn().mockResolvedValue([]),
  getTenantDefaultPaymentTerms: vi.fn().mockResolvedValue('net_30'),
}));

vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  const t = (key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? key;
  return { useTranslation: () => ({ t }) };
});
vi.mock('@alga-psa/ui/components/Tabs', () => ({
  Tabs: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  TabsContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  TabsList: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  TabsTrigger: ({ children }: { children: React.ReactNode }) => <button type="button">{children}</button>,
}));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  default: ({ id, label, value, onValueChange, options, disabled }: any) => (
    <select
      id={id}
      aria-label={label}
      value={value ?? ''}
      disabled={disabled}
      onChange={(event) => onValueChange(event.target.value)}
    >
      <option value="">-</option>
      {options.filter((option: any) => option.value !== '').map((option: any) => (
        <option key={option.value} value={option.value}>{option.value}</option>
      ))}
    </select>
  ),
}));
vi.mock('@alga-psa/ui/components/CurrencyPicker', () => ({
  default: ({ disabled }: { disabled?: boolean }) => <button id="test-currency-picker" type="button" disabled={disabled}>Currency</button>,
}));
vi.mock('@alga-psa/ui/components/ContactPicker', () => ({
  ContactPicker: ({ id, value, disabled, onValueChange }: any) => (
    <button type="button" id={id} disabled={disabled} data-value={value} onClick={() => onValueChange('')}>
      clear contact
    </button>
  ),
}));
vi.mock('../contacts/QuickAddContact', () => ({ default: () => null }));

vi.mock('./ClientTaxRates', () => ({ default: () => null }));
vi.mock('./ClientZeroDollarInvoiceSettings', () => ({ default: () => null }));
vi.mock('./ClientDefaultTimeEntryServiceSettings', () => ({ default: () => null }));
vi.mock('./ClientCreditExpirationSettings', () => ({ default: () => null }));
vi.mock('./ClientCreditDrawdownSettings', () => ({ default: () => null }));
vi.mock('./ClientExternalCreditSettings', () => ({ default: () => null }));
vi.mock('./ClientPrepaidBalanceAlertSettings', () => ({ default: () => null }));
vi.mock('./ClientContractAssignment', () => ({ default: () => null }));
vi.mock('./ClientBillingProfiles', () => ({
  default: ({ readOnly }: { readOnly?: boolean }) => { mocks.sectionReadOnly.profiles = readOnly; return null; },
}));
vi.mock('./ClientBillingSchedule', () => ({
  ClientBillingSchedule: ({ readOnly }: { readOnly?: boolean }) => { mocks.sectionReadOnly.schedule = readOnly; return null; },
}));

import BillingConfiguration from './BillingConfiguration';

const element = <T extends HTMLElement = HTMLInputElement>(id: string) => document.getElementById(id) as T;
const email = () => element('client-billing-email-input');

const client = {
  client_id: 'client-1',
  client_name: 'Acme Corp',
  payment_terms: '45 days, by arrangement',
  auto_invoice: null,
  invoice_template_id: null,
  billing_contact_id: null,
  billing_email: 'ap@acme.example',
  region_code: null,
};

async function renderTab(overrides: Record<string, unknown> = {}, onSave = vi.fn(async (patch: ClientBillingConfigurationPatch) => patch)) {
  render(<BillingConfiguration client={{ ...client, ...overrides } as any} onSave={onSave} />);
  await waitFor(() => expect(email()).toBeTruthy());
  await waitFor(() => expect(mocks.sectionReadOnly.schedule).toBe(!mocks.canUpdateBilling));
  return onSave;
}
const save = () => fireEvent.click(element('save-billing-config-btn'));

describe('BillingConfiguration save', () => {
  beforeEach(() => {
    mocks.canUpdateBilling = true;
    mocks.canUpdateClient = true;
    mocks.copyRecipients = { recipients: [], candidates: [], hasOtherMainRecipient: false };
    mocks.sectionReadOnly = {};
  });
  afterEach(cleanup);

  it('sends only the edited field, not a legacy payment term or an unset auto_invoice', async () => {
    const onSave = await renderTab();
    fireEvent.change(email(), { target: { value: 'new@acme.example' } });
    save();
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    expect(onSave.mock.calls[0]).toEqual([{ billing_email: 'new@acme.example' }]);
  });

  it('sends the empty value when a field is cleared', async () => {
    const onSave = await renderTab();
    fireEvent.change(email(), { target: { value: '' } });
    save();
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    expect(onSave.mock.calls[0]).toEqual([{ billing_email: '' }]);
  });

  it('sends nothing for an unchanged form', async () => {
    const onSave = await renderTab({ invoice_template_id: 'template-1' });
    save();
    await waitFor(() => expect(element('save-billing-config-btn').disabled).toBe(false));
    expect(onSave).not.toHaveBeenCalled();
  });

  it('sends changed copy recipients together with the client fields, in one call', async () => {
    mocks.copyRecipients = {
      recipients: [{ recipientId: 'r1', kind: 'address', contactNameId: null, contactEmailAddress: null, name: null, email: 'copy@acme.example', status: 'send' }],
      candidates: [],
      hasOtherMainRecipient: true,
    };
    const onSave = await renderTab();
    await waitFor(() => expect(element('client-invoice-copies-remove-0')).toBeTruthy());
    fireEvent.click(element('client-invoice-copies-remove-0'));
    fireEvent.change(email(), { target: { value: 'new@acme.example' } });
    save();
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    expect(onSave.mock.calls[0]).toEqual([{ billing_email: 'new@acme.example' }, { invoiceCopyRecipients: [] }]);
  });

  it('locks editable fields while a save is in flight and unlocks them after commit', async () => {
    let finishSave!: (patch: ClientBillingConfigurationPatch) => void;
    const pending = new Promise<ClientBillingConfigurationPatch>((resolve) => { finishSave = resolve; });
    const onSave = await renderTab({}, vi.fn((_patch: ClientBillingConfigurationPatch) => pending));
    const controls = ['client-invoice-template-select', 'test-currency-picker', 'client-tax-region-select'];
    await waitFor(() => {
      for (const id of controls) expect(element(id).disabled, id).toBe(false);
    });
    fireEvent.change(email(), { target: { value: 'new@acme.example' } });
    save();
    expect(onSave).toHaveBeenCalledOnce();
    for (const id of controls) expect(element(id).disabled, id).toBe(true);

    await act(async () => { finishSave({ billing_email: 'new@acme.example' }); });
    for (const id of controls) expect(element(id).disabled, id).toBe(false);
    expect(email().value).toBe('new@acme.example');
  });

  it('keeps tax region and currency read-only for a billing-only editor', async () => {
    mocks.canUpdateClient = false;
    await renderTab();
    expect(element('client-tax-region-select').disabled).toBe(true);
    expect(element('test-currency-picker').disabled).toBe(true);
    expect(email().disabled).toBe(false);
  });

  it('shows billing fields read-only without billing:update, and still saves the tax region', async () => {
    mocks.canUpdateBilling = false;
    mocks.copyRecipients = {
      recipients: [{ recipientId: 'r1', kind: 'address', contactNameId: null, contactEmailAddress: null, name: null, email: 'copy@acme.example', status: 'send' }],
      candidates: [],
      hasOtherMainRecipient: true,
    };
    const onSave = await renderTab();
    await waitFor(() => expect(element('client-invoice-copies-remove-0')).toBeTruthy());

    for (const id of ['client-billing-email-input', 'client-billing-contact-select', 'client-invoice-template-select', 'client-payment-terms-select', 'client-invoice-copies-remove-0']) {
      expect(element(id).disabled, id).toBe(true);
    }
    expect(element('client-invoice-copies-add-address')).toBeNull();
    expect(mocks.sectionReadOnly).toEqual({ schedule: true, profiles: true });

    await waitFor(() => expect(element<HTMLSelectElement>('client-tax-region-select').disabled).toBe(false));
    fireEvent.change(element('client-tax-region-select'), { target: { value: 'US-NY' } });
    save();
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    expect(onSave.mock.calls[0]).toEqual([{ region_code: 'US-NY' }]);
  });
});
