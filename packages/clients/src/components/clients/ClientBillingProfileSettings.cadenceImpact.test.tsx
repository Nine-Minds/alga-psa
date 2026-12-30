/* @vitest-environment jsdom */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const actions = vi.hoisted(() => ({
  getInvoiceCopyRecipients: vi.fn(),
  listClientContactGroups: vi.fn(async () => []),
  saveInvoiceCopyRecipients: vi.fn(),
  getClientBillingProfileSettings: vi.fn(),
  getClientBillingProfileCardOnFile: vi.fn(),
  previewClientBillingProfileCadenceChange: vi.fn(),
  updateClientBillingProfileSettings: vi.fn(),
}));

vi.mock('@alga-psa/clients/actions', () => actions);
vi.mock('../../actions/clientBillingProfileActions', () => actions);
vi.mock('../../actions/invoiceCopyRecipientActions', () => actions);
vi.mock('../../lib/billingHelpers', () => ({ getTaxRatesAsync: vi.fn(async () => []) }));
vi.mock('react-hot-toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  const t = (key: string, options?: string | Record<string, unknown>) => {
    if (typeof options !== 'object') return options ?? key;
    return String(options.defaultValue ?? key).replace(/{{(\w+)}}/g, (_match, name) => String(options[name]));
  };
  return {
    useTranslation: () => ({ t }),
    useFormatters: () => ({ formatNumber: (value: number) => value.toFixed(2) }),
  };
});
vi.mock('@alga-psa/ui/lib/i18n/useFormatYmd', () => ({ useFormatYmd: () => (day: string) => day }));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  default: ({ id, value, options, onValueChange }: any) => (
    <select data-testid={id} value={value ?? ''} onChange={(event) => onValueChange(event.target.value)}>
      {options.map((option: any) => <option key={option.value} value={option.value}>{option.label}</option>)}
    </select>
  ),
}));
vi.mock('./BillingProfileContacts', () => ({ default: () => null }));

import ClientBillingProfileSettings from './ClientBillingProfileSettings';

const impact = {
  linesAffected: 3, clientCadenceLineCount: 2, exampleLinePeriodCents: 90_000,
  shortFirstPeriod: { lineCount: 1, start: '2026-05-01', end: '2026-07-01' },
  previousBillingCycle: 'monthly', billingCycle: 'quarterly',
};

beforeEach(() => {
  vi.clearAllMocks();
  actions.getInvoiceCopyRecipients.mockResolvedValue({ recipients: [], candidates: [] });
  actions.getClientBillingProfileSettings.mockResolvedValue({
    stored: { billing_cycle: 'monthly', bills_separately: true, no_invoice_copies: false }, effective: {},
    clientValues: { terms: [], paymentTerms: null, preferredPaymentMethod: null, tenantDefaultPaymentTerms: 'net_30' },
  });
  actions.updateClientBillingProfileSettings.mockResolvedValue({ ok: true });
  actions.getClientBillingProfileCardOnFile.mockResolvedValue(null);
  actions.previewClientBillingProfileCadenceChange.mockResolvedValue(impact);
});
afterEach(cleanup);

const open = async () => {
  render(<ClientBillingProfileSettings clientId="client-1" billingProfileId="p1" />);
  await screen.findByLabelText('PO number');
};
const chooseCycle = async (cycle: string) => {
  const select = screen.getAllByRole('combobox').find((element) => element.querySelector('option[value="quarterly"]'))!;
  await userEvent.selectOptions(select, cycle);
};
const save = () => userEvent.click(screen.getByRole('button', { name: 'Save changes' }));

describe('changing the billing cycle of a profile', () => {
  it('shows what the change does to the price, and saves only after a confirmation', async () => {
    await open();
    await chooseCycle('quarterly');
    await save();

    const dialog = await screen.findByRole('dialog');
    expect(actions.previewClientBillingProfileCadenceChange).toHaveBeenCalledWith({
      clientId: 'client-1', billingProfileId: 'p1', settings: { billing_cycle: 'quarterly', bills_separately: true },
    });
    expect(dialog).toHaveTextContent('3 contract line(s) will change their billing cycle from monthly to quarterly.');
    expect(dialog).toHaveTextContent('2 of them charge a rate per period. Their rate does not scale');
    expect(dialog).toHaveTextContent('a 900.00 line will bill 900.00 every quarterly period');
    expect(dialog).toHaveTextContent('1 contract line(s) get a shorter first period at the full rate. The first one is 2026-05-01 – 2026-06-30.');
    expect(actions.updateClientBillingProfileSettings).not.toHaveBeenCalled();

    await userEvent.click(screen.getByRole('button', { name: 'Confirm & save' }));
    await waitFor(() => expect(actions.updateClientBillingProfileSettings).toHaveBeenCalledWith(
      expect.objectContaining({ settings: expect.objectContaining({ billing_cycle: 'quarterly' }) }),
    ));
  });

  it('saves nothing when the change is not confirmed', async () => {
    await open();
    await chooseCycle('quarterly');
    await save();
    await screen.findByRole('dialog');
    await userEvent.click(screen.getByRole('button', { name: /cancel/i }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(actions.updateClientBillingProfileSettings).not.toHaveBeenCalled();
  });

  it('leaves out the amount and the shorter period when there are none', async () => {
    actions.previewClientBillingProfileCadenceChange.mockResolvedValue({ ...impact, exampleLinePeriodCents: null, shortFirstPeriod: null });
    await open();
    await chooseCycle('quarterly');
    await save();
    const dialog = await screen.findByRole('dialog');
    expect(dialog).not.toHaveTextContent('For example');
    expect(dialog).not.toHaveTextContent('shorter first period');
  });

  it('asks nothing when no line is affected', async () => {
    actions.previewClientBillingProfileCadenceChange.mockResolvedValue(null);
    await open();
    await chooseCycle('quarterly');
    await save();
    await waitFor(() => expect(actions.updateClientBillingProfileSettings).toHaveBeenCalled());
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('asks nothing when another setting changes', async () => {
    await open();
    await userEvent.type(screen.getByLabelText('PO number'), 'PO-7');
    await save();
    await waitFor(() => expect(actions.updateClientBillingProfileSettings).toHaveBeenCalled());
    expect(actions.previewClientBillingProfileCadenceChange).not.toHaveBeenCalled();
  });

  it('saves nothing when the preview fails', async () => {
    const { toast } = await import('react-hot-toast');
    actions.previewClientBillingProfileCadenceChange.mockResolvedValue({ permissionError: 'Permission denied' });
    await open();
    await chooseCycle('quarterly');
    await save();
    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    expect(actions.updateClientBillingProfileSettings).not.toHaveBeenCalled();
  });
});
