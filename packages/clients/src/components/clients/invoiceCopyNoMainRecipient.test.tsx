/* @vitest-environment jsdom */
import React, { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const actions = vi.hoisted(() => ({
  getInvoiceCopyRecipients: vi.fn(),
  saveInvoiceCopyRecipients: vi.fn(),
  listClientContactGroups: vi.fn(async () => ({ canManage: false, groups: [] })),
  getClientBillingProfileSettings: vi.fn(),
  getClientBillingProfileCardOnFile: vi.fn(async () => null),
  updateClientBillingProfileSettings: vi.fn(),
  getClientPaymentTerms: vi.fn(async () => []),
  getTenantDefaultPaymentTerms: vi.fn(async () => 'net_30'),
}));

vi.mock('@alga-psa/clients/actions', () => actions);
vi.mock('../../actions/clientBillingProfileActions', () => actions);
vi.mock('../../actions/invoiceCopyRecipientActions', () => actions);
vi.mock('../../lib/billingHelpers', () => ({
  getInvoiceTemplatesAsync: vi.fn(async () => []),
  getDefaultTemplateAsync: vi.fn(async () => null),
  getActiveTaxRegionsAsync: vi.fn(async () => []),
}));
vi.mock('react-hot-toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  const t = (key: string, options?: string | { defaultValue?: string }) =>
    (typeof options === 'string' ? options : options?.defaultValue) ?? key;
  return { useTranslation: () => ({ t }), useFormatters: () => ({}) };
});
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({ default: () => null }));
vi.mock('@alga-psa/ui/components/CurrencyPicker', () => ({ default: () => null }));
vi.mock('@alga-psa/ui/components/ContactPicker', () => ({
  ContactPicker: ({ id, contacts, value, onValueChange }: any) => (
    <select data-testid={id} value={value} onChange={(event) => onValueChange(event.target.value)}>
      <option value="" />
      {contacts.map((contact: any) => (
        <option key={contact.contact_name_id} value={contact.contact_name_id}>{contact.full_name}</option>
      ))}
    </select>
  ),
}));
vi.mock('../contacts/QuickAddContact', () => ({ default: () => null }));
vi.mock('./BillingProfileContacts', () => ({ default: () => null }));

import BillingConfigForm from './BillingConfigForm';
import ClientBillingProfileSettings from './ClientBillingProfileSettings';

const WARNING = 'These people only get copies. Choose a billing contact or enter a billing email, otherwise invoices cannot be emailed.';
const warning = () => screen.queryByText(WARNING);

const contact = (id: string, change: Record<string, unknown> = {}) => ({
  contact_name_id: id, client_id: 'client-1', full_name: id, email: `${id}@example.com`, is_inactive: false, ...change,
});
const contacts = [
  contact('ana'), contact('silent', { email: null }),
  contact('gone', { is_inactive: true }), contact('elsewhere', { client_id: 'client-2' }),
];
const listed = {
  recipientId: 'r1', kind: 'address', contactNameId: null, contactEmailAddress: null, name: null, email: 'copy@example.com', status: 'send',
};
const list = (change: Record<string, unknown> = {}) => ({
  recipients: [listed], candidates: [contacts[0], contacts[1]], hasOtherMainRecipient: false, ...change,
});

beforeEach(() => vi.clearAllMocks());
afterEach(cleanup);

describe('copies without a main recipient, in the client billing settings', () => {
  function Form({ loaded = list(), config = {} }: { loaded?: any; config?: Record<string, unknown> }) {
    const [values, setValues] = useState<any>({ payment_terms: '', billing_contact_id: '', billing_email: '', ...config });
    const [copies, setCopies] = useState(loaded);
    return (
      <BillingConfigForm
        billingConfig={values}
        handleSelectChange={(name) => (value) => setValues((current: any) => ({ ...current, [name]: value }))}
        clientId="client-1"
        contacts={contacts as any}
        copyRecipients={copies}
        onCopyRecipientsChange={(recipients) => setCopies({ ...copies, recipients })}
      />
    );
  }

  it('follows the billing email while it is typed', async () => {
    render(<Form />);
    expect(warning()).toBeTruthy();
    const email = document.getElementById('client-billing-email-input') as HTMLInputElement;
    await userEvent.type(email, 'ap@');
    expect(warning()).toBeTruthy();
    await userEvent.type(email, 'example.com');
    expect(warning()).toBeNull();
    await userEvent.clear(email);
    expect(warning()).toBeTruthy();
  });

  it('follows the billing contact, who has to be active, on this client and have an email', async () => {
    render(<Form />);
    const picker = screen.getByTestId('client-billing-contact-select');
    for (const [id, warned] of [['ana', false], ['silent', true], ['gone', true], ['elsewhere', true], ['ana', false], ['', true]] as const) {
      await userEvent.selectOptions(picker, id);
      expect(Boolean(warning()), id || 'nobody').toBe(warned);
    }
  });

  it('says nothing when a location has an email, or when nobody gets a copy', async () => {
    const view = render(<Form loaded={list({ hasOtherMainRecipient: true })} />);
    expect(warning()).toBeNull();
    view.unmount();
    render(<Form />);
    await userEvent.click(screen.getByRole('button', { name: 'Remove {{name}}' }));
    expect(warning()).toBeNull();
  });
});

describe('copies without a main recipient, on a billing profile', () => {
  const open = async (loaded: unknown, stored: Record<string, unknown> = {}) => {
    actions.getInvoiceCopyRecipients.mockResolvedValue(loaded);
    actions.getClientBillingProfileSettings.mockResolvedValue({
      stored: { no_invoice_copies: false, ...stored }, effective: {},
      clientValues: { terms: [], paymentTerms: null, preferredPaymentMethod: null, tenantDefaultPaymentTerms: 'net_30' },
    });
    actions.saveInvoiceCopyRecipients.mockResolvedValue([listed]);
    actions.updateClientBillingProfileSettings.mockResolvedValue({ success: true });
    render(<ClientBillingProfileSettings clientId="client-1" billingProfileId="p1" />);
    await screen.findByText('Do not send copies for this profile');
  };

  it('warns until a billing email is typed, and does not hold back the save', async () => {
    await open(list());
    expect(warning()).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    expect(actions.updateClientBillingProfileSettings).toHaveBeenCalled();
    await screen.findByText('Also send invoices to');
    await userEvent.type(document.getElementById('profile-setting-billing_email')!, 'ap@example.com');
    expect(warning()).toBeNull();
  });

  it.each([
    ['the invoice finds somebody else', list({ hasOtherMainRecipient: true }), {}],
    ['the profile has a billing email', list(), { billing_email: 'ap@example.com' }],
    ['the profile has no list of its own', list({ recipients: [] }), {}],
    ['the profile wants no copies', list(), { no_invoice_copies: true }],
  ] as Array<[string, unknown, Record<string, unknown>]>)('says nothing when %s', async (_name, loaded, stored) => {
    await open(loaded, stored);
    expect(warning()).toBeNull();
  });
});
