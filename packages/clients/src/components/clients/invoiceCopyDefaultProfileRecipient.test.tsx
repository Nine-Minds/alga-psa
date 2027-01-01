/* @vitest-environment jsdom */
import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const actions = vi.hoisted(() => ({
  getClientBillingSetupBundle: vi.fn(),
  getInvoiceCopyRecipients: vi.fn(),
  saveInvoiceCopyRecipients: vi.fn(),
  listClientContactGroups: vi.fn(async () => ({ canManage: false, groups: [] })),
  getClientBillingProfiles: vi.fn(),
  setDefaultClientBillingProfile: vi.fn(async () => ({ success: true })),
  getClientBillingProfileSettings: vi.fn(),
  getClientBillingProfileCardOnFile: vi.fn(async () => null),
  updateClientBillingProfileSettings: vi.fn(async () => ({ success: true })),
  getClientPaymentTerms: vi.fn(async () => []),
  getTenantDefaultPaymentTerms: vi.fn(async () => 'net_30'),
}));

vi.mock('@alga-psa/clients/actions', () => ({
  ...actions,
  getClientTaxRates: vi.fn(async () => []),
  addClientTaxRate: vi.fn(),
  updateDefaultClientTaxRate: vi.fn(),
}));
vi.mock('../../actions/clientBillingProfileActions', () => ({
  ...actions,
  archiveClientBillingProfile: vi.fn(),
  createClientBillingProfile: vi.fn(),
  deleteClientBillingProfile: vi.fn(),
  renameClientBillingProfile: vi.fn(),
  unarchiveClientBillingProfile: vi.fn(),
}));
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
vi.mock('react-hot-toast', () => {
  const toast = { success: vi.fn(), error: vi.fn() };
  return { toast, default: toast };
});
vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  const t = (key: string, options?: string | { defaultValue?: string }) =>
    (typeof options === 'string' ? options : options?.defaultValue) ?? key;
  return { useTranslation: () => ({ t }), useFormatters: () => ({}) };
});
vi.mock('@alga-psa/ui/hooks/useFeatureFlag', () => ({ useFeatureFlag: () => ({ enabled: false }) }));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({ default: () => null }));
vi.mock('@alga-psa/ui/components/CurrencyPicker', () => ({ default: () => null }));
vi.mock('@alga-psa/ui/components/ContactPicker', () => ({ ContactPicker: () => null }));
vi.mock('@alga-psa/ui/components/Tabs', () => {
  const Pass = ({ children }: { children?: React.ReactNode }) => <div>{children}</div>;
  return { Tabs: Pass, TabsContent: Pass, TabsList: Pass, TabsTrigger: Pass };
});
vi.mock('@alga-psa/auth/actions', () => ({ checkCurrentUserPermission: vi.fn(async () => true) }));
vi.mock('../contacts/QuickAddContact', () => ({ default: () => null }));
vi.mock('./BillingProfileContacts', () => ({ default: () => null }));
vi.mock('./ClientAutopaySettings', () => ({ ClientAutopaySettings: () => null }));
vi.mock('./AlgaPayBillingProfileAutopay', () => ({ AlgaPayBillingProfileAutopay: () => null }));
vi.mock('./MergeClientsDialog', () => ({ default: () => null }));
vi.mock('./ClientTaxRates', () => ({ default: () => null }));
vi.mock('./ClientZeroDollarInvoiceSettings', () => ({ default: () => null }));
vi.mock('./ClientDefaultTimeEntryServiceSettings', () => ({ default: () => null }));
vi.mock('./ClientCreditExpirationSettings', () => ({ default: () => null }));
vi.mock('./ClientCreditDrawdownSettings', () => ({ default: () => null }));
vi.mock('./ClientExternalCreditSettings', () => ({ default: () => null }));
vi.mock('./ClientPrepaidBalanceAlertSettings', () => ({ default: () => null }));
vi.mock('./ClientContractAssignment', () => ({ default: () => null }));
vi.mock('./ClientBillingSchedule', () => ({
  ClientBillingSchedule: ({ profilesVersion }: { profilesVersion?: number }) => (
    <div data-testid="schedule-profiles-version">{profilesVersion}</div>
  ),
}));

import BillingConfiguration from './BillingConfiguration';

const WARNING = /These people only get copies/;
const row = (email: string) => ({
  recipientId: email, kind: 'address', contactNameId: null, contactEmailAddress: null, name: null, email, status: 'send',
});
const profiles = [
  { billing_profile_id: 'main', client_id: 'client-1', name: 'Main', is_default: true, is_active: true },
  { billing_profile_id: 'north', client_id: 'client-1', name: 'North', is_default: false, is_active: true },
];
// What the server answers for the client's list; a profile's own list stays empty.
let clientAnswer: boolean;
const list = (recipients: unknown[], hasOtherMainRecipient: boolean) => ({ recipients, candidates: [], hasOtherMainRecipient });

const open = async () => {
  actions.getClientBillingSetupBundle.mockResolvedValue({
    taxRates: { ok: true, data: [] }, clientTaxRates: { ok: true, data: [] }, billingProfiles: { ok: true, data: profiles },
    invoiceCopyRecipients: { ok: true, data: list([row('a@example.com')], clientAnswer) },
  });
  render(<BillingConfiguration client={{ client_id: 'client-1' } as never} onSave={vi.fn()} />);
  await screen.findByText('a@example.com');
};
const click = (id: string) => userEvent.click(document.getElementById(id)!);

beforeEach(() => {
  vi.clearAllMocks();
  clientAnswer = false;
  actions.getClientBillingProfiles.mockResolvedValue(profiles);
  actions.getInvoiceCopyRecipients.mockImplementation(async ({ billingProfileId }: { billingProfileId?: string }) =>
    billingProfileId ? list([], false) : list([row('a@example.com')], clientAnswer));
  actions.getClientBillingProfileSettings.mockResolvedValue({
    stored: { no_invoice_copies: false }, effective: {},
    clientValues: { terms: [], paymentTerms: null, preferredPaymentMethod: null, tenantDefaultPaymentTerms: 'net_30' },
  });
});
afterEach(cleanup);

it('does not warn for a client whose default billing profile has the recipient', async () => {
  clientAnswer = true;
  await open();
  expect(screen.queryByText(WARNING)).toBeNull();
});

it('drops the warning once the default profile is saved with a billing email, and keeps unsaved copies', async () => {
  await open();
  expect(screen.getByText(WARNING)).toBeTruthy();
  await click('client-invoice-copies-add-address');
  await userEvent.type(screen.getByLabelText('Email'), 'unsaved@example.com');
  await userEvent.click(screen.getByRole('button', { name: 'Add to list' }));

  await click('settings-billing-profile-main');
  await waitFor(() => expect(document.getElementById('profile-setting-billing_email')).not.toBeNull());
  await userEvent.type(document.getElementById('profile-setting-billing_email')!, 'ap@example.com');
  clientAnswer = true;
  await click('save-billing-profile-settings');

  await waitFor(() => expect(screen.queryByText(WARNING)).toBeNull());
  expect(screen.getByText('unsaved@example.com')).toBeTruthy();
  // The billing schedule beside the profiles states what it applies to, so it reads them again.
  expect(screen.getByTestId('schedule-profiles-version').textContent).toBe('1');
});

it('looks again when another profile becomes the default', async () => {
  clientAnswer = true;
  await open();
  clientAnswer = false;
  await click('default-billing-profile-north');
  expect(await screen.findByText(WARNING)).toBeTruthy();
  expect(screen.getByTestId('schedule-profiles-version').textContent).toBe('1');
});
