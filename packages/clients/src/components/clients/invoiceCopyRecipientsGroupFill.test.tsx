/* @vitest-environment jsdom */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const actions = vi.hoisted(() => ({
  getClientBillingSetupBundle: vi.fn(),
  getInvoiceCopyRecipients: vi.fn(),
  saveInvoiceCopyRecipients: vi.fn(),
  listClientContactGroups: vi.fn(),
  getClientBillingProfileSettings: vi.fn(),
  getClientBillingProfileCardOnFile: vi.fn(async () => null),
  updateClientBillingProfileSettings: vi.fn(),
  getClientPaymentTerms: vi.fn(async () => []),
  getTenantDefaultPaymentTerms: vi.fn(async () => 'net_30'),
}));
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));

vi.mock('@alga-psa/clients/actions', () => ({
  ...actions,
  getClientTaxRates: vi.fn(async () => []),
  addClientTaxRate: vi.fn(),
  updateDefaultClientTaxRate: vi.fn(),
}));
vi.mock('../../actions/clientBillingProfileActions', () => actions);
vi.mock('../../actions/invoiceCopyRecipientActions', () => actions);
vi.mock('../../lib/billingHelpers', () => ({
  getClientBillingWritePermissions: vi.fn(async () => ({
    canUpdateBilling: true, canCreateCycle: false, canUpdateClient: false, canCreateTaxRate: false,
  })),
  getTaxRatesAsync: vi.fn(async () => []),
  setClientTemplateAsync: vi.fn(),
  getInvoiceTemplatesAsync: vi.fn(async () => []),
  getDefaultTemplateAsync: vi.fn(async () => null),
  getActiveTaxRegionsAsync: vi.fn(async () => []),
}));
vi.mock('react-hot-toast', () => ({ toast, default: toast }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useFormatters: () => ({}),
  useTranslation: () => ({
    t: (key: string, options?: string | { defaultValue?: string }) =>
      (typeof options === 'string' ? options : options?.defaultValue) ?? key,
  }),
}));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  default: ({ id, label, value, options, onValueChange }: any) => (
    <select id={id} aria-label={label} value={value ?? ''} onChange={(event) => onValueChange(event.target.value)}>
      <option value="" />
      {options.map((option: any) => <option key={option.value} value={option.value}>{option.value}</option>)}
    </select>
  ),
}));
vi.mock('@alga-psa/ui/components/CurrencyPicker', () => ({ default: () => null }));
vi.mock('@alga-psa/ui/components/ContactPicker', () => ({ ContactPicker: () => null }));
vi.mock('@alga-psa/ui/components/Tabs', () => {
  const Pass = ({ children }: { children?: React.ReactNode }) => <div>{children}</div>;
  return { Tabs: Pass, TabsContent: Pass, TabsList: Pass, TabsTrigger: Pass };
});
vi.mock('@alga-psa/auth/actions', () => ({ checkCurrentUserPermission: vi.fn(async () => true) }));
vi.mock('../contacts/QuickAddContact', () => ({ default: () => null }));
vi.mock('./BillingProfileContacts', () => ({ default: () => null }));
vi.mock('./ClientTaxRates', () => ({ default: () => null }));
vi.mock('./ClientZeroDollarInvoiceSettings', () => ({ default: () => null }));
vi.mock('./ClientDefaultTimeEntryServiceSettings', () => ({ default: () => null }));
vi.mock('./ClientCreditExpirationSettings', () => ({ default: () => null }));
vi.mock('./ClientCreditDrawdownSettings', () => ({ default: () => null }));
vi.mock('./ClientExternalCreditSettings', () => ({ default: () => null }));
vi.mock('./ClientPrepaidBalanceAlertSettings', () => ({ default: () => null }));
vi.mock('./ClientContractAssignment', () => ({ default: () => null }));
vi.mock('./ClientBillingProfiles', () => ({ default: () => null }));
vi.mock('./ClientBillingSchedule', () => ({ ClientBillingSchedule: () => null }));

import BillingConfiguration from './BillingConfiguration';
import ClientBillingProfileSettings from './ClientBillingProfileSettings';

const stored = {
  recipientId: 'r1', kind: 'address', contactNameId: null, contactEmailAddress: null, name: null, email: 'a@example.com', status: 'send',
};
const finance = {
  group_id: 'g-finance', name: 'Finance', description: null, boards: [],
  members: ['ana', 'bo'].map((id) => ({ contact_name_id: id, full_name: id, email: `${id}@example.com`, is_inactive: false })),
};
const filled = [
  { email: 'a@example.com', name: null },
  { contact_name_id: 'ana', contact_email_address: null },
  { contact_name_id: 'bo', contact_email_address: null },
];

const onSave = vi.fn();
const screens = [
  {
    name: 'the client billing settings',
    open: () => render(<BillingConfiguration client={{ client_id: 'client-1' } as never} onSave={onSave} />),
    submit: (container: HTMLElement) => container.querySelector('form')!.requestSubmit(),
    // The client list travels with the client save; a profile list has its own action.
    expectSaved: (recipients: unknown[]) => expect(onSave).toHaveBeenCalledWith({}, { invoiceCopyRecipients: recipients }),
    notSaved: () => expect(onSave).not.toHaveBeenCalled(),
  },
  {
    name: 'a billing profile',
    open: () => render(<ClientBillingProfileSettings clientId="client-1" billingProfileId="p1" />),
    submit: () => userEvent.click(screen.getByRole('button', { name: 'Save changes' })),
    expectSaved: (recipients: unknown[]) => expect(actions.saveInvoiceCopyRecipients)
      .toHaveBeenCalledWith({ clientId: 'client-1', billingProfileId: 'p1', recipients, noCopies: false }),
    notSaved: () => expect(actions.saveInvoiceCopyRecipients).not.toHaveBeenCalled(),
  },
];

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const list = { recipients: [stored], candidates: [] };
  actions.getClientBillingSetupBundle.mockResolvedValue({
    taxRates: { ok: true, data: [] }, clientTaxRates: { ok: true, data: [] }, invoiceCopyRecipients: { ok: true, data: list },
  });
  actions.getInvoiceCopyRecipients.mockResolvedValue(list);
  actions.saveInvoiceCopyRecipients.mockResolvedValue([stored]);
  actions.listClientContactGroups.mockResolvedValue({ canManage: false, groups: [finance] });
  actions.getClientBillingProfileSettings.mockResolvedValue({
    stored: { no_invoice_copies: false }, effective: {},
    clientValues: { terms: [], paymentTerms: null, preferredPaymentMethod: null, tenantDefaultPaymentTerms: 'net_30' },
  });
  actions.updateClientBillingProfileSettings.mockResolvedValue({ ok: true });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe.each(screens)('a contact group in $name', ({ open, submit, expectSaved, notSaved }) => {
  it('is saved as plain contact rows with the form', async () => {
    const { container } = open();
    await userEvent.click(await screen.findByRole('button', { name: 'Add group' }));
    await userEvent.selectOptions(screen.getByLabelText('Contact group'), 'g-finance');
    await userEvent.click(screen.getByRole('button', { name: 'Add to list' }));
    expect(screen.getByText('ana@example.com')).toBeTruthy();
    notSaved();
    await submit(container);
    await waitFor(() => expectSaved(filled));
    expect(actions.listClientContactGroups).toHaveBeenCalledWith('client-1');
  });

  it.each<[string, () => void]>([
    ['the client has none', () => actions.listClientContactGroups.mockResolvedValue({ canManage: true, groups: [] })],
    ['contacts may not be read', () => actions.listClientContactGroups.mockResolvedValue({ permissionError: 'Permission denied' })],
    ['the client is out of reach', () => actions.listClientContactGroups.mockResolvedValue({ actionError: 'Client not found' })],
    ['the read fails', () => actions.listClientContactGroups.mockRejectedValue(new Error('offline'))],
  ])('is not offered when %s, and the list still edits and saves', async (_name, arrange) => {
    arrange();
    const { container } = open();
    await userEvent.click(await screen.findByRole('button', { name: 'Add address' }));
    await waitFor(() => expect(actions.listClientContactGroups).toHaveBeenCalled());
    await userEvent.type(screen.getByLabelText('Email'), 'b@example.com');
    await userEvent.click(screen.getByRole('button', { name: 'Add to list' }));
    expect(screen.queryByRole('button', { name: 'Add group' })).toBeNull();
    await submit(container);
    await waitFor(() => expectSaved([{ email: 'a@example.com', name: null }, { email: 'b@example.com', name: null }]));
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('is not looked up for somebody who cannot see the list', async () => {
    actions.getClientBillingSetupBundle.mockResolvedValue({ taxRates: { ok: true, data: [] }, clientTaxRates: { ok: true, data: [] } });
    actions.getInvoiceCopyRecipients.mockResolvedValue({ permissionError: 'Permission denied' });
    open();
    await waitFor(() => expect(actions.getInvoiceCopyRecipients).toHaveBeenCalled());
    await waitFor(() => expect(document.querySelector('input')).not.toBeNull());
    expect(screen.queryByText('Also send invoices to')).toBeNull();
    expect(actions.listClientContactGroups).not.toHaveBeenCalled();
  });
});
