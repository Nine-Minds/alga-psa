// @vitest-environment jsdom
import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createInstance } from 'i18next';
import { pseudoString } from '../../../tools/i18n/lib/pseudo-locale.mjs';
import en from '../../../server/public/locales/en/msp/invoicing.json';
import xx from '../../../server/public/locales/xx/msp/invoicing.json';
import yy from '../../../server/public/locales/yy/msp/invoicing.json';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  recipients: vi.fn(),
  senders: vi.fn(),
  send: vi.fn(),
  schedule: vi.fn(),
  toastError: vi.fn(),
  job: vi.fn(),
  toastLoading: vi.fn(() => 'toast-1'),
}));

vi.mock('@alga-psa/jobs/hooks', () => ({ useJobMonitor: mocks.job }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
  useFormatters: () => ({ formatRelativeTime: () => 'Today' }),
}));
vi.mock('@alga-psa/email/senderActions', () => ({ listSelectableSenders: mocks.senders }));
vi.mock('@alga-psa/ui/hooks/useFeatureFlag', () => ({
  useFeatureFlag: () => ({ enabled: false, loading: false, error: null, resolved: true }),
}));
vi.mock('@alga-psa/billing/actions/invoiceJobActions', () => ({
  getInvoiceEmailRecipientAction: mocks.recipients,
  scheduleInvoiceEmailAction: mocks.schedule,
  sendInvoiceEmailAction: mocks.send,
}));
vi.mock('@alga-psa/ui/components/Dialog', () => ({
  Dialog: ({ isOpen, title, children, footer }: any) => isOpen ? <section><h1>{title}</h1>{children}{footer}</section> : null,
}));
vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: ({ id, children, ...props }: any) => <button id={id} {...props}>{children}</button>,
}));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  default: ({ id, value, options, onValueChange }: any) => <select id={id} value={value} onChange={(event) => onValueChange(event.target.value)}>{options.map((option: any) => <option key={option.value} value={option.value}>{option.label}</option>)}</select>,
}));
let outcomeTranslation: ReturnType<ReturnType<typeof createInstance>['getFixedT']> | undefined;

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: { reference?: string }) => outcomeTranslation ? outcomeTranslation(key, opts ?? {}) : opts?.reference ? `${key} ${opts.reference}` : key,
  }),
}));
vi.mock('react-hot-toast', () => ({ default: { loading: mocks.toastLoading, success: vi.fn(), error: mocks.toastError, dismiss: vi.fn() } }));
vi.mock('@alga-psa/ui/lib/errorHandling', () => ({
  getErrorMessage: (value: any) => value?.permissionError || value?.actionError || 'error', handleError: vi.fn(), isActionMessageError: (value: any) => Boolean(value?.actionError), isActionPermissionError: (value: any) => Boolean(value?.permissionError),
}));

import { JobProgress } from '../../jobs/src/components/monitoring/JobProgress';
import { SendInvoiceEmailDialog } from '../src/components/billing-dashboard/invoicing/SendInvoiceEmailDialog';

describe('SendInvoiceEmailDialog sender selection', () => {
  beforeEach(() => {
    outcomeTranslation = undefined;
    mocks.recipients.mockResolvedValue({ recipients: [{ invoiceId: 'invoice-1', invoiceNumber: 'INV-1', clientName: 'Example', recipientEmail: 'billing@example.test', recipientName: 'Billing', recipientSource: 'billing_contact', copies: [], copiesSource: 'client', totalAmount: '10.00', currencyCode: 'USD', dueDate: null, invoiceDate: null, companyName: 'Example', fromEmail: 'default@example.test' }], errors: [] });
    mocks.senders.mockResolvedValue({ senders: [{ sender_id: 'billing', email_address: 'billing@example.test', display_name: 'Billing' }, { sender_id: 'accounts', email_address: 'accounts@example.test', display_name: 'Accounts' }], effectiveSenderId: 'billing', effectiveSenderAddress: 'billing@example.test' });
    mocks.send.mockResolvedValue({ successCount: 1, failureCount: 0, results: [] });
    mocks.schedule.mockResolvedValue({ jobId: 'scheduled-job-1' });
  });

  it('renders a sender selector when multiple billing senders are selectable', async () => {
    render(<SendInvoiceEmailDialog isOpen onClose={vi.fn()} invoiceIds={['invoice-1']} />);
    await waitFor(() => expect(screen.getByLabelText('sendEmail.fields.from')).toBeTruthy());
    expect(screen.getByRole('option', { name: 'accounts@example.test' })).toBeTruthy();
  });

  it('selects provider From by sentinel and sends without pinning the first saved sender when no route exists', async () => {
    mocks.senders.mockResolvedValue({
      senders: [
        { sender_id: 'first', email_address: 'first@example.test', display_name: null },
        { sender_id: 'second', email_address: 'second@example.test', display_name: null },
      ],
      effectiveSenderId: null,
      effectiveSenderAddress: 'provider-from@example.test',
    });
    render(<SendInvoiceEmailDialog isOpen onClose={vi.fn()} invoiceIds={['invoice-1']} />);

    const select = await screen.findByLabelText('sendEmail.fields.from') as HTMLSelectElement;
    expect(select.value).toBe('__default__');
    expect(screen.getByRole('option', { name: 'sendEmail.fields.useDefault (provider-from@example.test)' })).toBeTruthy();

    fireEvent.click(document.getElementById('send-invoice-email-send')!);
    await waitFor(() => expect(mocks.send).toHaveBeenCalledWith(['invoice-1'], undefined, undefined));
  });

  it('schedules the resolved invoice through the imported server action and reports authorization denial', async () => {
    mocks.schedule.mockResolvedValueOnce({ permissionError: 'Permission denied: invoice send required' });
    render(<SendInvoiceEmailDialog isOpen onClose={vi.fn()} invoiceIds={['invoice-1']} />);

    await screen.findByLabelText('sendEmail.fields.from');
    fireEvent.click(document.getElementById('schedule-invoice-email')!);

    await waitFor(() => expect(mocks.schedule).toHaveBeenCalledWith(['invoice-1'], undefined));
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith('Permission denied: invoice send required', { id: expect.anything() }));
  });

  it('closes the dialog after the scheduler returns a job ID', async () => {
    const onClose = vi.fn();
    const onSuccess = vi.fn();
    render(<SendInvoiceEmailDialog isOpen onClose={onClose} onSuccess={onSuccess} invoiceIds={['invoice-1']} />);

    await screen.findByLabelText('sendEmail.fields.from');
    fireEvent.click(document.getElementById('schedule-invoice-email')!);

    await waitFor(() => expect(mocks.schedule).toHaveBeenCalledWith(['invoice-1'], undefined));
    await waitFor(() => expect(onSuccess).toHaveBeenCalledTimes(1));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
  it('shows every invoice in a mixed send with outcome-specific guidance', async () => {
    mocks.send.mockResolvedValueOnce({
      successCount: 1, pendingCount: 1, failureCount: 1, uncertainCount: 1, suppressedCount: 0,
      results: [
        { invoiceNumber: 'INV-SENT', success: true, finalizationPending: true },
        { invoiceNumber: 'INV-PENDING', success: false, pending: true },
        { invoiceNumber: 'INV-FAILED', success: false },
        { invoiceNumber: 'INV-UNCONFIRMED', success: false, uncertain: true },
      ],
    });
    const onClose = vi.fn();
    render(<SendInvoiceEmailDialog isOpen onClose={onClose} invoiceIds={['invoice-1']} />);
    await screen.findByLabelText('sendEmail.fields.from');
    fireEvent.click(document.getElementById('send-invoice-email-send')!);

    for (const [number, status, guidance] of [
      ['INV-SENT', 'sent', 'finishing'],
      ['INV-PENDING', 'pending', 'leaveQueued'],
      ['INV-FAILED', 'failed', 'retry'],
      ['INV-UNCONFIRMED', 'unconfirmed', 'checkDelivery'],
    ]) {
      const row = (await screen.findByText(number)).closest('li')!;
      expect(row.textContent).toContain(`sendEmail.outcomes.${status}`);
      expect(row.textContent).toContain(`sendEmail.outcomes.${guidance}`);
    }
    expect(screen.getAllByText('sendEmail.outcomes.retry')).toHaveLength(1);
    expect(onClose).not.toHaveBeenCalled();
    expect(document.getElementById('send-invoice-email-send')).toBeNull();
  });

  it('shows accepted manual reconciliation with a reference and closes the send controls', async () => {
    mocks.send.mockResolvedValueOnce({
      successCount: 1, pendingCount: 0, failureCount: 0, uncertainCount: 0, suppressedCount: 0,
      results: [{ invoiceNumber: 'INV-1', success: true, manualReconciliationReference: 'attempt-101' }],
    });
    render(<SendInvoiceEmailDialog isOpen onClose={vi.fn()} invoiceIds={['invoice-1']} />);
    await screen.findByLabelText('sendEmail.fields.from');
    fireEvent.click(document.getElementById('send-invoice-email-send')!);

    const row = (await screen.findByText('sendEmail.outcomes.manualReconciliation attempt-101')).closest('li')!;
    expect(row.textContent).toContain('sendEmail.outcomes.sent');
    expect(row.textContent).not.toMatch(/finishing|retry|leaveQueued/);
    expect(document.getElementById('send-invoice-email-send')).toBeNull();
  });

  it('shows settled guidance and a progress recording failure in reopened job results', () => {
    const deliverySummary = {
      successCount: 1, pendingCount: 0, failureCount: 2, uncertainCount: 1, suppressedCount: 0,
      results: [
        { invoiceNumber: 'INV-ACCEPTED', status: 'sent', guidance: 'deliveryRecorded', progressRecordingFailed: true },
        { invoiceNumber: 'INV-REFUSED', status: 'failed', guidance: 'providerRefused' },
        { invoiceNumber: 'INV-EXHAUSTED', status: 'failed', guidance: 'preflightExhausted' },
        { invoiceNumber: 'INV-UNCERTAIN', status: 'uncertain', guidance: 'reconcileDelivery' },
      ],
    };
    mocks.job.mockReturnValue({ job: { header: { status: 'completed', type: 'Invoice Email' }, deliverySummary } });
    render(<JobProgress jobId="job-1" />);

    for (const result of deliverySummary.results) {
      const row = screen.getByText(result.invoiceNumber).closest('li')!;
      expect(row.textContent).toContain(`sendEmail.outcomes.${result.guidance}`);
      expect(row.textContent).not.toMatch(/leaveQueued|checkDelivery/);
    }
    expect(screen.getByText('INV-ACCEPTED').closest('li')?.textContent)
      .toContain('sendEmail.outcomes.progressRecordingFailed');
  });

  it('shows the stored mixed job summary without displaying invoice IDs', () => {
    const deliverySummary = JSON.parse(JSON.stringify({
      successCount: 1, pendingCount: 1, failureCount: 1, uncertainCount: 1, suppressedCount: 0,
      results: [
        { invoiceId: 'internal-1', invoiceNumber: 'INV-SENT', status: 'sent', finalizationPending: true },
        { invoiceId: 'internal-2', invoiceNumber: 'INV-PENDING', status: 'pending' },
        { invoiceId: 'internal-3', invoiceNumber: 'INV-FAILED', status: 'failed' },
        { invoiceId: 'internal-4', invoiceNumber: 'INV-UNCONFIRMED', status: 'uncertain' },
      ],
    }));
    mocks.job.mockReturnValue({ job: { header: { status: 'completed', type: 'Invoice Email' }, deliverySummary } });
    render(<JobProgress jobId="job-1" />);

    expect(screen.getByText('INV-SENT').closest('li')?.textContent).toContain('sendEmail.outcomes.finishing');
    expect(screen.getByText('INV-PENDING').closest('li')?.textContent).toContain('sendEmail.outcomes.leaveQueued');
    expect(screen.getByText('INV-FAILED').closest('li')?.textContent).toContain('sendEmail.outcomes.retry');
    expect(screen.getByText('INV-UNCONFIRMED').closest('li')?.textContent).toContain('sendEmail.outcomes.checkDelivery');
    expect(screen.queryByText(/internal-/)).toBeNull();
    expect(screen.getAllByText('sendEmail.outcomes.retry')).toHaveLength(1);
  });

  it.each([
    ['xx', 'dialog', xx], ['xx', 'job view', xx], ['yy', 'dialog', yy], ['yy', 'job view', yy],
  ] as const)('renders the %s provider reconciliation instruction in the %s', async (locale, surface, messages) => {
    const i18n = createInstance();
    await i18n.init({
      lng: locale, resources: { [locale]: { invoicing: messages } },
      interpolation: { escapeValue: false },
    });
    outcomeTranslation = i18n.getFixedT(locale, 'invoicing');
    const counts = { successCount: 0, failureCount: 0, uncertainCount: 1, pendingCount: 0, suppressedCount: 0 };
    const invoice = { invoiceNumber: 'INV-RECONCILE', manualReconciliationReference: 'attempt-42' };
    if (surface === 'dialog') {
      mocks.send.mockResolvedValueOnce({ ...counts, results: [{ ...invoice, success: false, uncertain: true }] });
      render(<SendInvoiceEmailDialog isOpen onClose={vi.fn()} invoiceIds={['invoice-1']} />);
      await screen.findByLabelText(messages.sendEmail.fields.from);
      fireEvent.click(document.getElementById('send-invoice-email-send')!);
    } else {
      mocks.job.mockReturnValue({
        job: { header: { status: 'completed', type: 'Invoice Email' },
          deliverySummary: { ...counts, results: [{ ...invoice, status: 'uncertain' }] } },
      });
      render(<JobProgress jobId="job-1" />);
    }

    const row = (await screen.findByText(invoice.invoiceNumber)).closest('li')!;
    expect(row.textContent).toContain(messages.sendEmail.outcomes.unconfirmed);
    expect(row.textContent).toContain(pseudoString(en.sendEmail.outcomes.reconciliationPending, locale)
      .replace('{{reference}}', invoice.manualReconciliationReference));
    expect(row.textContent).not.toContain(messages.sendEmail.outcomes.retry);
    expect(row.textContent).not.toContain(messages.sendEmail.outcomes.finishing);
  });


});
