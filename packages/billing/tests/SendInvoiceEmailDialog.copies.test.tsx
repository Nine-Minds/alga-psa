// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  recipients: vi.fn(),
  send: vi.fn(),
  schedule: vi.fn(),
  toast: Object.assign(vi.fn(), {
    loading: vi.fn(() => 'toast-1'), success: vi.fn(), error: vi.fn(), dismiss: vi.fn(),
  }),
  algaPayEnabled: false,
}));

vi.mock('@alga-psa/email/senderActions', () => ({
  listSelectableSenders: async () => ({ senders: [], effectiveSenderAddress: 'billing@msp.test' }),
}));
vi.mock('@alga-psa/ui/hooks/useFeatureFlag', () => ({
  useFeatureFlag: () => ({ enabled: mocks.algaPayEnabled, loading: false }),
}));
vi.mock('@alga-psa/billing/actions/invoiceJobActions', () => ({
  getInvoiceEmailRecipientAction: mocks.recipients,
  scheduleInvoiceEmailAction: mocks.schedule,
  sendInvoiceEmailAction: mocks.send,
}));
vi.mock('@alga-psa/ui/components/Dialog', () => ({
  Dialog: ({ isOpen, children, footer }: any) => (isOpen ? <section>{children}{footer}</section> : null),
}));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  default: ({ id, value, options, onValueChange }: any) => (
    <select id={id} value={value} onChange={(event) => onValueChange(event.target.value)}>
      {options.map((option: any) => <option key={option.value} value={option.value}>{option.label}</option>)}
    </select>
  ),
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      String(options?.defaultValue ?? key).replace(/{{(\w+)}}/g, (_match, token) => String(options?.[token] ?? '')),
  }),
}));
vi.mock('react-hot-toast', () => ({ default: mocks.toast }));

import { SendInvoiceEmailDialog } from '../src/components/billing-dashboard/invoicing/SendInvoiceEmailDialog';

const ALGAPAY_NOTE = 'Copies are not sent when AlgaPay delivers the invoice.';

const copy = (overrides: Record<string, unknown>) => ({
  recipientId: 'copy-1', kind: 'contact', contactNameId: 'contact-1',
  name: 'Ana', email: 'ana@client.test', status: 'send', ...overrides,
});

const recipient = (overrides: Record<string, unknown> = {}) => ({
  invoiceId: 'invoice-1', invoiceNumber: 'INV-1', clientName: 'Example Corp', invoiceStatus: 'sent',
  recipientEmail: 'ap@client.test', recipientName: 'AP Desk', recipientSource: 'billing_email',
  copies: [copy({})], copiesSource: 'client',
  totalAmount: '$150.00', currencyCode: 'USD', dueDate: null, invoiceDate: null,
  billingProfileName: null, clientHasMultipleBillingProfiles: false,
  companyName: 'MSP Co', fromEmail: 'billing@msp.test', ...overrides,
});

const el = (id: string) => document.getElementById(id)!;
const addressInput = (invoiceId = 'invoice-1') => el(`invoice-email-copy-address-${invoiceId}`) as HTMLInputElement;

const open = async (recipients: unknown[], onClose = vi.fn()) => {
  mocks.recipients.mockResolvedValue({ recipients, errors: [] });
  render(
    <SendInvoiceEmailDialog
      isOpen
      onClose={onClose}
      invoiceIds={recipients.map((entry: any) => entry.invoiceId)}
    />,
  );
  await screen.findAllByText('AP Desk');
};

const addAddress = (email: string, invoiceId = 'invoice-1') => {
  fireEvent.change(addressInput(invoiceId), { target: { value: email } });
  fireEvent.click(el(`invoice-email-copy-add-${invoiceId}`));
};

describe('SendInvoiceEmailDialog copies', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.algaPayEnabled = false;
    mocks.send.mockResolvedValue({ results: [], successCount: 1, failureCount: 0 });
    mocks.schedule.mockResolvedValue({ jobId: 'job-1' });
  });
  afterEach(cleanup);

  it('shows who gets a copy and why the others do not', async () => {
    await open([recipient({
      copies: [
        copy({}),
        copy({ recipientId: 'copy-2', name: 'Bo', email: 'bo@client.test', status: 'skipped', skipReason: 'inactive_contact' }),
        copy({ recipientId: 'copy-3', name: 'Cy', email: null, status: 'skipped', skipReason: 'address_removed' }),
      ],
    })]);

    expect(screen.getByText('Ana <ana@client.test>')).toBeTruthy();
    expect(screen.getByText('Bo <bo@client.test> (inactive contact)')).toBeTruthy();
    expect(screen.getByText('Cy (address removed from contact)')).toBeTruthy();
  });

  it('calls the server exactly as before when nobody touched the copies', async () => {
    await open([recipient()]);
    fireEvent.click(el('send-invoice-email-send'));
    await waitFor(() => expect(mocks.send.mock.calls).toEqual([[['invoice-1'], undefined, undefined]]));
  });

  it('keeps the mixed batch outcomes visible until staff closes the dialog', async () => {
    const onClose = vi.fn();
    const recipients = [
      recipient(),
      recipient({ invoiceId: 'invoice-2', invoiceNumber: 'INV-2' }),
      recipient({ invoiceId: 'invoice-3', invoiceNumber: 'INV-3' }),
    ];
    mocks.send.mockResolvedValue({
      successCount: 1,
      pendingCount: 1,
      failureCount: 1,
      uncertainCount: 0,
      suppressedCount: 0,
      results: [
        { success: true, invoiceNumber: 'INV-1' },
        { success: false, pending: true, invoiceNumber: 'INV-2' },
        { success: false, invoiceNumber: 'INV-3' },
      ],
    });
    await open(recipients, onClose);

    fireEvent.click(el('send-invoice-email-send'));
    await screen.findByText('1 sent, 1 pending, 1 failed, 0 unconfirmed, 0 suppressed');
    expect(screen.getByText('INV-2').closest('li')?.textContent).toContain('Leave this delivery queued.');
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(el('close-invoice-delivery-results'));
    expect(onClose).toHaveBeenCalledOnce();
    expect(mocks.toast.success).not.toHaveBeenCalled();
    expect(mocks.toast.error).not.toHaveBeenCalled();
    expect(mocks.send).toHaveBeenCalledOnce();
  });

  it('sends dropped copies and added addresses for their own invoice only', async () => {
    await open([recipient(), recipient({ invoiceId: 'invoice-2', invoiceNumber: 'INV-2' })]);

    fireEvent.click(el('invoice-email-copy-remove-invoice-1-copy-1'));
    addAddress('one-off@client.test');
    expect(screen.getAllByText('Ana <ana@client.test>')).toHaveLength(1);

    fireEvent.click(el('send-invoice-email-send'));
    await waitFor(() => expect(mocks.send).toHaveBeenCalledWith(
      ['invoice-1', 'invoice-2'], undefined, undefined, undefined,
      { 'invoice-1': { excludeRecipientIds: ['copy-1'], extra: [{ email: 'one-off@client.test' }] } },
    ));
  });

  it('passes the same changes to Schedule, and an address left in the input counts', async () => {
    await open([recipient()]);
    fireEvent.change(addressInput(), { target: { value: ' typed@client.test ' } });

    fireEvent.click(el('schedule-invoice-email'));
    await waitFor(() => expect(mocks.schedule).toHaveBeenCalledWith(
      ['invoice-1'], undefined, undefined, { 'invoice-1': { extra: [{ email: 'typed@client.test' }] } },
    ));
  });

  it('does not send while the input holds something that is not an address', async () => {
    await open([recipient()]);
    fireEvent.change(addressInput(), { target: { value: 'not-an-address' } });

    fireEvent.click(el('send-invoice-email-send'));
    expect(mocks.toast.error).toHaveBeenCalledWith('"not-an-address" is not a valid email address.');
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it('refuses invalid and repeated addresses and stops at five', async () => {
    await open([recipient()]);

    addAddress('nope');
    expect(screen.getByRole('alert').textContent).toBe('Enter a valid email address.');
    addAddress('AP@client.test');
    expect(screen.getByRole('alert').textContent).toBe('AP@client.test already gets this invoice.');
    addAddress('ANA@client.test');
    expect(screen.getByRole('alert').textContent).toBe('ANA@client.test already gets this invoice.');

    for (let index = 1; index <= 5; index += 1) addAddress(`extra${index}@client.test`);
    expect(addressInput()).toBeNull();
    expect(screen.getByText('You can add up to 5 addresses to one invoice.')).toBeTruthy();
  });

  it('replaces the copies with a note when AlgaPay delivers, and sends no copy changes', async () => {
    mocks.algaPayEnabled = true;
    await open([recipient()]);
    addAddress('one-off@client.test');

    fireEvent.change(el('invoice-email-delivery-mode-select'), { target: { value: 'delegated' } });
    expect(screen.getByText(ALGAPAY_NOTE)).toBeTruthy();
    expect(screen.queryByText('Ana <ana@client.test>')).toBeNull();

    fireEvent.click(el('send-invoice-email-send'));
    await waitFor(() => expect(mocks.send.mock.calls).toEqual([
      [['invoice-1'], undefined, undefined, { deliveryMode: 'delegated' }],
    ]));
    await waitFor(() => expect(mocks.toast.success).toHaveBeenCalled());
    expect(mocks.toast).not.toHaveBeenCalled();
  });

  it('says so afterwards when automatic delivery handed the invoice to AlgaPay', async () => {
    mocks.algaPayEnabled = true;
    mocks.send.mockResolvedValue({
      results: [{ success: true, invoiceNumber: 'INV-1', recipientEmail: 'ap@client.test', deliveryOwner: 'algapay' }],
      successCount: 1,
      failureCount: 0,
    });
    await open([recipient()]);

    fireEvent.click(el('send-invoice-email-send'));
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith(ALGAPAY_NOTE));
  });
});
