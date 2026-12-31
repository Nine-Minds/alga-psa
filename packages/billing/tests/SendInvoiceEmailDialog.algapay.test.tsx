// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useFormFieldControl as nameField } from '@alga-psa/ui/components/FormFieldContext';

const mocks = vi.hoisted(() => ({
  recipients: vi.fn(),
  senders: vi.fn(),
  send: vi.fn(),
  schedule: vi.fn(),
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
  toastLoading: vi.fn(() => 'toast-1'),
  algaPayEnabled: false,
}));

/** A mocked control names itself to its field, as the real one does. */
const fieldId = (id: string) => {
  nameField(id);
  return id;
};

vi.mock('@alga-psa/email/senderActions', () => ({ listSelectableSenders: mocks.senders }));
vi.mock('@alga-psa/ui/hooks/useFeatureFlag', () => ({
  useFeatureFlag: (flag: string) => ({
    enabled: flag === 'alga-pay' ? mocks.algaPayEnabled : false,
    loading: false,
    error: null,
    resolved: true,
  }),
}));
vi.mock('@alga-psa/billing/actions/invoiceJobActions', () => ({
  getInvoiceEmailRecipientAction: mocks.recipients,
  scheduleInvoiceEmailAction: mocks.schedule,
  sendInvoiceEmailAction: mocks.send,
}));
vi.mock('@alga-psa/ui/components/Dialog', () => ({
  Dialog: ({ isOpen, title, children, footer }: any) =>
    isOpen ? (
      <section>
        <h1>{title}</h1>
        {children}
        {footer}
      </section>
    ) : null,
}));
vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: ({ id, children, ...props }: any) => (
    <button id={id} {...props}>
      {children}
    </button>
  ),
}));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  default: ({ id, value, options, onValueChange }: any) => (
    <select id={fieldId(id)} value={value} onChange={(event) => onValueChange(event.target.value)}>
      {options.map((option: any) => (
        <option key={option.value} value={option.value}>
          {option.label}
        </option>
      ))}
    </select>
  ),
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      typeof opts?.defaultValue === 'string' ? opts.defaultValue : key,
  }),
}));
vi.mock('react-hot-toast', () => ({
  default: {
    loading: mocks.toastLoading,
    success: mocks.toastSuccess,
    error: mocks.toastError,
    dismiss: vi.fn(),
  },
}));
vi.mock('@alga-psa/ui/lib/errorHandling', () => ({
  getErrorMessage: (value: any) => value?.permissionError || value?.actionError || 'error',
  handleError: vi.fn(),
  isActionMessageError: (value: any) => Boolean(value?.actionError),
  isActionPermissionError: (value: any) => Boolean(value?.permissionError),
}));

import { SendInvoiceEmailDialog } from '../src/components/billing-dashboard/invoicing/SendInvoiceEmailDialog';

describe('SendInvoiceEmailDialog alga-pay delivery mode gating', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.algaPayEnabled = false;
    mocks.recipients.mockResolvedValue({
      recipients: [
        {
          invoiceId: 'invoice-1',
          invoiceNumber: 'INV-1',
          clientName: 'Example Corp',
          invoiceStatus: 'sent',
          recipientEmail: 'ap@example.test',
          recipientName: 'AP Desk',
          recipientSource: 'billing_email',
          copies: [],
          copiesSource: 'client',
          totalAmount: '$150.00',
          currencyCode: 'USD',
          dueDate: null,
          invoiceDate: null,
          billingProfileName: null,
          clientHasMultipleBillingProfiles: false,
          companyName: 'MSP Co',
          fromEmail: 'billing@msp.test',
        },
      ],
      errors: [],
    });
    mocks.senders.mockResolvedValue({
      senders: [
        { sender_id: 'billing', email_address: 'billing@msp.test', display_name: 'Billing' },
        { sender_id: 'accounts', email_address: 'accounts@msp.test', display_name: 'Accounts' },
      ],
      effectiveSenderId: 'billing',
      effectiveSenderAddress: 'billing@msp.test',
    });
    mocks.send.mockResolvedValue({ results: [{ success: true, invoiceNumber: 'INV-1', recipientEmail: 'ap@example.test' }], successCount: 1, failureCount: 0 });
    mocks.schedule.mockResolvedValue({ jobId: 'scheduled-job-1' });
  });

  afterEach(() => {
    cleanup();
  });

  it('flag OFF: omits delivery mode selector and invokes send/schedule with exact pre-S8 arguments', async () => {
    mocks.algaPayEnabled = false;
    render(<SendInvoiceEmailDialog isOpen onClose={vi.fn()} invoiceIds={['invoice-1']} />);

    await screen.findByLabelText('From');
    expect(document.getElementById('invoice-email-delivery-mode-select')).toBeNull();
    expect(document.getElementById('invoice-email-resend-checkbox')).toBeNull();

    fireEvent.click(document.getElementById('send-invoice-email-send')!);
    await waitFor(() =>
      expect(mocks.send).toHaveBeenCalledWith(['invoice-1'], undefined, undefined),
    );
  });

  it('flag ON: renders delivery mode selector, passes explicit mode to send and schedule, and surfaces incompatibility refusals', async () => {
    mocks.algaPayEnabled = true;
    render(<SendInvoiceEmailDialog isOpen onClose={vi.fn()} invoiceIds={['invoice-1']} />);

    const modeSelect = (await screen.findByLabelText('Delivery method')) as HTMLSelectElement;
    expect(modeSelect.value).toBe('automatic');

    // Selecting delegated hides the local From sender dropdown and passes { deliveryMode: 'delegated' }
    fireEvent.change(modeSelect, { target: { value: 'delegated' } });
    expect(document.getElementById('invoice-email-sender-select')).toBeNull();

    mocks.send.mockResolvedValueOnce({
      results: [
        {
          success: false,
          ok: false,
          reason: 'pdf_transfer_prohibited',
          invoiceNumber: 'INV-1',
          recipientEmail: 'ap@example.test',
          error: 'PDF sharing is disabled for delegated delivery.',
          messageKey: 'msp/invoicing:sendEmail.deliveryErrors.pdfTransferProhibited',
        },
      ],
      successCount: 0,
      failureCount: 1,
    });

    fireEvent.click(document.getElementById('send-invoice-email-send')!);
    await waitFor(() =>
      expect(mocks.send).toHaveBeenCalledWith(['invoice-1'], undefined, undefined, {
        deliveryMode: 'delegated',
      }),
    );
    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith(
        'PDF sharing is disabled for delegated delivery.',
        { id: 'toast-1' },
      ),
    );

    // Selecting nonpayment restores local sender dropdown and passes { deliveryMode: 'nonpayment' } to schedule
    fireEvent.change(modeSelect, { target: { value: 'nonpayment' } });
    expect(document.getElementById('invoice-email-sender-select')).not.toBeNull();

    fireEvent.click(document.getElementById('schedule-invoice-email')!);
    await waitFor(() =>
      expect(mocks.schedule).toHaveBeenCalledWith(['invoice-1'], undefined, {
        deliveryMode: 'nonpayment',
      }),
    );
  });

  it('flag ON: tolerates missing local outbound email settings so no-local-sender delegated delivery remains usable', async () => {
    mocks.algaPayEnabled = true;
    mocks.senders.mockRejectedValueOnce(new Error('Outbound email settings are not configured.'));

    render(<SendInvoiceEmailDialog isOpen onClose={vi.fn()} invoiceIds={['invoice-1']} />);

    const modeSelect = (await screen.findByLabelText('Delivery method')) as HTMLSelectElement;
    expect(modeSelect.value).toBe('automatic');
    expect(document.getElementById('invoice-email-sender-select')).toBeNull();
    expect(screen.getByText('ap@example.test', { exact: false })).toBeTruthy();

    fireEvent.click(document.getElementById('send-invoice-email-send')!);
    await waitFor(() =>
      expect(mocks.send).toHaveBeenCalledWith(['invoice-1'], undefined, undefined, {
        deliveryMode: 'automatic',
      }),
    );
  });

  it('flag ON: renders intentional resend checkbox (default false), displays existing delivery status, and passes isResend to send and schedule', async () => {
    mocks.algaPayEnabled = true;
    mocks.recipients.mockResolvedValueOnce({
      recipients: [
        {
          invoiceId: 'invoice-1',
          invoiceNumber: 'INV-1',
          clientName: 'Example Corp',
          invoiceStatus: 'sent',
          recipientEmail: 'ap@example.test',
          recipientName: 'AP Desk',
          recipientSource: 'billing_email',
          copies: [],
          copiesSource: 'client',
          totalAmount: '$150.00',
          currencyCode: 'USD',
          dueDate: null,
          invoiceDate: null,
          billingProfileName: null,
          clientHasMultipleBillingProfiles: false,
          companyName: 'MSP Co',
          fromEmail: 'billing@msp.test',
          existingDeliveryStatus: 'sent',
          existingDeliveryOwner: 'psa',
          existingResendCount: 0,
        },
      ],
      errors: [],
    });

    render(<SendInvoiceEmailDialog isOpen onClose={vi.fn()} invoiceIds={['invoice-1']} />);

    const resendCheckbox = (await screen.findByLabelText(
      'Send as intentional resend (issues a new delivery)',
    )) as HTMLInputElement;
    expect(resendCheckbox.checked).toBe(false);
    expect(screen.getByText('Previous delivery status: sent')).toBeTruthy();

    // Check intentional resend and send
    fireEvent.click(resendCheckbox);
    expect(resendCheckbox.checked).toBe(true);

    fireEvent.click(document.getElementById('send-invoice-email-send')!);
    await waitFor(() =>
      expect(mocks.send).toHaveBeenCalledWith(['invoice-1'], undefined, undefined, {
        deliveryMode: 'automatic',
        isResend: true,
      }),
    );

    // Schedule also propagates isResend: true
    fireEvent.click(document.getElementById('schedule-invoice-email')!);
    await waitFor(() =>
      expect(mocks.schedule).toHaveBeenCalledWith(['invoice-1'], undefined, {
        deliveryMode: 'automatic',
        isResend: true,
      }),
    );
  });
});
