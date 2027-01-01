/* @vitest-environment jsdom */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { IClient } from '@alga-psa/types';
import { toast } from 'react-hot-toast';

const actions = vi.hoisted(() => ({
  getClientBillingSetupBundle: vi.fn(),
  setClientTemplateAsync: vi.fn(),
  canUpdateBilling: false,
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
vi.mock('../../lib/billingHelpers', () => ({ getTaxRatesAsync: vi.fn(async () => []), setClientTemplateAsync: actions.setClientTemplateAsync }));
vi.mock('./useClientBillingWritePermissions', () => ({ useClientBillingWritePermissions: () => actions }));
vi.mock('react-hot-toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  const t = (key: string, options?: string | { defaultValue?: string; name?: string }) =>
    ((typeof options === 'string' ? options : options?.defaultValue) ?? key)
      .replace('{{name}}', typeof options === 'object' ? options.name ?? '' : '');
  return { useFormatters: () => ({}), useTranslation: () => ({ t }) };
});
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  default: ({ label, value, placeholder, allowClear, disabled, options, onValueChange }: any) => (
    <select aria-label={label} value={value ?? ''} disabled={disabled} onChange={(event) => onValueChange(event.target.value)}>
      {(allowClear || !value) && !options.some((option: { value: string }) => option.value === '') && (
        <option value="">{value ? 'Clear selection' : placeholder}</option>
      )}
      {options.map((option: { value: string; label: React.ReactNode }) => (
        <option key={option.value} value={option.value}>
          {typeof option.label === 'string' ? option.label : option.value}
        </option>
      ))}
    </select>
  ),
}));
vi.mock('@alga-psa/ui/components/CurrencyPicker', () => ({ default: () => null }));
vi.mock('@alga-psa/ui/components/ContactPicker', () => ({ ContactPicker: () => null }));
vi.mock('../contacts/QuickAddContact', () => ({ default: () => null }));
vi.mock('@alga-psa/ui/components/Tabs', () => {
  const Pass = ({ children }: { children?: React.ReactNode }) => <div>{children}</div>;
  return { Tabs: Pass, TabsContent: Pass, TabsList: Pass, TabsTrigger: Pass };
});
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
  actions.canUpdateBilling = true;
  actions.setClientTemplateAsync.mockReset();
  actions.setClientTemplateAsync.mockResolvedValue(undefined);
  actions.getClientBillingSetupBundle.mockResolvedValue({
    taxRates: { ok: true, data: [] }, clientTaxRates: { ok: true, data: [] },
    invoiceCopyRecipients: { ok: true, data: { recipients: [stored], candidates: [] } },
    invoiceTemplates: { ok: true, data: [
      { template_id: 'template-a', name: 'Template A' },
      { template_id: 'template-b', name: 'Template B' },
    ] },
    defaultInvoiceTemplate: { ok: true, data: { template_id: 'template-a', name: 'Template A' } },
    tenantDefaultPaymentTerms: { ok: true, data: 'net_30' },
    taxRegions: { ok: true, data: [] },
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

const templateSelect = () => screen.getByRole('combobox', { name: 'Invoice template' });
const chooseTemplate = (templateId: string) => userEvent.selectOptions(templateSelect(), templateId);
const changeDelivery = () =>
  userEvent.selectOptions(screen.getByRole('combobox', { name: 'Invoice delivery method' }), 'email');
const submitBilling = () => userEvent.click(screen.getByRole('button', { name: 'Save billing configuration' }));
const expectSuccess = (count = 1) =>
  waitFor(() => expect(toast.success).toHaveBeenCalledTimes(count));

const client = { client_id: 'client-1', payment_terms: 'Legacy free text' } as IClient;

async function openBilling(onSave: (update: Partial<IClient>) => void, record = client) {
  const view = render(<BillingConfiguration client={record} onSave={onSave} />);
  await screen.findByText('a@example.com');
  return view;
}

function templateFixture(startingTemplate: string | null = 'template-a') {
  actions.canUpdateBilling = true;
  let savedTemplate = startingTemplate;
  actions.setClientTemplateAsync.mockImplementation(async (_clientId, templateId) => {
    savedTemplate = templateId;
  });
  // Match the client read model's optional value for an unset assignment.
  return {
    readClient: () => ({ ...client, invoice_template_id: savedTemplate ?? undefined }),
    savedTemplate: () => savedTemplate,
  };
}

describe('saving the client billing configuration', () => {
  it('saves and reloads a template for a billing-only editor', async () => {
    const fixture = templateFixture();
    const generalWriter = vi.fn(async () => { throw new Error('client:update permission required'); });
    const view = await openBilling(generalWriter, fixture.readClient());

    await chooseTemplate('template-b');
    await submitBilling();

    expect(actions.setClientTemplateAsync).toHaveBeenCalledExactlyOnceWith('client-1', 'template-b');
    expect(generalWriter).not.toHaveBeenCalled();
    await expectSuccess();
    expect(toast.error).not.toHaveBeenCalled();
    view.unmount();
    await openBilling(generalWriter, fixture.readClient());
    expect(templateSelect()).toHaveValue('template-b');
  });

  it('persists A to B to A across saves and a reload', async () => {
    const fixture = templateFixture();
    const generalWriter = vi.fn();
    const staleClient = fixture.readClient();
    const view = await openBilling(generalWriter, staleClient);

    await chooseTemplate('template-b');
    await submitBilling();
    await expectSuccess();
    view.rerender(<BillingConfiguration client={{ ...staleClient }} onSave={generalWriter} />);
    expect(templateSelect()).toHaveValue('template-b');
    await chooseTemplate('template-a');
    await submitBilling();
    await expectSuccess(2);

    expect(actions.setClientTemplateAsync.mock.calls).toEqual([
      ['client-1', 'template-b'],
      ['client-1', 'template-a'],
    ]);
    view.unmount();
    await openBilling(generalWriter, fixture.readClient());
    expect(templateSelect()).toHaveValue('template-a');
  });

  it('clears an explicit assignment even when it matches the tenant default', async () => {
    const fixture = templateFixture();
    const generalWriter = vi.fn();
    const view = await openBilling(generalWriter, fixture.readClient());
    await chooseTemplate('');
    await submitBilling();

    expect(actions.setClientTemplateAsync).toHaveBeenCalledExactlyOnceWith('client-1', null);
    await expectSuccess();
    expect(fixture.savedTemplate()).toBeNull();
    expect(generalWriter).not.toHaveBeenCalled();
    view.unmount();
    await openBilling(generalWriter, fixture.readClient());
    expect(templateSelect()).toHaveValue('');
    expect(screen.getByRole('option', { name: 'Using default template: Template A' })).toHaveProperty('selected', true);
    await submitBilling();
    await expectSuccess(2);
    expect(actions.setClientTemplateAsync).toHaveBeenCalledTimes(1);
    expect(generalWriter).not.toHaveBeenCalled();
  });

  it('T010 gates template assignment and displays a denial on save', async () => {
    actions.canUpdateBilling = false;
    const generalWriter = vi.fn();
    const view = await openBilling(generalWriter);
    expect(templateSelect()).toBeDisabled();
    view.unmount();

    actions.canUpdateBilling = true;
    actions.setClientTemplateAsync.mockResolvedValueOnce({ permissionError: 'Template permission was revoked.' });
    await openBilling(generalWriter);
    await changeDelivery();
    await chooseTemplate('template-b');
    await submitBilling();
    expect(await screen.findByText('Template permission was revoked.')).toBeVisible();
    expect(actions.setClientTemplateAsync).toHaveBeenCalledExactlyOnceWith('client-1', 'template-b');
    expect(toast.success).not.toHaveBeenCalled();
    expect(generalWriter).not.toHaveBeenCalled();
  });

  it('retries a failed template write without recording it as persisted', async () => {
    const fixture = templateFixture();
    actions.setClientTemplateAsync.mockResolvedValueOnce({ actionError: 'Template temporarily unavailable.' });
    const generalWriter = vi.fn();
    await openBilling(generalWriter, fixture.readClient());
    await chooseTemplate('template-b');
    await submitBilling();
    expect(await screen.findByText('Template temporarily unavailable.')).toBeVisible();
    expect(fixture.savedTemplate()).toBe('template-a');
    expect(toast.success).not.toHaveBeenCalled();

    await userEvent.click(screen.getByText('Close', { selector: 'button' }));
    await submitBilling();
    await expectSuccess();
    expect(actions.setClientTemplateAsync.mock.calls).toEqual([
      ['client-1', 'template-b'],
      ['client-1', 'template-b'],
    ]);
    expect(fixture.savedTemplate()).toBe('template-b');
    expect(generalWriter).not.toHaveBeenCalled();
  });

  it('saves genuine general edits and leaves the unchanged recipients list alone', async () => {
    const onSave = vi.fn();
    await openBilling(onSave);
    await changeDelivery();
    await submitBilling();
    await expectSuccess();
    expect(onSave).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ invoice_delivery_method: 'email' }));
    expect(actions.setClientTemplateAsync).not.toHaveBeenCalled();
    expect(actions.saveInvoiceCopyRecipients).not.toHaveBeenCalled();
    expect(actions.getInvoiceCopyRecipients).not.toHaveBeenCalled();
  });

  it('saves recipients and general edits together and retries only a failed template write', async () => {
    const fixture = templateFixture();
    actions.setClientTemplateAsync.mockResolvedValueOnce({ permissionError: 'Template permission was revoked.' });
    const onSave = vi.fn();
    await openBilling(onSave, fixture.readClient());
    await userEvent.click(screen.getByRole('button', { name: 'Remove a@example.com' }));
    await chooseTemplate('template-b');
    await changeDelivery();
    await submitBilling();
    expect(await screen.findByText('Template permission was revoked.')).toBeVisible();
    expect(onSave).toHaveBeenCalledExactlyOnceWith({ invoice_delivery_method: 'email' }, { invoiceCopyRecipients: [] });
    expect(onSave).toHaveBeenCalledBefore(actions.setClientTemplateAsync);
    expect(fixture.savedTemplate()).toBe('template-a');
    expect(toast.success).not.toHaveBeenCalled();

    await userEvent.click(screen.getByText('Close', { selector: 'button' }));
    await submitBilling();
    await expectSuccess();
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(actions.setClientTemplateAsync).toHaveBeenCalledTimes(2);
    expect(fixture.savedTemplate()).toBe('template-b');
    expect(actions.saveInvoiceCopyRecipients).not.toHaveBeenCalled();
  });

  it('submits neither writer when nothing changed', async () => {
    const onSave = vi.fn();
    await openBilling(onSave);
    await submitBilling();
    await expectSuccess();
    expect(onSave).not.toHaveBeenCalled();
    expect(actions.setClientTemplateAsync).not.toHaveBeenCalled();
    expect(actions.saveInvoiceCopyRecipients).not.toHaveBeenCalled();
  });

  it('resets the template and general draft when the target client changes', async () => {
    const fixture = templateFixture();
    const onSave = vi.fn();
    const view = await openBilling(onSave, fixture.readClient());
    await chooseTemplate('template-b');
    await submitBilling();
    await expectSuccess();
    await changeDelivery();

    view.rerender(<BillingConfiguration client={{ ...client, client_id: 'client-2', invoice_template_id: 'template-a' }} onSave={onSave} />);
    await screen.findByText('a@example.com');
    expect(templateSelect()).toHaveValue('template-a');
    await chooseTemplate('template-b');
    await submitBilling();
    await expectSuccess(2);

    expect(actions.setClientTemplateAsync.mock.calls).toEqual([
      ['client-1', 'template-b'],
      ['client-2', 'template-b'],
    ]);
    expect(onSave).not.toHaveBeenCalled();
  });

  it('saves nothing else when the recipient write is refused', async () => {
    const fixture = templateFixture();
    const onSave = vi.fn().mockRejectedValueOnce({ actionError: 'Refused by the server' });
    await openBilling(onSave, fixture.readClient());
    await userEvent.click(screen.getByRole('button', { name: 'Remove a@example.com' }));
    await chooseTemplate('template-b');
    await changeDelivery();
    await submitBilling();
    await screen.findByText('Refused by the server');
    expect(toast.success).not.toHaveBeenCalled();
    expect(actions.setClientTemplateAsync).not.toHaveBeenCalled();
    expect(onSave).toHaveBeenCalledExactlyOnceWith({ invoice_delivery_method: 'email' }, { invoiceCopyRecipients: [] });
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
