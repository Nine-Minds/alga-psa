/**
 * @vitest-environment jsdom
 *
 * S14 — Invoice Preview Panel AlgaPay chronological timeline & refund dialog tests:
 *  - Flag off -> zero render, zero queries
 *  - Flag on, non-delegated invoice -> zero render
 *  - Flag on, delegated invoice -> chronological timeline, pending ACH without dunning,
 *    failed payment, dispute status + evidence due date, separate fees, payouts,
 *    discrepancy/resolution history with staff name, localized currency, zero raw UUIDs,
 *    and permission-gated Refund dialog
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom';
import type { AlgaPayInvoiceTimelineResult } from '../../src/actions/algapayOperationsActions';

const flagState = vi.hoisted(() => ({ enabled: false }));
const opsActionsMock = vi.hoisted(() => ({
  getAlgaPayInvoiceTimelineAction: vi.fn(),
  refundAlgaPayPaymentAction: vi.fn(),
}));

vi.mock('@alga-psa/ui/hooks/useFeatureFlag', () => ({
  useFeatureFlag: () => ({ enabled: flagState.enabled, loading: false, resolved: true }),
}));

vi.mock('../../src/actions/algapayAdjustmentActions', () => {
  const closed = () => Promise.resolve({
    actionError: 'AlgaPay adjustments are disabled for this account.',
    messageKey: 'msp/billing:payments.adjustments.disabled',
  });
  return { discoverAlgaPayInvoiceAdjustmentsAction: closed, discoverAlgaPayCollectionsAdjustmentsAction: closed };
});

vi.mock('../../src/actions/algapayOperationsActions', () => opsActionsMock);

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useOptionalI18n: () => undefined,
  useTranslation: () => ({
    t: (_key: string, opts?: Record<string, unknown> | string) => {
      const template =
        typeof opts === 'string'
          ? opts
          : typeof opts?.defaultValue === 'string'
            ? opts.defaultValue
            : _key;
      if (typeof opts === 'object' && opts !== null) {
        return template.replace(/\{\{(\w+)\}\}/g, (_m, k) =>
          opts[k] !== undefined ? String(opts[k]) : `{{${k}}}`,
        );
      }
      return template;
    },
    i18n: { language: 'en-US', resolvedLanguage: 'en-US' },
  }),
  useFormatters: () => ({ locale: 'en-US' }),
}));

import AlgaPayInvoiceTimelinePanel from '../../src/components/billing-dashboard/invoicing/AlgaPayInvoiceTimelinePanel';

const INVOICE_UUID = '11111111-1111-4111-8111-111111111111';
const DISC_UUID = '22222222-2222-4222-8222-222222222222';

function makeTimelineResult(
  overrides: Partial<AlgaPayInvoiceTimelineResult> = {},
): AlgaPayInvoiceTimelineResult {
  return {
    timeline: {
      invoiceId: INVOICE_UUID,
      invoiceNumber: 'INV-2026-042',
      clientName: 'Northwind GmbH',
      currencyCode: 'EUR',
      delegationState: 'paid',
      revision: 2,
      achPendingSuppressesDunning: false,
      pendingPayment: null,
      activeDispute: null,
      staleSync: false,
      alerts: [
        {
          id: 'invoice-alert-pending-ach',
          kind: 'pending_ach',
          severity: 'info',
          title: 'ACH payment pending settlement',
          detail: 'Payment reminders, dunning, and competing online checkout are suppressed while this bank debit clears.',
        },
        {
          id: 'invoice-alert-active-dispute',
          kind: 'active_dispute',
          severity: 'error',
          title: 'Open payment dispute',
          detail: 'Product not received · Evidence due by 2026-12-24.',
          evidenceDueBy: '2026-12-24T23:59:59Z',
        },
      ],
      fees: [
        {
          feeKey: 'processing:txn_1:f1',
          feeKind: 'processing',
          invoiceId: INVOICE_UUID,
          invoiceNumber: 'INV-2026-042',
          clientName: 'Northwind GmbH',
          transactionReference: 'txn_1',
          amountMinor: 2900,
          currencyCode: 'EUR',
          method: 'card',
          occurredAt: '2026-12-15T10:00:00Z',
        },
      ],
      totalFeesMinor: 2900,
      payouts: [
        {
          payoutId: 'po_42',
          status: 'paid',
          arrivalDate: '2026-12-17',
          paidAt: '2026-12-17T08:00:00Z',
          grossAmountMinor: 100000,
          feeAmountMinor: 2900,
          netAmountMinor: 97100,
          currencyCode: 'EUR',
          failureReason: null,
        },
      ],
      discrepancies: [],
      refundablePayments: [
        {
          paymentId: 'pay_settled_42',
          transactionId: 'txn_settled_42',
          method: 'card',
          grossAmountMinor: 100000,
          alreadyRefundedOrReversedMinor: 0,
          pendingRefundMinor: 0,
          remainingRefundableMinor: 100000,
          currencyCode: 'EUR',
          settledAt: '2026-12-15T10:00:00Z',
          eligible: true,
          ineligibleReason: null,
        },
      ],
      timeline: [
        {
          eventKey: 'delegation:1',
          kind: 'delegation',
          occurredAt: '2026-12-14T08:00:00Z',
          title: 'Invoice delegated to AlgaPay',
          detail: 'Revision 1 · State: open',
          status: 'open',
          amountMinor: 100000,
          currencyCode: 'EUR',
          reference: null,
          actorName: null,
        },
        {
          eventKey: 'payment_processing:1',
          kind: 'payment_processing',
          occurredAt: '2026-12-14T12:00:00Z',
          title: 'ACH payment pending settlement',
          detail: 'Reminders, dunning, and competing checkout are suppressed while ACH clears.',
          status: 'processing',
          amountMinor: 100000,
          currencyCode: 'EUR',
          reference: 'pay_ach_1',
          actorName: null,
          suppressesDunning: true,
        },
        {
          eventKey: 'payment_failed:1',
          kind: 'payment_failed',
          occurredAt: '2026-12-14T18:00:00Z',
          title: 'Payment attempt failed',
          detail: 'insufficient_funds — Bank declined debit',
          status: 'failed',
          amountMinor: 100000,
          currencyCode: 'EUR',
          reference: 'pay_ach_1',
          actorName: null,
        },
        {
          eventKey: 'payment_settled:1',
          kind: 'payment_settled',
          occurredAt: '2026-12-15T10:00:00Z',
          title: 'Payment settled',
          detail: 'Method: card',
          status: 'settled',
          amountMinor: 100000,
          currencyCode: 'EUR',
          reference: 'pay_settled_42',
          actorName: null,
        },
        {
          eventKey: 'discrepancy_resolved:1',
          kind: 'discrepancy_resolved',
          occurredAt: '2026-12-15T12:00:00Z',
          title: 'Discrepancy resolved by staff',
          detail: 'Confirmed duplicate alert resolved',
          status: 'resolved',
          amountMinor: null,
          currencyCode: null,
          reference: 'txn_settled_42',
          actorName: 'Morgan Billing',
        },
      ],
      refundsCapabilityEnabled: true,
      connectionUsable: true,
    },
    permissions: {
      canRefund: true,
      canRefundPermission: true,
      canWithdrawPermission: true,
      canResolveDiscrepancy: true,
    },
    ...overrides,
  };
}

describe('S14: AlgaPayInvoiceTimelinePanel', () => {
  beforeEach(() => {
    flagState.enabled = false;
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
  });

  it('renders nothing and fires zero queries when alga-pay flag is off', () => {
    flagState.enabled = false;
    const { container } = render(
      <AlgaPayInvoiceTimelinePanel invoiceId={INVOICE_UUID} isFinalized={true} />,
    );
    expect(container.firstChild).toBeNull();
    expect(opsActionsMock.getAlgaPayInvoiceTimelineAction).not.toHaveBeenCalled();
  });

  it('renders nothing for non-delegated invoices when alga-pay flag is on', async () => {
    flagState.enabled = true;
    opsActionsMock.getAlgaPayInvoiceTimelineAction.mockResolvedValue(null);

    const { container } = render(
      <AlgaPayInvoiceTimelinePanel invoiceId={INVOICE_UUID} isFinalized={true} />,
    );
    await waitFor(() =>
      expect(opsActionsMock.getAlgaPayInvoiceTimelineAction).toHaveBeenCalledWith(INVOICE_UUID),
    );
    expect(container.firstChild).toBeNull();
  });

  it('keeps payment activity on a failed external refresh and retries only the read', async () => {
    flagState.enabled = true;
    const read = opsActionsMock.getAlgaPayInvoiceTimelineAction;
    const current = makeTimelineResult();
    const refreshed = makeTimelineResult({ timeline: { ...current.timeline, timeline: [] } });
    read.mockResolvedValueOnce(current).mockRejectedValueOnce(new Error('connection interrupted'))
      .mockResolvedValueOnce(refreshed);
    const panel = (refreshKey: number) => <AlgaPayInvoiceTimelinePanel
      invoiceId={INVOICE_UUID} isFinalized refreshKey={refreshKey} />;
    const { rerender } = render(panel(0));
    await screen.findByText('Payment attempt failed');
    rerender(panel(1));
    const retry = await screen.findByRole('button', { name: 'payments.adjustments.retryPaymentRefresh' });
    expect(screen.getByText('Payment attempt failed')).toBeInTheDocument();
    fireEvent.click(retry);
    await waitFor(() => expect(screen.queryByText('Payment attempt failed')).not.toBeInTheDocument());
    expect(retry).not.toBeInTheDocument();
    expect(read.mock.calls).toEqual([[INVOICE_UUID], [INVOICE_UUID], [INVOICE_UUID]]);
  });

  it('clears denied and previous invoice data without restoring delayed results', async () => {
    flagState.enabled = true;
    const read = opsActionsMock.getAlgaPayInvoiceTimelineAction;
    const current = makeTimelineResult();
    let complete!: (value: AlgaPayInvoiceTimelineResult) => void;
    const pending = new Promise<AlgaPayInvoiceTimelineResult>(resolve => { complete = resolve; });
    read.mockResolvedValueOnce(current).mockReturnValueOnce(pending)
      .mockResolvedValueOnce({ permissionError: 'Access denied' }).mockResolvedValueOnce(null);
    const panel = (refreshKey: number, invoiceId = INVOICE_UUID) => <AlgaPayInvoiceTimelinePanel
      invoiceId={invoiceId} isFinalized refreshKey={refreshKey} />;
    const { rerender } = render(panel(0));
    await screen.findByText('Payment attempt failed');
    rerender(panel(1));
    rerender(panel(2));
    await waitFor(() => expect(screen.queryByTestId('algapay-invoice-timeline-panel')).not.toBeInTheDocument());
    await act(async () => { complete(current); });
    expect(screen.queryByTestId('algapay-invoice-timeline-panel')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'payments.adjustments.retryPaymentRefresh' })).not.toBeInTheDocument();
    rerender(panel(2, DISC_UUID));
    expect(read).toHaveBeenLastCalledWith(DISC_UUID);
    expect(screen.queryByText('Payment attempt failed')).not.toBeInTheDocument();
  });

  it('renders chronological timeline, ACH pending alert, dispute alert, fees, payout badge, staff actor names, zero raw UUIDs, and permission-gated partial Refund dialog', async () => {
    flagState.enabled = true;
    opsActionsMock.getAlgaPayInvoiceTimelineAction.mockResolvedValue(makeTimelineResult());
    opsActionsMock.refundAlgaPayPaymentAction.mockResolvedValue({
      commandId: 'cmd-ref-1',
      idempotencyKey: 'ap_refund_42',
      invoiceId: INVOICE_UUID,
      paymentId: 'pay_settled_42',
      amountMinor: 25000,
      currencyCode: 'EUR',
      remainingRefundableMinor: 75000,
    });

    const onUpdated = vi.fn();
    const { container } = render(
      <AlgaPayInvoiceTimelinePanel
        invoiceId={INVOICE_UUID}
        isFinalized={true}
        onUpdated={onUpdated}
      />,
    );

    const panel = await screen.findByTestId('algapay-invoice-timeline-panel');
    expect(panel).toHaveTextContent('AlgaPay payment activity & timeline');
    expect(panel).toHaveTextContent('€29.00'); // Separate AlgaPay fees
    expect(panel).toHaveTextContent('po_42');
    expect(panel).toHaveTextContent('€971.00');
    expect(panel).toHaveTextContent(/reminders, dunning, and competing online checkout are suppressed/i);
    expect(panel).toHaveTextContent(/Open payment dispute/i);
    expect(panel).toHaveTextContent(/insufficient_funds/i);
    expect(panel).toHaveTextContent('Morgan Billing');
    // Status badges read as words: an open delegation is "Active", not "open".
    const events = within(document.getElementById('algapay-invoice-timeline-list')!);
    expect(events.getByText('Active')).toBeTruthy();
    expect(events.getByText('Settled')).toBeTruthy();

    // Zero raw UUIDs
    expect(container.textContent).not.toContain(INVOICE_UUID);
    expect(container.textContent).not.toContain(DISC_UUID);

    // Issue partial refund via dialog
    fireEvent.click(document.getElementById('algapay-invoice-refund-button')!);
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText(/Refund amount \(EUR\)/i), {
      target: { value: '250.00' },
    });
    fireEvent.change(within(dialog).getByLabelText(/Reason/i), {
      target: { value: 'Prorated cancellation refund' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: /Confirm refund/i }));

    await waitFor(() => {
      expect(opsActionsMock.refundAlgaPayPaymentAction).toHaveBeenCalledWith({
        invoiceId: INVOICE_UUID,
        paymentId: 'pay_settled_42',
        transactionId: 'txn_settled_42',
        amountMinor: 25000,
        reason: 'Prorated cancellation refund',
      });
    });
    expect(onUpdated).toHaveBeenCalled();
  });

  it('hides Refund button when user lacks algapay:refund permission', async () => {
    flagState.enabled = true;
    opsActionsMock.getAlgaPayInvoiceTimelineAction.mockResolvedValue(
      makeTimelineResult({
        permissions: {
          canRefund: false,
          canRefundPermission: false,
          canWithdrawPermission: false,
          canResolveDiscrepancy: false,
        },
      }),
    );

    render(<AlgaPayInvoiceTimelinePanel invoiceId={INVOICE_UUID} isFinalized={true} />);
    await screen.findByTestId('algapay-invoice-timeline-panel');
    expect(document.getElementById('algapay-invoice-refund-button')).toBeNull();
  });
});
