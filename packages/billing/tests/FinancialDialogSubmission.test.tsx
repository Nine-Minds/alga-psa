/** @vitest-environment jsdom */

import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { formatCurrencyFromMinorUnits } from '@alga-psa/core';
import AddCreditButton from '../src/components/credits/AddCreditButton';
import EditCreditExpirationDialog from '../src/components/credits/EditCreditExpirationDialog';
import ExpireCreditDialog from '../src/components/credits/ExpireCreditDialog';
import TransferCreditDialog from '../src/components/credits/TransferCreditDialog';
import QuickInvoiceTicketDialog from '../src/components/ticket/QuickInvoiceTicketDialog';
import type { CreditRow } from '../src/components/credits/CreditsTable';

const actions = vi.hoisted(() => ({
  updateCreditExpirationDate: vi.fn(),
  expireCredit: vi.fn(),
  grantCredit: vi.fn(),
  transferCreditToClient: vi.fn(),
  getClientByIdForBilling: vi.fn(),
  getTicketBillableItems: vi.fn(),
  getTicketInvoices: vi.fn().mockResolvedValue([]),
  generateTicketInvoice: vi.fn(),
}));
vi.mock('@alga-psa/billing/actions/creditActions', () => actions);
vi.mock('../src/components/credits/actions', () => actions);
vi.mock('../src/actions/billingClientsActions', () => actions);
vi.mock('../src/actions/ticketInvoiceActions', () => actions);
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({
    t: (key: string, options: any) => key === 'msp/credits:errors.credit.refundNoExpiration'
      ? 'Guthaben aus Erstattungen verfällt nicht'
      : key === 'msp/credits:errors.credit.transferExpired'
      ? 'Abgelaufenes Guthaben kann nicht übertragen werden.'
      : typeof options === 'string' ? options : options?.defaultValue ?? key,
    i18n: { language: 'de-DE' },
  }),
  useFormatters: () => ({ formatCurrency: String }),
}));
vi.mock('@alga-psa/ui/components/Dialog', () => ({
  Dialog: ({ isOpen, children, footer, onClose }: any) => isOpen && (
    <><button onClick={onClose}>Dismiss</button>{children}{footer}</>
  ),
}));
vi.mock('@alga-psa/ui/components/ActionSurface', () => ({
  ActionTrigger: ({ label, onClick }: any) => <button onClick={onClick}>{label}</button>,
}));
vi.mock('@alga-psa/ui/components/CreateButton', () => ({
  CreateButton: ({ label, onClick }: any) => <button onClick={onClick}>{label}</button>,
}));
vi.mock('@alga-psa/ui/components/ClientPicker', () => ({
  ClientPicker: ({ onSelect }: any) => <button type="button" onClick={() => onSelect('client')}>Choose</button>,
}));
vi.mock('@alga-psa/ui/components/CurrencyInput', () => ({
  CurrencyInput: ({ value, onChange, currencyCode }: any) =>
    <input aria-label={currencyCode} value={value ?? ''} onChange={e => onChange(Number(e.target.value))} />,
}));
vi.mock('@alga-psa/ui/components/DatePicker', () => ({ DatePicker: () => null }));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

// Dialog's keyboard shortcut submits directly, even with a disabled or absent footer button.
const submit = () => fireEvent.submit(document.querySelector('form')!);
const click = (name: string) => fireEvent.click(screen.getByText(name));

it('waits for the selected currency and grants only once while submitting', async () => {
  const lookup = deferred<{ default_currency_code: string }>();
  actions.getClientByIdForBilling.mockReturnValue(lookup.promise);
  actions.grantCredit.mockReturnValue(new Promise(() => {}));
  render(<AddCreditButton />);
  click('New credit');
  click('Choose');
  fireEvent.change(screen.getByLabelText('USD'), { target: { value: '100' } });
  submit();
  expect(actions.grantCredit).not.toHaveBeenCalled();
  await act(async () => lookup.resolve({ default_currency_code: 'JPY' }));
  submit();
  submit();
  expect(actions.grantCredit).toHaveBeenCalledTimes(1);
  expect(actions.grantCredit).toHaveBeenCalledWith('client', 100, undefined, undefined);
});

it('does not fall back to USD after a failed client lookup', async () => {
  actions.getClientByIdForBilling.mockRejectedValueOnce(new Error('Lookup failed'));
  render(<AddCreditButton />);
  click('New credit');
  await act(async () => { click('Choose'); });
  fireEvent.change(screen.getByLabelText('USD'), { target: { value: '100' } });
  submit();
  expect(actions.grantCredit).not.toHaveBeenCalled();
  expect(screen.getByText('Failed to load clients. Please try again.')).toBeTruthy();
});

it('blocks a transfer until the selected client currency is known', async () => {
  const lookup = deferred<null>();
  actions.getClientByIdForBilling.mockReturnValueOnce(lookup.promise);
  const credit = { credit_id: 'credit', remaining_amount: 123456, currency_code: 'EUR' } as CreditRow;
  render(<TransferCreditDialog credit={credit} onClose={vi.fn()} />);
  click('Choose');
  submit();
  expect(actions.transferCreditToClient).not.toHaveBeenCalled();
  await act(async () => lookup.resolve(null));
  submit();
  expect(actions.transferCreditToClient).not.toHaveBeenCalled();
  expect(screen.getByText('Failed to load clients. Please try again.')).toBeTruthy();
});

it('shows the localized balance and links a currency mismatch to the target client', async () => {
  actions.getClientByIdForBilling.mockResolvedValueOnce({ default_currency_code: 'USD' });
  const credit = { credit_id: 'credit', remaining_amount: 123456, currency_code: 'EUR' } as CreditRow;
  render(<TransferCreditDialog credit={credit} onClose={vi.fn()} />);
  const balance = formatCurrencyFromMinorUnits(123456, 'de-DE', 'EUR');
  expect(document.body.textContent).toContain(balance);
  await act(async () => { click('Choose'); });
  submit();
  expect(actions.transferCreditToClient).not.toHaveBeenCalled();
  expect(document.querySelector('[data-field-link]')?.textContent).toBe('To client');
  expect(screen.getByText('Select a client that uses the same currency.')).toBeTruthy();
});

it.each([
  [EditCreditExpirationDialog, actions.updateCreditExpirationDate],
  [ExpireCreditDialog, actions.expireCredit],
] as const)('keeps the refund expiration refusal in the form summary', async (Dialog, action) => {
  action.mockResolvedValue({
    success: false, error: 'Refund credits do not expire',
    messageKey: 'msp/credits:errors.credit.refundNoExpiration',
  });
  const credit = { credit_id: 'credit', amount: 1000, remaining_amount: 1000, currency_code: 'USD' } as CreditRow;
  render(<Dialog credit={credit} onClose={vi.fn()} />);
  submit();
  const message = await screen.findByText('Guthaben aus Erstattungen verfällt nicht');
  expect(message.closest('[data-form-error-summary]')).toBeTruthy();
});

it('localizes the returned expired credit refusal without closing', async () => {
  actions.getClientByIdForBilling.mockResolvedValue({ default_currency_code: 'USD' });
  actions.transferCreditToClient.mockResolvedValue({
    success: false, error: 'Cannot transfer from an expired credit',
    messageKey: 'msp/credits:errors.credit.transferExpired',
  });
  const onClose = vi.fn();
  const credit = { credit_id: 'credit', remaining_amount: 1000, currency_code: 'USD' } as CreditRow;
  render(<TransferCreditDialog credit={credit} onClose={onClose} />);
  await act(async () => { click('Choose'); });
  submit();
  expect(await screen.findByText('Abgelaufenes Guthaben kann nicht übertragen werden.')).toBeTruthy();
  expect(onClose).not.toHaveBeenCalled();
});

it.each([['JPY', 1000], ['KWD', 1]] as const)('transfers the full %s balance in its own units', async (currency, major) => {
  actions.getClientByIdForBilling.mockResolvedValue({ default_currency_code: currency });
  actions.transferCreditToClient.mockReturnValue(new Promise(() => {}));
  const credit = { credit_id: 'credit', remaining_amount: 1000, currency_code: currency } as CreditRow;
  render(<TransferCreditDialog credit={credit} onClose={vi.fn()} />);
  expect((screen.getByLabelText(currency) as HTMLInputElement).value).toBe(String(major));
  await act(async () => { click('Choose'); });
  fireEvent.change(screen.getByLabelText(currency), { target: { value: String(major + 1) } });
  submit();
  expect(actions.transferCreditToClient).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText(currency), { target: { value: String(major) } });
  submit();
  submit();
  expect(actions.transferCreditToClient).toHaveBeenCalledTimes(1);
  expect(actions.transferCreditToClient).toHaveBeenCalledWith('credit', 'client', 1000, undefined);
});

it('ignores stale invoice loads and submits only the refreshed selection once', async () => {
  const items = (id: string) => ({
    materialItems: [], fixedFeeItems: [],
    timeItems: [{ id, serviceName: id, amount: 200, rate: 200, billableMinutes: 60 }],
  });
  const stale = deferred<ReturnType<typeof items>>();
  const current = deferred<ReturnType<typeof items>>();
  actions.getTicketBillableItems.mockResolvedValueOnce(items('original'))
    .mockReturnValueOnce(stale.promise).mockReturnValueOnce(current.promise);
  actions.generateTicketInvoice.mockReturnValue(new Promise(() => {}));
  render(<QuickInvoiceTicketDialog ticket={{ ticket_id: 'ticket' }} />);
  click('Quick invoice');
  await screen.findByText('original');
  click('Dismiss');
  click('Quick invoice');
  submit();
  click('Dismiss');
  click('Quick invoice');
  await act(async () => stale.resolve(items('late')));
  submit();
  expect(actions.generateTicketInvoice).not.toHaveBeenCalled();
  await act(async () => current.resolve(items('current')));
  submit();
  submit();
  expect(actions.generateTicketInvoice).toHaveBeenCalledTimes(1);
  expect(actions.generateTicketInvoice).toHaveBeenCalledWith(expect.objectContaining({ timeEntryIds: ['current'] }));
});

it('does not invoice after a refresh fails', async () => {
  actions.getTicketBillableItems.mockResolvedValueOnce({
    materialItems: [], fixedFeeItems: [], timeItems: [{ id: 'old', serviceName: 'old' }],
  }).mockRejectedValueOnce(new Error('Refresh failed'));
  render(<QuickInvoiceTicketDialog ticket={{ ticket_id: 'ticket' }} />);
  click('Quick invoice');
  await screen.findByText('old');
  click('Dismiss');
  click('Quick invoice');
  await screen.findByText('Refresh failed');
  submit();
  expect(actions.generateTicketInvoice).not.toHaveBeenCalled();
});
