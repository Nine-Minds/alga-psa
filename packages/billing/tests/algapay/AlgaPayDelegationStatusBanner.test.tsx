/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';
import type { AlgaPayInvoiceDelegationSummary } from '../../src/actions/algapayDelegationActions';

const flagState = vi.hoisted(() => ({ enabled: false }));
const actionsMock = vi.hoisted(() => ({
  getAlgaPayInvoiceDelegationStatusAction: vi.fn(),
  withdrawAlgaPayInvoiceDelegationAction: vi.fn(),
  renewAlgaPayInvoiceDelegationAction: vi.fn(),
  refreshAlgaPayInvoiceDelegationStatusAction: vi.fn(),
  acknowledgeAlgaPayDelegationReconciliationAction: vi.fn(),
}));

vi.mock('@alga-psa/ui/hooks/useFeatureFlag', () => ({
  useFeatureFlag: () => ({ enabled: flagState.enabled, isLoading: false }),
}));

vi.mock('../../src/actions/algapayDelegationActions', () => actionsMock);

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({
    t: (_key: string, opts?: Record<string, unknown> | string) =>
      typeof opts === 'string'
        ? opts
        : typeof opts?.defaultValue === 'string'
          ? opts.defaultValue
          : _key,
    i18n: { language: 'en-US', resolvedLanguage: 'en-US' },
  }),
  useFormatters: () => ({ locale: 'en-US' }),
}));

import AlgaPayDelegationStatusBanner from '../../src/components/billing-dashboard/invoicing/AlgaPayDelegationStatusBanner';

const INVOICE_UUID = '11111111-1111-4111-8111-111111111111';

function makeSummary(
  overrides: Partial<AlgaPayInvoiceDelegationSummary> = {},
): AlgaPayInvoiceDelegationSummary {
  return {
    state: 'open',
    revision: 2,
    currencyCode: 'EUR',
    effectiveBalanceMinor: 12500,
    pendingBalanceMinor: null,
    localBalanceDueMinor: 12500,
    balancesDiverged: false,
    authorityExpiresAt: '2027-01-15T00:00:00.000Z',
    authorityExpired: false,
    hasActiveReservation: false,
    pendingAction: null,
    blockedReason: null,
    reconciliationRequired: false,
    unresolvedMismatchCount: 0,
    unresolvedMismatchReasons: [],
    lastReconciledAt: '2026-12-15T10:00:00.000Z',
    canWithdrawPermission: true,
    canWithdraw: true,
    withdrawBlockedReason: null,
    canRenewPermission: true,
    canRenew: false,
    renewalBlockedReason: null,
    canReconcilePermission: true,
    ...overrides,
  };
}

describe('AlgaPayDelegationStatusBanner', () => {
  beforeEach(() => {
    flagState.enabled = false;
    Object.values(actionsMock).forEach((fn) => fn.mockReset());
  });

  afterEach(() => {
    cleanup();
  });

  it('renders nothing and fires zero server queries when alga-pay feature flag is off', () => {
    flagState.enabled = false;
    const { container } = render(
      <AlgaPayDelegationStatusBanner invoiceId={INVOICE_UUID} isFinalized={true} />,
    );
    expect(container.firstChild).toBeNull();
    expect(actionsMock.getAlgaPayInvoiceDelegationStatusAction).not.toHaveBeenCalled();
  });

  it('renders nothing for non-delegated invoices when alga-pay feature flag is on', async () => {
    flagState.enabled = true;
    actionsMock.getAlgaPayInvoiceDelegationStatusAction.mockResolvedValue(null);

    const { container } = render(
      <AlgaPayDelegationStatusBanner invoiceId={INVOICE_UUID} isFinalized={true} />,
    );
    await waitFor(() =>
      expect(actionsMock.getAlgaPayInvoiceDelegationStatusAction).toHaveBeenCalledWith(INVOICE_UUID),
    );
    expect(container.firstChild).toBeNull();
  });

  it('displays effective vs. pending balance using invoice currency and never shows raw UUIDs', async () => {
    flagState.enabled = true;
    actionsMock.getAlgaPayInvoiceDelegationStatusAction.mockResolvedValue(
      makeSummary({
        currencyCode: 'EUR',
        effectiveBalanceMinor: 12500,
        pendingBalanceMinor: 9500,
        localBalanceDueMinor: 9500,
        balancesDiverged: true,
        pendingAction: 'amend_pending',
      }),
    );

    render(<AlgaPayDelegationStatusBanner invoiceId={INVOICE_UUID} isFinalized={true} />);

    const banner = await screen.findByTestId('algapay-delegation-status-banner');
    expect(banner).toHaveTextContent('€125.00');
    expect(banner).toHaveTextContent('€95.00');
    expect(banner).toHaveTextContent(/balance update is queued/i);
    expect(banner.textContent).not.toContain(INVOICE_UUID);
  });

  it('displays active attempt reservation, outside-payment reconciliation hold, and disabled Renew button at authority expiry', async () => {
    flagState.enabled = true;
    actionsMock.getAlgaPayInvoiceDelegationStatusAction.mockResolvedValue(
      makeSummary({
        state: 'expired',
        authorityExpired: true,
        hasActiveReservation: true,
        reconciliationRequired: true,
        unresolvedMismatchCount: 1,
        unresolvedMismatchReasons: ['outside_payment_active_reservation'],
        effectiveBalanceMinor: 12500,
        pendingBalanceMinor: 0,
        localBalanceDueMinor: 0,
        balancesDiverged: true,
        canWithdraw: false,
        withdrawBlockedReason: 'An active AlgaPay collection attempt is in progress.',
        canRenew: false,
        renewalBlockedReason:
          'Cannot renew AlgaPay collection authority until the outside payment discrepancy has been reconciled.',
      }),
    );

    render(<AlgaPayDelegationStatusBanner invoiceId={INVOICE_UUID} isFinalized={true} />);

    await screen.findByTestId('algapay-delegation-status-banner');
    expect(screen.getByText(/collection attempt is in progress/i)).toBeInTheDocument();
    expect(screen.getByText(/Reconciliation required before collection authority can be renewed/i)).toBeInTheDocument();
    expect(screen.getByText(/Outside payment recorded while an AlgaPay collection attempt was active/i)).toBeInTheDocument();
    expect(screen.getByText(/collection authority has expired/i)).toBeInTheDocument();

    const renewBtn = document.getElementById('algapay-delegation-renew-button') as HTMLButtonElement;
    const withdrawBtn = document.getElementById('algapay-delegation-withdraw-button') as HTMLButtonElement;
    expect(renewBtn).toBeDisabled();
    expect(withdrawBtn).toBeDisabled();
  });

  it('allows staff to refresh status, reconcile a discrepancy, and queue withdrawal with a reason', async () => {
    flagState.enabled = true;
    actionsMock.getAlgaPayInvoiceDelegationStatusAction.mockResolvedValue(
      makeSummary({
        reconciliationRequired: true,
        unresolvedMismatchCount: 1,
        unresolvedMismatchReasons: ['outside_payment_authority_expired'],
      }),
    );
    actionsMock.refreshAlgaPayInvoiceDelegationStatusAction.mockResolvedValue({
      summary: makeSummary({ reconciliationRequired: true }),
    });
    actionsMock.acknowledgeAlgaPayDelegationReconciliationAction.mockResolvedValue({
      summary: makeSummary({ reconciliationRequired: false, unresolvedMismatchCount: 0 }),
    });
    actionsMock.withdrawAlgaPayInvoiceDelegationAction.mockResolvedValue({
      summary: makeSummary({ pendingAction: 'withdraw_pending', canWithdraw: false }),
    });

    const onUpdated = vi.fn();
    render(
      <AlgaPayDelegationStatusBanner
        invoiceId={INVOICE_UUID}
        isFinalized={true}
        onDelegationUpdated={onUpdated}
      />,
    );

    await screen.findByTestId('algapay-delegation-status-banner');

    // Refresh
    fireEvent.click(document.getElementById('algapay-delegation-refresh-button')!);
    await waitFor(() =>
      expect(actionsMock.refreshAlgaPayInvoiceDelegationStatusAction).toHaveBeenCalledWith(INVOICE_UUID),
    );

    // Reconcile dialog
    fireEvent.click(document.getElementById('algapay-delegation-reconcile-button')!);
    fireEvent.change(document.getElementById('algapay-delegation-reconcile-note')!, {
      target: { value: 'Verified outside check against ledger' },
    });
    fireEvent.click(document.getElementById('algapay-delegation-reconcile-confirm')!);
    await waitFor(() =>
      expect(actionsMock.acknowledgeAlgaPayDelegationReconciliationAction).toHaveBeenCalledWith({
        invoiceId: INVOICE_UUID,
        resolutionNote: 'Verified outside check against ledger',
      }),
    );

    // Withdraw dialog
    fireEvent.click(document.getElementById('algapay-delegation-withdraw-button')!);
    fireEvent.change(document.getElementById('algapay-delegation-withdraw-reason')!, {
      target: { value: 'Customer paying by wire' },
    });
    fireEvent.click(document.getElementById('algapay-delegation-withdraw-confirm')!);
    await waitFor(() =>
      expect(actionsMock.withdrawAlgaPayInvoiceDelegationAction).toHaveBeenCalledWith({
        invoiceId: INVOICE_UUID,
        reason: 'Customer paying by wire',
      }),
    );
    expect(onUpdated).toHaveBeenCalled();
  });
});
