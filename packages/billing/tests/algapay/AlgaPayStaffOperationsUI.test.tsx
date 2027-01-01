/**
 * @vitest-environment jsdom
 *
 * S14 — Billing -> Payments staff operations UI tests:
 *  - useAlgaPayPermission flag-off silence vs Admin & Finance permission separation
 *  - Sync health & operational alerts banners (stale sync, pending command age, stuck confirmations, disputes, conflicts)
 *  - Collections states (upcoming, ACH pending without dunning, settled, failed recovery, returned, disputed, refunded) + fee ledger
 *  - Refund & Withdraw modal flows with required reason
 *  - Payouts table + detail Drawer with gross/fee/net and readable linked invoices/clients
 *  - Manual review queue (wrong currency expected vs actual, resolution history with staff display names, Resolve dialog)
 *  - Zero raw UUIDs in rendered DOM & CE independence (zero @enterprise or ee/ imports)
 */
import React from 'react';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom';
import type { AlgaPayOperationsOverview } from '../../src/services/algapay/operationsReadModel';

const checkPermsMock = vi.hoisted(() => vi.fn());
const connActionsMock = vi.hoisted(() => ({
  getAlgaPayConnectionStatusAction: vi.fn(),
  listAlgaPayMerchantMappingsAction: vi.fn(),
  startAlgaPayConnectionAction: vi.fn(),
  pollAlgaPayConnectionAction: vi.fn(),
  refreshAlgaPayConnectionAction: vi.fn(),
  reauthorizeAlgaPayConnectionAction: vi.fn(),
  revokeAlgaPayConnectionAction: vi.fn(),
  retryAlgaPayRemoteRevokeAction: vi.fn(),
  setDefaultAlgaPayMerchantAction: vi.fn(),
  initiateAlgaPayTransferAction: vi.fn(),
  reconcileAlgaPayTransferAction: vi.fn(),
}));
const opsActionsMock = vi.hoisted(() => ({
  getAlgaPayOperationsOverviewAction: vi.fn(),
  getAlgaPayInvoiceTimelineAction: vi.fn(),
  resolveAlgaPayReviewDiscrepancyAction: vi.fn(),
  refundAlgaPayPaymentAction: vi.fn(),
}));
const delegationActionsMock = vi.hoisted(() => ({
  withdrawAlgaPayInvoiceDelegationAction: vi.fn(),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  useSearchParams: () => new URLSearchParams(window.location.search),
}));
vi.mock('@alga-psa/auth/actions/permissionActions', () => ({
  checkCurrentUserPermissions: (...args: unknown[]) => checkPermsMock(...args),
}));
vi.mock('../../src/actions/algapayConnectionActions', () => connActionsMock);
vi.mock('@alga-psa/ui/hooks/useFeatureFlag', () => ({
  useFeatureFlag: () => ({ enabled: true, resolved: true, loading: false }),
}));

vi.mock('../../src/actions/algapayAdjustmentActions', () => {
  const closed = () => Promise.resolve({
    actionError: 'AlgaPay adjustments are disabled for this account.',
    messageKey: 'msp/billing:payments.adjustments.disabled',
  });
  return { discoverAlgaPayInvoiceAdjustmentsAction: closed, discoverAlgaPayCollectionsAdjustmentsAction: closed };
});

vi.mock('../../src/actions/algapayOperationsActions', () => opsActionsMock);
vi.mock('../../src/actions/algapayDelegationActions', () => delegationActionsMock);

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

import AlgaPayPaymentsTab from '../../src/components/billing-dashboard/payments/AlgaPayPaymentsTab';
import { useAlgaPayPermission } from '../../src/components/billing-dashboard/payments/useAlgaPayPermission';
import {
  formatMinorToMajorInput,
  getCurrencyMinorUnitDigits,
  parseMajorUnitsToMinor,
} from '../../src/components/billing-dashboard/payments/algaPayFormatting';

const INV_1_UUID = '11111111-1111-4111-8111-111111111111';
const INV_2_UUID = '22222222-2222-4222-8222-222222222222';
const INV_3_UUID = '33333333-3333-4333-8333-333333333333';
const DISC_1_UUID = '44444444-4444-4444-8444-444444444444';
const ACTOR_UUID = '55555555-5555-4555-8555-555555555555';

function makeOverview(): AlgaPayOperationsOverview {
  return {
    observedAt: '2026-12-16T15:00:00Z',
    hasConnection: true,
    syncHealth: {
      connectionStatus: 'ready',
      connectionHealth: 'degraded',
      merchantDisplayName: 'Northwind MSP',
      usable: true,
      staleSync: true,
      lastSyncAt: '2026-12-16T14:00:00Z',
      lastPolledAt: '2026-12-16T14:10:00Z',
      lastSequence: 42,
      oldestPendingCommandAgeMs: 900_000, // 15m
      pendingCommands: 2,
      inFlightCommands: 0,
      parkedForCorrectionCommands: 1,
      expiredAuthorityCount: 1,
      expiringSoonAuthorityCount: 2,
      nearestAuthorityExpiresAt: '2026-12-16T18:00:00Z',
      stuckConfirmationCount: 1,
      oldestStuckConfirmationAgeMs: 1_800_000, // 30m
      reconciliationDiscrepancyCount: 2,
      openReviewDiscrepancies: 1,
      quarantinedEvents: 1,
      repairRequired: false,
      writerFenced: false,
      unknownFinancialSchemaBlocked: false,
      remoteRevokeNeedsReconciliation: false,
      refundsCapabilityEnabled: true,
      connections: [],
    },
    alerts: [
      {
        id: 'alert-open-discrepancies',
        kind: 'open_discrepancy',
        severity: 'error',
        count: 1,
        title: '1 reconciliation conflict require review',
        detail: 'Quarantined wrong currency conflict awaiting manual review.',
        targetTab: 'review-queue',
      },
      {
        id: 'alert-open-disputes',
        kind: 'open_dispute',
        severity: 'error',
        count: 1,
        title: '1 open payment dispute',
        detail: 'Dispute evidence response required before 2026-12-22.',
        targetTab: 'collections',
        invoiceId: INV_2_UUID,
        invoiceNumber: 'INV-2026-002',
        clientName: 'Contoso GmbH',
        evidenceDueBy: '2026-12-22T23:59:59Z',
      },
      {
        id: 'alert-stale-sync',
        kind: 'stale_sync',
        severity: 'warning',
        count: 1,
        title: 'AlgaPay sync is stale or degraded',
        detail: 'Recent payment and payout updates may be delayed until sync recovers.',
        targetTab: 'connection',
      },
    ],
    collections: [
      {
        itemKey: 'processing:ach-1',
        status: 'processing',
        invoiceId: INV_1_UUID,
        invoiceNumber: 'INV-2026-001',
        clientName: 'Fabrikam AG',
        delegationState: 'collection_pending',
        paymentReference: 'pay_ach_pending_1',
        transactionReference: 'txn_ach_1',
        method: 'ach_debit',
        amountMinor: 250000,
        feeAmountMinor: 0,
        currencyCode: 'EUR',
        occurredAt: '2026-12-16T12:00:00Z',
        dueDate: '2026-12-30',
        scheduledAutopay: true,
        hasActiveReservation: false,
        achPendingSuppressesDunning: true,
        failureCode: null,
        failureDetail: null,
        recoveryStatus: null,
        disputeStatus: null,
        disputeReason: null,
        disputeEvidenceDueBy: null,
        refundedAmountMinor: 0,
        alreadyRefundedOrReversedMinor: 0,
        pendingRefundMinor: 0,
        remainingRefundableMinor: 0,
        canRefund: false,
        canWithdraw: false,
      },
      {
        itemKey: 'settled:card-2',
        status: 'settled',
        invoiceId: INV_2_UUID,
        invoiceNumber: 'INV-2026-002',
        clientName: 'Contoso GmbH',
        delegationState: 'paid',
        paymentReference: 'pay_settled_2',
        transactionReference: 'txn_settled_2',
        method: 'card',
        amountMinor: 120000,
        feeAmountMinor: 3510,
        currencyCode: 'EUR',
        occurredAt: '2026-12-15T10:00:00Z',
        dueDate: '2026-12-20',
        scheduledAutopay: false,
        hasActiveReservation: false,
        achPendingSuppressesDunning: false,
        failureCode: null,
        failureDetail: null,
        recoveryStatus: null,
        disputeStatus: null,
        disputeReason: null,
        disputeEvidenceDueBy: null,
        refundedAmountMinor: 20000,
        alreadyRefundedOrReversedMinor: 25000,
        pendingRefundMinor: 15000,
        remainingRefundableMinor: 80000,
        canRefund: true,
        canWithdraw: false,
      },
      {
        itemKey: 'failed:card-3',
        status: 'failed',
        invoiceId: INV_3_UUID,
        invoiceNumber: 'INV-2026-003',
        clientName: 'Alpine Systems',
        delegationState: 'open',
        paymentReference: 'pay_failed_3',
        transactionReference: 'txn_failed_3',
        method: 'card',
        amountMinor: 50000,
        feeAmountMinor: 0,
        currencyCode: 'EUR',
        occurredAt: '2026-12-14T09:00:00Z',
        dueDate: '2026-12-25',
        scheduledAutopay: false,
        hasActiveReservation: false,
        achPendingSuppressesDunning: false,
        failureCode: 'insufficient_funds',
        failureDetail: 'Card declined due to insufficient funds',
        recoveryStatus: 'needs_recovery',
        disputeStatus: null,
        disputeReason: null,
        disputeEvidenceDueBy: null,
        refundedAmountMinor: 0,
        alreadyRefundedOrReversedMinor: 0,
        pendingRefundMinor: 0,
        remainingRefundableMinor: 0,
        canRefund: false,
        canWithdraw: true,
      },
    ],
    feeSummary: [
      {
        currencyCode: 'EUR',
        processingMinor: 3510,
        returnMinor: 500,
        disputeMinor: 1500,
        payoutMinor: 0,
        totalMinor: 5510,
        recordCount: 3,
      },
    ],
    feeRecords: [],
    payouts: [
      {
        payoutId: 'po_eu_001',
        status: 'paid',
        currencyCode: 'EUR',
        grossAmountMinor: 120000,
        feeAmountMinor: 3510,
        netAmountMinor: 116490,
        arrivalDate: '2026-12-17',
        paidAt: '2026-12-17T08:00:00Z',
        failureReason: null,
        paymentCount: 1,
        linkedPayments: [
          {
            paymentReference: 'pay_settled_2',
            transactionReference: 'txn_settled_2',
            invoiceId: INV_2_UUID,
            invoiceNumber: 'INV-2026-002',
            clientName: 'Contoso GmbH',
            amountMinor: 120000,
            currencyCode: 'EUR',
          },
        ],
      },
      {
        payoutId: 'po_eu_002',
        status: 'failed',
        currencyCode: 'EUR',
        grossAmountMinor: 80000,
        feeAmountMinor: 2000,
        netAmountMinor: 78000,
        arrivalDate: '2026-12-18',
        paidAt: null,
        failureReason: 'Destination bank account closed',
        paymentCount: 0,
        linkedPayments: [],
      },
    ],
    reviewQueue: [
      {
        discrepancyId: DISC_1_UUID,
        status: 'open',
        conflictKind: 'currency',
        invoiceId: INV_3_UUID,
        invoiceNumber: 'INV-2026-003',
        clientName: 'Alpine Systems',
        transactionReference: 'txn_wrong_ccy_1',
        expectedAmountMinor: 50000,
        actualAmountMinor: 50000,
        expectedCurrency: 'EUR',
        actualCurrency: 'GBP',
        detail: 'Incoming payment currency GBP disagrees with invoice currency EUR.',
        createdAt: '2026-12-16T11:00:00Z',
        resolvedAt: null,
        resolvedByName: null,
        history: [
          {
            action: 'detected',
            at: '2026-12-16T11:00:00Z',
            actorName: 'System',
            note: 'Quarantined wrong-currency settlement event.',
          },
        ],
      },
      {
        discrepancyId: '66666666-6666-4666-8666-666666666666',
        status: 'open',
        conflictKind: 'overpayment',
        invoiceId: INV_2_UUID,
        invoiceNumber: 'INV-2026-002',
        clientName: 'Contoso GmbH',
        transactionReference: 'txn_overpay_1',
        expectedAmountMinor: 40000,
        actualAmountMinor: 45000,
        expectedCurrency: null,
        actualCurrency: 'EUR',
        detail: 'Incoming payment exceeded remaining balance.',
        createdAt: '2026-12-16T11:30:00Z',
        resolvedAt: null,
        resolvedByName: null,
        history: [],
      },
    ],
    summaryCounts: {
      upcoming: 0,
      processing: 1,
      settled: 1,
      failed: 1,
      returned: 0,
      disputed: 0,
      refunded: 0,
      openDiscrepancies: 1,
      resolvedDiscrepancies: 0,
      openDisputes: 1,
      payoutCount: 2,
      failedPayoutCount: 1,
    },
  };
}

// A list keeps its filters in the page address, so no test may see those of the one before.
beforeEach(() => window.history.replaceState(null, '', '/'));

describe('S14: useAlgaPayPermission', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('fires zero permission queries when alga-pay flag is off', () => {
    const { result } = renderHook(() => useAlgaPayPermission(false));
    expect(result.current).toEqual({
      canManageConnection: false,
      canRefund: false,
      canWithdraw: false,
      canResolveDiscrepancy: false,
      canViewPayments: false,
      loaded: true,
    });
    expect(checkPermsMock).not.toHaveBeenCalled();
  });

  it('grants Finance operational view/refund/withdraw/resolve access without connection management', async () => {
    checkPermsMock.mockResolvedValue([
      { resource: 'algapay', action: 'manage_connection', granted: false },
      { resource: 'algapay', action: 'refund', granted: true },
      { resource: 'algapay', action: 'withdraw', granted: true },
      { resource: 'invoice', action: 'read', granted: true },
      { resource: 'billing', action: 'read', granted: true },
      { resource: 'invoice', action: 'update', granted: true },
      { resource: 'billing', action: 'update', granted: true },
    ]);

    const { result } = renderHook(() => useAlgaPayPermission(true));
    await waitFor(() => expect(result.current.loaded).toBe(true));

    expect(result.current.canManageConnection).toBe(false);
    expect(result.current.canViewPayments).toBe(true);
    expect(result.current.canRefund).toBe(true);
    expect(result.current.canWithdraw).toBe(true);
    expect(result.current.canResolveDiscrepancy).toBe(true);
  });
});

describe('S14: Billing -> Payments Staff Operations UI', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
  });

  it('preserves Collections on a failed read and clears it after operations access is denied to an admin', async () => {
    const read = opsActionsMock.getAlgaPayOperationsOverviewAction;
    read.mockResolvedValueOnce({
      overview: makeOverview(),
      permissions: { canManageConnection: true, canRefund: true, canWithdraw: true, canResolveDiscrepancy: true },
    }).mockRejectedValueOnce(new Error('connection interrupted')).mockResolvedValueOnce({ permissionError: 'Access denied' });
    connActionsMock.getAlgaPayConnectionStatusAction.mockResolvedValueOnce(null);
    connActionsMock.listAlgaPayMerchantMappingsAction.mockResolvedValueOnce([]);
    const { container } = render(<AlgaPayPaymentsTab initialSection="collections" />);
    await screen.findByText('INV-2026-001');
    const refresh = container.querySelector<HTMLButtonElement>('#algapay-operations-refresh-button');
    if (!refresh) throw new Error('Operations refresh is unavailable');
    fireEvent.click(refresh);
    const retry = await screen.findByRole('button', { name: 'payments.adjustments.retryPaymentRefresh' });
    expect(screen.getByText('INV-2026-001')).toBeInTheDocument();
    fireEvent.click(retry);
    await waitFor(() => expect(screen.queryByText('INV-2026-001')).not.toBeInTheDocument());
    expect(retry).not.toBeInTheDocument();
    expect(read).toHaveBeenCalledTimes(3);
  });

  it('separates Finance from Admin: Finance sees Collections, Payouts, Review Queue, Sync Health & Alerts without calling connection management actions or seeing Connection tab', async () => {
    opsActionsMock.getAlgaPayOperationsOverviewAction.mockResolvedValue({
      overview: makeOverview(),
      permissions: {
        canManageConnection: false,
        canRefund: true,
        canWithdraw: true,
        canResolveDiscrepancy: true,
      },
    });
    opsActionsMock.refundAlgaPayPaymentAction.mockResolvedValue({
      commandId: 'cmd-1',
      idempotencyKey: 'ap_refund_1',
      invoiceId: INV_2_UUID,
      paymentId: 'pay_settled_2',
      amountMinor: 40000,
      currencyCode: 'EUR',
      remainingRefundableMinor: 60000,
    });
    delegationActionsMock.withdrawAlgaPayInvoiceDelegationAction.mockResolvedValue({
      summary: { state: 'open' },
    });
    opsActionsMock.resolveAlgaPayReviewDiscrepancyAction.mockResolvedValue({
      discrepancy: {
        ...makeOverview().reviewQueue[0],
        status: 'resolved',
        resolvedAt: '2026-12-16T15:05:00Z',
        resolvedByName: 'Casey Finance',
        history: [
          ...makeOverview().reviewQueue[0].history,
          {
            action: 'staff_resolved',
            at: '2026-12-16T15:05:00Z',
            actorName: 'Casey Finance',
            note: 'Verified GBP refund in merchant console',
          },
        ],
      },
    });

    const { container } = render(
      <AlgaPayPaymentsTab
        canManageConnection={false}
        canRefund={true}
        canWithdraw={true}
        canResolveDiscrepancy={true}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText('AlgaPay sync health')).toBeInTheDocument();
    });

    // Connection actions must NEVER be called for non-admin Finance staff
    expect(connActionsMock.getAlgaPayConnectionStatusAction).not.toHaveBeenCalled();
    expect(connActionsMock.listAlgaPayMerchantMappingsAction).not.toHaveBeenCalled();
    expect(screen.queryByRole('tab', { name: /Connection/i })).not.toBeInTheDocument();

    // Sync health metrics & operational alerts visible
    expect(screen.getByText('Stale sync')).toBeInTheDocument();
    expect(screen.getByText(/15m/)).toBeInTheDocument(); // oldest pending command age
    expect(screen.getByText(/1 open payment dispute/i)).toBeInTheDocument();
    expect(screen.getByText(/1 reconciliation conflict/i)).toBeInTheDocument();

    // Collections: ACH pending without dunning, settled with EUR fees, failed with recovery badge
    expect(screen.getByText('INV-2026-001')).toBeInTheDocument();
    expect(screen.getByText(/Pending ACH — reminders & checkout suppressed/i)).toBeInTheDocument();
    expect(screen.getByText('INV-2026-002')).toBeInTheDocument();
    expect(screen.getByText('Contoso GmbH')).toBeInTheDocument();
    expect(screen.getByText(/insufficient_funds/i)).toBeInTheDocument();
    expect(screen.getByText('Needs recovery')).toBeInTheDocument();
    expect(screen.getByText('Separate AlgaPay fee totals')).toBeInTheDocument();
    expect(screen.getByText(/€55\.10/)).toBeInTheDocument();

    // Zero raw UUIDs anywhere in visible DOM
    for (const uuid of [INV_1_UUID, INV_2_UUID, INV_3_UUID, DISC_1_UUID, ACTOR_UUID]) {
      expect(container.textContent).not.toContain(uuid);
    }

    // Issue partial refund from collections row (verifying reversed + pending + remaining match Timeline dialog)
    fireEvent.click(await screen.findByRole('button', { name: /^Refund$/i }));
    const refundDialog = await screen.findByRole('dialog');
    expect(within(refundDialog).getByText(/€250\.00/)).toBeInTheDocument(); // alreadyRefundedOrReversedMinor
    expect(within(refundDialog).getByText(/€150\.00/)).toBeInTheDocument(); // pendingRefundMinor
    expect(within(refundDialog).getByText(/€800\.00/)).toBeInTheDocument(); // remainingRefundableMinor
    const amountInput = within(refundDialog).getByLabelText(/Refund amount \(EUR\)/i);
    fireEvent.change(amountInput, { target: { value: '400.00' } });
    const reasonInput = within(refundDialog).getByLabelText(/Reason/i);
    fireEvent.change(reasonInput, { target: { value: 'Partial SLA credit approved' } });
    fireEvent.click(within(refundDialog).getByRole('button', { name: /Confirm refund/i }));

    await waitFor(() => {
      expect(opsActionsMock.refundAlgaPayPaymentAction).toHaveBeenCalledWith({
        invoiceId: INV_2_UUID,
        paymentId: 'pay_settled_2',
        transactionId: 'txn_settled_2',
        amountMinor: 40000,
        reason: 'Partial SLA credit approved',
      });
    });

    // Switch to Payouts tab and open Payout detail drawer
    const payoutsTab = screen.getByRole('tab', { name: /Payouts/i });
    fireEvent.mouseDown(payoutsTab);
    fireEvent.click(payoutsTab);

    await waitFor(() => {
      expect(screen.getByText('po_eu_001')).toBeInTheDocument();
    });
    expect(screen.getByText('Destination bank account closed')).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole('button', { name: /View details/i })[0]);

    await waitFor(() => {
      expect(screen.getByText(/Included invoices & payments/i)).toBeInTheDocument();
    });
    expect(screen.getByText('INV-2026-002')).toBeInTheDocument();
    expect(screen.getByText('Contoso GmbH')).toBeInTheDocument();
    fireEvent.click(document.getElementById('algapay-payout-detail-close')!);

    // Switch to Review Queue via alert jump button and resolve wrong-currency discrepancy
    fireEvent.click(screen.getByRole('button', { name: /Open review queue/i }));

    await waitFor(() => {
      expect(screen.getByText('Currency mismatch')).toBeInTheDocument();
    });
    expect(screen.getByText(/€500\.00 \(EUR\)/)).toBeInTheDocument();
    expect(screen.getByText(/£500\.00 \(GBP\)/)).toBeInTheDocument();
    expect(screen.getByText(/Quarantined wrong-currency settlement event/i)).toBeInTheDocument();
    // Paired currency fallback when expectedCurrency is null but actualCurrency is present
    expect(screen.getByText(/€400\.00 \(EUR\)/)).toBeInTheDocument();
    expect(screen.getByText(/€450\.00 \(EUR\)/)).toBeInTheDocument();

    fireEvent.click(screen.getAllByRole('button', { name: /^Resolve$/i })[0]);
    const resolveDialog = await screen.findByRole('dialog');
    fireEvent.change(within(resolveDialog).getByLabelText(/Resolution note/i), {
      target: { value: 'Verified GBP refund in merchant console' },
    });
    fireEvent.click(within(resolveDialog).getByRole('button', { name: /Mark resolved/i }));

    await waitFor(() => {
      expect(opsActionsMock.resolveAlgaPayReviewDiscrepancyAction).toHaveBeenCalledWith({
        discrepancyId: DISC_1_UUID,
        resolutionNote: 'Verified GBP refund in merchant console',
      });
    });

    // Still zero raw UUIDs anywhere
    for (const uuid of [INV_1_UUID, INV_2_UUID, INV_3_UUID, DISC_1_UUID, ACTOR_UUID]) {
      expect(container.textContent).not.toContain(uuid);
    }
  });

  it('CE independence: S14 services, actions, and components have zero @enterprise or ee/ imports', () => {
    const filesToCheck = [
      path.resolve(__dirname, '../../src/services/algapay/refundHandlers.ts'),
      path.resolve(__dirname, '../../src/services/algapay/operationsReadModel.ts'),
      path.resolve(__dirname, '../../src/actions/algapayOperationsActions.ts'),
      path.resolve(__dirname, '../../src/actions/algapayDelegationActions.ts'),
      path.resolve(__dirname, '../../src/components/billing-dashboard/invoicing/AlgaPayInvoiceTimelinePanel.tsx'),
      ...fs
        .readdirSync(path.resolve(__dirname, '../../src/components/billing-dashboard/payments'))
        .filter((f) => /\.tsx?$/.test(f))
        .map((f) => path.resolve(__dirname, '../../src/components/billing-dashboard/payments', f)),
    ];

    for (const file of filesToCheck) {
      const content = fs.readFileSync(file, 'utf8');
      expect(content, `${file} must not import from @enterprise`).not.toMatch(/['"]@enterprise/);
      expect(content, `${file} must not import from ee/`).not.toMatch(/['"][./]*ee\//);
    }
  });

  it('derives minor-unit precision for multi-currency refund inputs via @alga-psa/core', () => {
    expect(getCurrencyMinorUnitDigits('usd')).toBe(2);
    expect(getCurrencyMinorUnitDigits('JPY')).toBe(0);
    expect(getCurrencyMinorUnitDigits('KWD')).toBe(3);
    expect(getCurrencyMinorUnitDigits('INVALID')).toBe(2);

    expect(formatMinorToMajorInput(1234, 'USD')).toBe('12.34');
    expect(formatMinorToMajorInput(1234, 'JPY')).toBe('1234');
    expect(formatMinorToMajorInput(1234, 'KWD')).toBe('1.234');

    expect(parseMajorUnitsToMinor('12.34', 'USD')).toBe(1234);
    expect(parseMajorUnitsToMinor('1234', 'JPY')).toBe(1234);
    expect(parseMajorUnitsToMinor('12.34', 'JPY')).toBeNull();
    expect(parseMajorUnitsToMinor('1.234', 'KWD')).toBe(1234);
  });
});
