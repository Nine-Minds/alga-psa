/* @vitest-environment jsdom */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const actions = vi.hoisted(() => ({
  getClientBillingSetupBundle: vi.fn(),
  getInvoiceCopyRecipients: vi.fn(),
  saveInvoiceCopyRecipients: vi.fn(),
  getClientBillingProfileSettings: vi.fn(),
  getClientBillingProfileCardOnFile: vi.fn(),
  updateClientBillingProfileSettings: vi.fn(),
}));

vi.mock('@alga-psa/clients/actions', () => ({
  ...actions,
  getClientTaxRates: vi.fn(async () => []),
  addClientTaxRate: vi.fn(),
  updateDefaultClientTaxRate: vi.fn(),
}));
vi.mock('../../actions/clientBillingProfileActions', () => actions);
vi.mock('../../actions/invoiceCopyRecipientActions', () => actions);
vi.mock('../../lib/billingHelpers', () => ({ getTaxRatesAsync: vi.fn(async () => []), setClientTemplateAsync: vi.fn() }));
vi.mock('react-hot-toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useFormatters: () => ({}),
  useTranslation: () => ({
    t: (key: string, options?: string | { defaultValue?: string }) =>
      (typeof options === 'string' ? options : options?.defaultValue) ?? key,
  }),
}));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({ default: () => null }));
vi.mock('@alga-psa/ui/components/Tabs', () => {
  const Pass = ({ children }: { children?: React.ReactNode }) => <div>{children}</div>;
  return { Tabs: Pass, TabsContent: Pass, TabsList: Pass, TabsTrigger: Pass };
});
vi.mock('@alga-psa/auth/actions', () => ({ checkCurrentUserPermission: vi.fn(async () => true) }));
vi.mock('./BillingConfigForm', () => ({
  default: ({ copyRecipients, onCopyRecipientsChange }: any) => (
    <button type="button" data-testid="add-copy" onClick={() => onCopyRecipientsChange([
      ...(copyRecipients?.recipients ?? []),
      { recipientId: 'new', kind: 'address', email: 'new@example.com', name: null, status: 'send' },
    ])}>
      {copyRecipients ? `copies: ${copyRecipients.recipients.length}` : 'copies: loading'}
    </button>
  ),
}));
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

beforeEach(() => {
  vi.clearAllMocks();
  actions.getClientBillingSetupBundle.mockResolvedValue({
    taxRates: { ok: true, data: [] }, clientTaxRates: { ok: true, data: [] },
    invoiceCopyRecipients: { ok: true, data: { recipients: [stored], candidates: [] } },
  });
  actions.getInvoiceCopyRecipients.mockResolvedValue({ recipients: [stored], candidates: [] });
  actions.saveInvoiceCopyRecipients.mockImplementation(async () => [stored]);
  actions.getClientBillingProfileSettings.mockResolvedValue({
    stored: { no_invoice_copies: false }, effective: {},
    clientValues: { terms: [], paymentTerms: null, preferredPaymentMethod: null, tenantDefaultPaymentTerms: 'net_30' },
  });
  actions.updateClientBillingProfileSettings.mockResolvedValue({ ok: true });
  actions.getClientBillingProfileCardOnFile.mockResolvedValue(null);
});
afterEach(cleanup);

describe('saving the client\'s list with the billing settings', () => {
  const open = async (onSave: () => void) => {
    const view = render(<BillingConfiguration client={{ client_id: 'client-1' } as never} onSave={onSave} />);
    await screen.findByText('copies: 1');
    return view.container.querySelector('form')!;
  };

  it('leaves the list alone when nobody changed it', async () => {
    const { toast } = await import('react-hot-toast');
    const onSave = vi.fn();
    (await open(onSave)).requestSubmit();
    await waitFor(() => expect(toast.success).toHaveBeenCalled());
    expect(onSave).not.toHaveBeenCalled();
    expect(actions.saveInvoiceCopyRecipients).not.toHaveBeenCalled();
    expect(actions.getInvoiceCopyRecipients).not.toHaveBeenCalled();
  });

  it('sends a changed list with the client save and shows a refusal of that one call', async () => {
    const onSave = vi.fn().mockRejectedValue({ actionError: 'Refused by the server' });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const form = await open(onSave);
    await userEvent.click(screen.getByTestId('add-copy'));
    form.requestSubmit();
    await screen.findByText('Refused by the server');
    expect(onSave).toHaveBeenCalledExactlyOnceWith({}, {
      invoiceCopyRecipients: [{ email: 'a@example.com', name: null }, { email: 'new@example.com', name: null }],
    });
    expect(actions.saveInvoiceCopyRecipients).not.toHaveBeenCalled();
  });
});

describe('a billing profile\'s own list', () => {
  const open = () => render(<ClientBillingProfileSettings clientId="client-1" billingProfileId="p1" />);

  it.each(['returned', 'rejected'])('keeps settings usable when a card error is %s', async (failure) => {
    const { toast } = await import('react-hot-toast');
    const message = 'Could not load the saved card.';
    if (failure === 'returned') {
      actions.getClientBillingProfileCardOnFile.mockResolvedValue({ actionError: message });
    } else {
      actions.getClientBillingProfileCardOnFile.mockRejectedValue(new Error('Private database error'));
    }

    open();
    expect(await screen.findByLabelText('PO number')).toBeEnabled();
    expect(screen.getByText('Also send invoices to')).toBeInTheDocument();
    expect(screen.queryByText('No card on file')).not.toBeInTheDocument();
    expect(toast.error).toHaveBeenCalledExactlyOnceWith(message);
  });

  it('says when the client\'s list applies', async () => {
    actions.getInvoiceCopyRecipients.mockResolvedValue({ recipients: [], candidates: [] });
    open();
    expect(await screen.findByText(/Using the client's list/)).toBeTruthy();
  });

  it('saves other settings without sending a list nobody edited, so a stale one cannot block them', async () => {
    actions.saveInvoiceCopyRecipients.mockResolvedValue({ actionError: '"a@example.com" is already in the list.' });
    open();
    await userEvent.type(await screen.findByLabelText('PO number'), 'PO-7');
    await userEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(actions.updateClientBillingProfileSettings).toHaveBeenCalledWith(
      expect.objectContaining({ settings: expect.objectContaining({ po_number: 'PO-7' }) }),
    ));
    expect(actions.saveInvoiceCopyRecipients).not.toHaveBeenCalled();
  });

  it('saves an edited list first, and nothing else when it is refused', async () => {
    actions.saveInvoiceCopyRecipients.mockResolvedValue({ actionError: 'Refused by the server' });
    open();
    await userEvent.click(await screen.findByRole('button', { name: /^Remove/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(actions.saveInvoiceCopyRecipients).toHaveBeenCalledWith({
      clientId: 'client-1', billingProfileId: 'p1', recipients: [], noCopies: false,
    }));
    expect(actions.updateClientBillingProfileSettings).not.toHaveBeenCalled();
  });

  it('leaves the list out, without an error, for somebody who may not read billing', async () => {
    const { toast } = await import('react-hot-toast');
    actions.getInvoiceCopyRecipients.mockResolvedValue({ permissionError: 'Permission denied' });
    open();
    expect(await screen.findByLabelText('PO number')).toBeTruthy();
    expect(screen.queryByText('Also send invoices to')).toBeNull();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('stores "no copies" with an empty list, apart from inheriting', async () => {
    open();
    await userEvent.click(await screen.findByLabelText('Do not send copies for this profile'));
    expect(screen.queryByText('Also send invoices to')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(actions.updateClientBillingProfileSettings).toHaveBeenCalled());
    expect(actions.saveInvoiceCopyRecipients).toHaveBeenCalledWith({
      clientId: 'client-1', billingProfileId: 'p1', recipients: [], noCopies: true,
    });
  });
});
