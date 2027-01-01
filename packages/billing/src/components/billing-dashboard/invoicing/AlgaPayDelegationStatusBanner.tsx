'use client';

import React, { useEffect, useState } from 'react';
import type { TFunction } from 'i18next';
import { formatCurrencyFromMinorUnits } from '@alga-psa/core';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Button } from '@alga-psa/ui/components/Button';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
import { Input } from '@alga-psa/ui/components/Input';
import { useFeatureFlag } from '@alga-psa/ui/hooks/useFeatureFlag';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import {
  acknowledgeAlgaPayDelegationReconciliationAction,
  getAlgaPayInvoiceDelegationStatusAction,
  refreshAlgaPayInvoiceDelegationStatusAction,
  renewAlgaPayInvoiceDelegationAction,
  withdrawAlgaPayInvoiceDelegationAction,
  type AlgaPayInvoiceDelegationSummary,
} from '../../../actions/algapayDelegationActions';
import type { AlgaPayRepaymentWaitReason } from '../../../services/algapay/repaymentWait';

export interface AlgaPayDelegationStatusBannerProps {
  invoiceId: string;
  isFinalized: boolean;
  readOnly?: boolean;
  refreshKey?: number;
  onDelegationUpdated?: () => void;
}

function isActionError(value: unknown): boolean {
  return isActionMessageError(value) || isActionPermissionError(value);
}

function formatDelegationStateLabel(state: string, t: TFunction): string {
  switch (state.toLowerCase()) {
    case 'pending':
      return t('invoicePreview.algapay.states.provisioning', { defaultValue: 'Provisioning' });
    case 'open':
      return t('invoicePreview.algapay.states.active', { defaultValue: 'Active' });
    case 'partially_paid':
      return t('invoicePreview.algapay.states.partiallyPaid', { defaultValue: 'Partially paid' });
    case 'collection_pending':
      return t('invoicePreview.algapay.states.collectionInProgress', { defaultValue: 'Collection in progress' });
    case 'paid':
      return t('invoicePreview.algapay.states.paid', { defaultValue: 'Paid' });
    case 'expired':
      return t('invoicePreview.algapay.states.authorityExpired', { defaultValue: 'Authority expired' });
    case 'withdrawn':
      return t('invoicePreview.algapay.states.withdrawn', { defaultValue: 'Withdrawn' });
    default:
      return state;
  }
}

function formatMismatchReasonLabel(code: string, t: TFunction): string {
  switch (code) {
    case 'outside_payment_active_reservation':
      return t('invoicePreview.algapay.mismatchReasons.activeReservation', {
        defaultValue: 'Outside payment recorded while an AlgaPay collection attempt was active',
      });
    case 'outside_payment_overpayment':
      return t('invoicePreview.algapay.mismatchReasons.overpayment', {
        defaultValue: 'Outside payment exceeded the remaining invoice balance',
      });
    case 'outside_payment_authority_expired':
      return t('invoicePreview.algapay.mismatchReasons.authorityExpired', {
        defaultValue: 'Outside payment recorded after AlgaPay collection authority expired',
      });
    case 'outside_payment_connection_unavailable':
      return t('invoicePreview.algapay.mismatchReasons.connectionUnavailable', {
        defaultValue: 'Outside payment recorded while AlgaPay connection was unavailable',
      });
    case 'outside_payment_remote_already_settled':
    case 'remote_already_settled':
      return t('invoicePreview.algapay.mismatchReasons.alreadySettled', {
        defaultValue: 'Invoice was already settled or collecting in AlgaPay',
      });
    case 'amend_below_paid':
      return t('invoicePreview.algapay.mismatchReasons.amendBelowPaid', {
        defaultValue: 'Local balance dropped below the amount already collected by AlgaPay',
      });
    default:
      return t('invoicePreview.algapay.mismatchReasons.other', {
        defaultValue: 'Local and AlgaPay balances require manual reconciliation',
      });
  }
}

function formatRepaymentWait(
  reason: AlgaPayRepaymentWaitReason, amount: string, t: TFunction,
): string {
  switch (reason) {
    case 'queued':
      return t('invoicePreview.algapay.repaymentWait.queued', {
        amount, defaultValue: 'A {{amount}} refund is waiting. Alga has queued it and will send it shortly.',
      });
    case 'closing_request':
      return t('invoicePreview.algapay.repaymentWait.closing_request', {
        amount, defaultValue: 'A {{amount}} refund is waiting. Alga is closing the old payment request and will send the refund once AlgaPay confirms it is closed.',
      });
    case 'active_payment':
      return t('invoicePreview.algapay.repaymentWait.active_payment', {
        amount, defaultValue: 'A {{amount}} refund is waiting. A payment on the old request is still in progress. Alga will close the request and send the refund when that payment finishes.',
      });
    case 'request_mismatch':
      return t('invoicePreview.algapay.repaymentWait.request_mismatch', {
        amount, defaultValue: 'A {{amount}} refund is waiting. The payment request in AlgaPay does not match this invoice, so the refund has not been sent. Check the request in AlgaPay.',
      });
    case 'close_not_permitted':
      return t('invoicePreview.algapay.repaymentWait.close_not_permitted', {
        amount, defaultValue: 'A {{amount}} refund is waiting. Alga is not permitted to close the old payment request. Reauthorize the AlgaPay connection with payment request permissions.',
      });
    case 'connection_unavailable':
      return t('invoicePreview.algapay.repaymentWait.connection_unavailable', {
        amount, defaultValue: 'A {{amount}} refund is waiting. AlgaPay cannot be reached through this connection. Check the AlgaPay connection if this continues.',
      });
    case 'refund_failed':
      return t('invoicePreview.algapay.repaymentWait.refund_failed', {
        amount, defaultValue: 'A {{amount}} refund failed. Retry the refund, or release collection of the unchanged balance.',
      });
    default:
      return t('invoicePreview.algapay.repaymentWait.needs_review', {
        amount, defaultValue: 'A {{amount}} refund is on hold and will not continue by itself. Review the payment before taking further action.',
      });
  }
}

/**
 * Staff-facing AlgaPay collection & balance consistency banner for delegated invoices.
 *
 * Strictly gated behind `alga-pay` (default false) and renders nothing (with zero queries)
 * when the flag is off or when the invoice is not delegated to AlgaPay.
 */
export const AlgaPayDelegationStatusBanner: React.FC<AlgaPayDelegationStatusBannerProps> = ({
  invoiceId,
  isFinalized,
  readOnly = false,
  refreshKey = 0,
  onDelegationUpdated,
}) => {
  const { enabled: algaPayEnabled } = useFeatureFlag('alga-pay', { defaultValue: false });
  const { t } = useTranslation('msp/invoicing');
  const { locale } = useFormatters();

  const [summary, setSummary] = useState<AlgaPayInvoiceDelegationSummary | null>(null);
  const [busyAction, setBusyAction] = useState<'refresh' | 'withdraw' | 'renew' | 'reconcile' | null>(null);
  const [feedback, setFeedback] = useState<{ type: 'error' | 'success'; message: string } | null>(null);

  const [withdrawDialogOpen, setWithdrawDialogOpen] = useState(false);
  const [withdrawReason, setWithdrawReason] = useState('');
  const [reconcileDialogOpen, setReconcileDialogOpen] = useState(false);
  const [reconcileNote, setReconcileNote] = useState('');

  useEffect(() => {
    let cancelled = false;
    if (!algaPayEnabled || !isFinalized || !invoiceId) {
      setSummary(null);
      return () => {
        cancelled = true;
      };
    }
    setFeedback(null);
    void (async () => {
      try {
        const result = await getAlgaPayInvoiceDelegationStatusAction(invoiceId);
        if (cancelled) return;
        if (isActionError(result) || !result) {
          setSummary(null);
          return;
        }
        setSummary(result as AlgaPayInvoiceDelegationSummary);
      } catch {
        if (!cancelled) setSummary(null);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [algaPayEnabled, isFinalized, invoiceId, refreshKey]);

  if (!algaPayEnabled || !isFinalized || !summary) {
    return null;
  }

  const formatAmount = (minor: number) =>
    formatCurrencyFromMinorUnits(minor, locale, summary.currencyCode);

  const normalizedState = summary.state.toLowerCase();
  const isTerminal = normalizedState === 'paid' || normalizedState === 'withdrawn';
  const showPendingBalance =
    summary.pendingBalanceMinor !== null ||
    summary.balancesDiverged ||
    summary.pendingAction === 'amend_pending' ||
    summary.pendingAction === 'withdraw_pending';

  const alertVariant: 'destructive' | 'warning' | 'info' =
    summary.reconciliationRequired || summary.hasActiveReservation
      ? 'warning'
      : summary.authorityExpired || summary.pendingAction === 'withdraw_pending'
        ? 'warning'
        : 'info';

  const wait = summary.repaymentWait;
  const formatWaitTime = (value: string) =>
    new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(value));

  const handleRefresh = async () => {
    setBusyAction('refresh');
    setFeedback(null);
    try {
      const result = await refreshAlgaPayInvoiceDelegationStatusAction(invoiceId);
      if (isActionError(result)) {
        setFeedback({ type: 'error', message: getErrorMessage(result) });
        return;
      }
      if ('summary' in result) {
        setSummary(result.summary);
        setFeedback({
          type: 'success',
          message: t('invoicePreview.algapay.statusRefreshed', {
            defaultValue: 'AlgaPay status refresh queued.',
          }),
        });
        onDelegationUpdated?.();
      }
    } catch (err) {
      setFeedback({ type: 'error', message: getErrorMessage(err) });
    } finally {
      setBusyAction(null);
    }
  };

  const handleWithdrawSubmit = async () => {
    if (!withdrawReason.trim()) return;
    setBusyAction('withdraw');
    setFeedback(null);
    try {
      const result = await withdrawAlgaPayInvoiceDelegationAction({
        invoiceId,
        reason: withdrawReason.trim(),
      });
      if (isActionError(result)) {
        setFeedback({ type: 'error', message: getErrorMessage(result) });
        return;
      }
      if ('summary' in result) {
        setSummary(result.summary);
        setWithdrawDialogOpen(false);
        setWithdrawReason('');
        setFeedback({
          type: 'success',
          message: t('invoicePreview.algapay.withdrawQueued', {
            defaultValue: 'AlgaPay withdrawal has been queued.',
          }),
        });
        onDelegationUpdated?.();
      }
    } catch (err) {
      setFeedback({ type: 'error', message: getErrorMessage(err) });
    } finally {
      setBusyAction(null);
    }
  };

  const handleRenew = async () => {
    setBusyAction('renew');
    setFeedback(null);
    try {
      const result = await renewAlgaPayInvoiceDelegationAction({ invoiceId });
      if (isActionError(result)) {
        setFeedback({ type: 'error', message: getErrorMessage(result) });
        return;
      }
      if ('summary' in result) {
        setSummary(result.summary);
        setFeedback({
          type: 'success',
          message: t('invoicePreview.algapay.renewQueued', {
            defaultValue: 'AlgaPay collection authority renewal has been queued.',
          }),
        });
        onDelegationUpdated?.();
      }
    } catch (err) {
      setFeedback({ type: 'error', message: getErrorMessage(err) });
    } finally {
      setBusyAction(null);
    }
  };

  const handleReconcileSubmit = async () => {
    if (!reconcileNote.trim()) return;
    setBusyAction('reconcile');
    setFeedback(null);
    try {
      const result = await acknowledgeAlgaPayDelegationReconciliationAction({
        invoiceId,
        resolutionNote: reconcileNote.trim(),
      });
      if (isActionError(result)) {
        setFeedback({ type: 'error', message: getErrorMessage(result) });
        return;
      }
      if ('summary' in result) {
        setSummary(result.summary);
        setReconcileDialogOpen(false);
        setReconcileNote('');
        setFeedback({
          type: 'success',
          message: t('invoicePreview.algapay.reconciled', {
            defaultValue: 'AlgaPay discrepancy marked reconciled.',
          }),
        });
        onDelegationUpdated?.();
      }
    } catch (err) {
      setFeedback({ type: 'error', message: getErrorMessage(err) });
    } finally {
      setBusyAction(null);
    }
  };

  return (
    <div
      id="algapay-delegation-status-banner"
      data-testid="algapay-delegation-status-banner"
      className="mb-block space-y-head rounded-lg border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] p-card"
    >
      <div className="flex flex-wrap items-center justify-between gap-toolbar">
        <div className="flex flex-wrap items-center gap-toolbar">
          <span className="text-sm font-semibold text-[rgb(var(--color-text-900))]">
            {t('invoicePreview.algapay.title', { defaultValue: 'AlgaPay collection' })}
          </span>
          <span
            id="algapay-delegation-state-badge"
            className="inline-flex items-center rounded-full border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-border-50))] px-2 py-0.5 text-xs font-medium text-[rgb(var(--color-text-700))]"
          >
            {formatDelegationStateLabel(summary.state, t)}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-block text-xs text-[rgb(var(--color-text-600))]">
          <span id="algapay-delegation-effective-balance">
            {t('invoicePreview.algapay.effectiveBalance', {
              defaultValue: 'Effective balance (AlgaPay):',
            })}{' '}
            <strong className="text-[rgb(var(--color-text-900))]">
              {summary.effectiveBalanceMinor !== null
                ? formatAmount(summary.effectiveBalanceMinor)
                : t('invoicePreview.algapay.awaitingConfirmation', {
                    defaultValue: 'Awaiting confirmation',
                  })}
            </strong>
          </span>

          {showPendingBalance ? (
            <span id="algapay-delegation-pending-balance">
              {t('invoicePreview.algapay.pendingBalance', {
                defaultValue: 'Pending balance (AlgaPSA):',
              })}{' '}
              <strong className="text-[rgb(var(--color-text-900))]">
                {formatAmount(summary.pendingBalanceMinor ?? Math.max(0, summary.localBalanceDueMinor))}
              </strong>
            </span>
          ) : null}
        </div>
      </div>

      {wait ? (
        <Alert variant={wait.needsAttention ? 'warning' : 'info'} id="algapay-delegation-repayment-wait-alert">
          <AlertDescription className="space-y-fact text-xs">
            <p className="font-medium">{formatRepaymentWait(wait.reason, formatAmount(wait.amountMinor), t)}</p>
            <p>
              {wait.needsAttention
                ? t('invoicePreview.algapay.repaymentWait.actionRequired', { defaultValue: 'Staff action is required.' })
                : t('invoicePreview.algapay.repaymentWait.noAction', { defaultValue: 'No action is needed.' })}
              {' '}
              {t('invoicePreview.algapay.repaymentWait.since', {
                date: formatWaitTime(wait.waitingSince), defaultValue: 'Waiting since {{date}}.',
              })}
              {wait.nextCheckAt ? ` ${t('invoicePreview.algapay.repaymentWait.nextCheck', {
                date: formatWaitTime(wait.nextCheckAt), defaultValue: 'Next check {{date}}.',
              })}` : null}
            </p>
          </AlertDescription>
        </Alert>
      ) : null}

      {summary.hasActiveReservation ? (
        <Alert variant="warning" id="algapay-delegation-active-reservation-alert">
          <AlertDescription className="text-xs">
            {t('invoicePreview.algapay.activeReservation', {
              defaultValue:
                'An AlgaPay collection attempt is in progress. Credits, voids, edits, and withdrawals are blocked until the attempt finishes and reconciles. Outside payments can still be recorded and will be flagged for review.',
            })}
          </AlertDescription>
        </Alert>
      ) : null}

      {summary.reconciliationRequired ? (
        <Alert variant={alertVariant} id="algapay-delegation-reconciliation-alert">
          <AlertDescription className="space-y-fact text-xs">
            <p className="font-medium">
              {t('invoicePreview.algapay.reconciliationRequired', {
                defaultValue:
                  'Reconciliation required before collection authority can be renewed.',
              })}
            </p>
            {summary.unresolvedMismatchReasons.length > 0 ? (
              <ul className="list-disc pl-4">
                {summary.unresolvedMismatchReasons.map((code) => (
                  <li key={code}>{formatMismatchReasonLabel(code, t)}</li>
                ))}
              </ul>
            ) : null}
          </AlertDescription>
        </Alert>
      ) : null}

      {summary.authorityExpired && !isTerminal ? (
        <Alert variant="warning" id="algapay-delegation-authority-expired-alert">
          <AlertDescription className="text-xs">
            {t('invoicePreview.algapay.authorityExpired', {
              defaultValue:
                'AlgaPay collection authority has expired. New collections and balance amendments are paused; only status checks and in-flight completions are allowed until reconciled and renewed.',
            })}
          </AlertDescription>
        </Alert>
      ) : null}

      {summary.pendingAction === 'withdraw_pending' ? (
        <Alert variant="warning" id="algapay-delegation-withdraw-pending-alert">
          <AlertDescription className="text-xs">
            {t('invoicePreview.algapay.withdrawPending', {
              defaultValue:
                'Withdrawal from AlgaPay is pending confirmation. Local actions that require completed revocation remain paused until AlgaPay confirms.',
            })}
          </AlertDescription>
        </Alert>
      ) : null}

      {summary.pendingAction === 'amend_pending' ? (
        <Alert variant="info" id="algapay-delegation-amend-pending-alert">
          <AlertDescription className="text-xs">
            {t('invoicePreview.algapay.amendPending', {
              defaultValue:
                'A balance update is queued to sync with AlgaPay. Effective balance reflects what AlgaPay currently holds until sync completes.',
            })}
          </AlertDescription>
        </Alert>
      ) : null}

      {summary.pendingAction === 'authority_update_pending' ? (
        <Alert variant="warning" id="algapay-delegation-authority-update-pending-alert">
          <AlertDescription className="text-xs">
            {t('invoicePreview.algapay.authorityUpdatePending', {
              defaultValue:
                'Local balance changed while collection authority was expired or unavailable. Withdraw or realign collection before renewing authority.',
            })}
          </AlertDescription>
        </Alert>
      ) : null}

      {feedback ? (
        <Alert
          variant={feedback.type === 'error' ? 'destructive' : 'success'}
          id="algapay-delegation-feedback-alert"
        >
          <AlertDescription className="text-xs">{feedback.message}</AlertDescription>
        </Alert>
      ) : null}

      {!readOnly ? (
        <div className="flex flex-wrap items-center gap-toolbar pt-1">
          <Button
            id="algapay-delegation-refresh-button"
            type="button"
            variant="outline"
            size="sm"
            disabled={busyAction !== null}
            onClick={handleRefresh}
          >
            {busyAction === 'refresh'
              ? t('invoicePreview.algapay.refreshing', { defaultValue: 'Refreshing...' })
              : t('invoicePreview.algapay.refreshStatus', { defaultValue: 'Refresh status' })}
          </Button>

          {summary.reconciliationRequired && summary.canReconcilePermission ? (
            <Button
              id="algapay-delegation-reconcile-button"
              type="button"
              variant="outline"
              size="sm"
              disabled={busyAction !== null}
              onClick={() => setReconcileDialogOpen(true)}
            >
              {t('invoicePreview.algapay.markReconciled', { defaultValue: 'Mark reconciled' })}
            </Button>
          ) : null}

          {!wait && !isTerminal && (summary.authorityExpired || normalizedState === 'expired') && summary.canRenewPermission ? (
            <Button
              id="algapay-delegation-renew-button"
              type="button"
              variant="outline"
              size="sm"
              disabled={busyAction !== null || !summary.canRenew}
              title={summary.renewalBlockedReason ?? undefined}
              onClick={handleRenew}
            >
              {busyAction === 'renew'
                ? t('invoicePreview.algapay.renewing', { defaultValue: 'Renewing...' })
                : t('invoicePreview.algapay.renewAuthority', { defaultValue: 'Renew authority' })}
            </Button>
          ) : null}

          {!wait && !isTerminal && summary.canWithdrawPermission ? (
            <Button
              id="algapay-delegation-withdraw-button"
              type="button"
              variant="outline"
              size="sm"
              disabled={busyAction !== null || !summary.canWithdraw}
              title={summary.withdrawBlockedReason ?? undefined}
              onClick={() => setWithdrawDialogOpen(true)}
            >
              {t('invoicePreview.algapay.withdraw', { defaultValue: 'Withdraw from AlgaPay' })}
            </Button>
          ) : null}

          {!wait && !isTerminal && summary.authorityExpired && summary.renewalBlockedReason ? (
            <span
              id="algapay-delegation-renewal-blocked-hint"
              className="text-xs text-[rgb(var(--color-text-600))]"
            >
              {summary.renewalBlockedReason}
            </span>
          ) : null}
        </div>
      ) : null}

      <Dialog
        id="algapay-delegation-withdraw-dialog"
        isOpen={withdrawDialogOpen}
        onClose={() => {
          if (busyAction === 'withdraw') return;
          setWithdrawDialogOpen(false);
        }}
        title={t('invoicePreview.algapay.withdrawDialogTitle', {
          defaultValue: 'Withdraw invoice from AlgaPay',
        })}
        className="max-w-md"
        footer={
          <div className="flex justify-end gap-toolbar">
            <Button
              id="algapay-delegation-withdraw-cancel"
              type="button"
              variant="outline"
              disabled={busyAction === 'withdraw'}
              onClick={() => setWithdrawDialogOpen(false)}
            >
              {t('common.actions.cancel', { defaultValue: 'Cancel' })}
            </Button>
            <Button
              id="algapay-delegation-withdraw-confirm"
              type="button"
              variant="destructive"
              disabled={busyAction === 'withdraw' || !withdrawReason.trim()}
              onClick={handleWithdrawSubmit}
            >
              {busyAction === 'withdraw'
                ? t('invoicePreview.algapay.withdrawing', { defaultValue: 'Withdrawing...' })
                : t('invoicePreview.algapay.confirmWithdraw', { defaultValue: 'Confirm withdrawal' })}
            </Button>
          </div>
        }
      >
        <DialogContent>
          <div className="space-y-field">
            <p className="text-sm text-[rgb(var(--color-text-600))]">
              {t('invoicePreview.algapay.withdrawDialogBody', {
                defaultValue:
                  'Withdrawing stops AlgaPay collection for this invoice. The invoice remains in AlgaPSA for manual or alternative collection.',
              })}
            </p>
            <Input
              id="algapay-delegation-withdraw-reason"
              label={t('invoicePreview.algapay.withdrawReasonLabel', { defaultValue: 'Reason' })}
              value={withdrawReason}
              onChange={(event) => setWithdrawReason(event.target.value)}
              placeholder={t('invoicePreview.algapay.withdrawReasonPlaceholder', {
                defaultValue: 'e.g. Customer paying by wire transfer',
              })}
            />
          </div>
        </DialogContent>
      </Dialog>

      <Dialog
        id="algapay-delegation-reconcile-dialog"
        isOpen={reconcileDialogOpen}
        onClose={() => {
          if (busyAction === 'reconcile') return;
          setReconcileDialogOpen(false);
        }}
        title={t('invoicePreview.algapay.reconcileDialogTitle', {
          defaultValue: 'Mark AlgaPay discrepancy reconciled',
        })}
        className="max-w-md"
        footer={
          <div className="flex justify-end gap-toolbar">
            <Button
              id="algapay-delegation-reconcile-cancel"
              type="button"
              variant="outline"
              disabled={busyAction === 'reconcile'}
              onClick={() => setReconcileDialogOpen(false)}
            >
              {t('common.actions.cancel', { defaultValue: 'Cancel' })}
            </Button>
            <Button
              id="algapay-delegation-reconcile-confirm"
              type="button"
              disabled={busyAction === 'reconcile' || !reconcileNote.trim()}
              onClick={handleReconcileSubmit}
            >
              {busyAction === 'reconcile'
                ? t('common:actions.saving')
                : t('invoicePreview.algapay.confirmReconcile', { defaultValue: 'Confirm reconciled' })}
            </Button>
          </div>
        }
      >
        <DialogContent>
          <div className="space-y-field">
            <p className="text-sm text-[rgb(var(--color-text-600))]">
              {t('invoicePreview.algapay.reconcileDialogBody', {
                defaultValue:
                  'Confirm that outside payments and AlgaPay records have been reviewed and reconciled. This clears the renewal hold without issuing automatic refunds or write-offs.',
              })}
            </p>
            <Input
              id="algapay-delegation-reconcile-note"
              label={t('invoicePreview.algapay.reconcileNoteLabel', {
                defaultValue: 'Resolution note',
              })}
              value={reconcileNote}
              onChange={(event) => setReconcileNote(event.target.value)}
              placeholder={t('invoicePreview.algapay.reconcileNotePlaceholder', {
                defaultValue: 'e.g. Verified check payment against AlgaPay ledger',
              })}
            />
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
};

export default AlgaPayDelegationStatusBanner;
