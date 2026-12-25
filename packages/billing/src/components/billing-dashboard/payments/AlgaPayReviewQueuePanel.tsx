'use client';

import React, { useMemo, useState } from 'react';
import type { TFunction } from 'i18next';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@alga-psa/ui/components/Card';
import { Button } from '@alga-psa/ui/components/Button';
import { Badge, type BadgeVariant } from '@alga-psa/ui/components/Badge';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
import { TextArea } from '@alga-psa/ui/components/TextArea';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { AlgapayDiscrepancyConflictKind } from '@alga-psa/db';
import { resolveAlgaPayReviewDiscrepancyAction } from '../../../actions/algapayOperationsActions';
import type { AlgaPayReviewDiscrepancyView } from '../../../services/algapay/operationsReadModel';
import {
  formatAlgaPayTimestamp,
  formatMinorAmount,
  isAlgaPayActionFailure,
  resolveAlgaPayActionError,
} from './algaPayFormatting';

export interface AlgaPayReviewQueuePanelProps {
  items: AlgaPayReviewDiscrepancyView[];
  canResolveDiscrepancy: boolean;
  locale?: string;
  onResolved?: () => void;
}

function conflictKindVariant(kind: AlgapayDiscrepancyConflictKind): BadgeVariant {
  switch (kind) {
    case 'currency':
    case 'identity':
    case 'payout_failed':
    case 'dispute_opened':
      return 'error';
    case 'balance':
    case 'overpayment':
    case 'non_payable_invoice':
    case 'reversal_mismatch':
      return 'warning';
    default:
      return 'secondary';
  }
}

function conflictKindLabel(kind: AlgapayDiscrepancyConflictKind, t: TFunction): string {
  switch (kind) {
    case 'currency':
      return t('payments.reviewQueue.kinds.currency', { defaultValue: 'Currency mismatch' });
    case 'identity':
      return t('payments.reviewQueue.kinds.identity', { defaultValue: 'Identity mismatch' });
    case 'balance':
      return t('payments.reviewQueue.kinds.balance', { defaultValue: 'Balance conflict' });
    case 'overpayment':
      return t('payments.reviewQueue.kinds.overpayment', { defaultValue: 'Overpayment' });
    case 'non_payable_invoice':
      return t('payments.reviewQueue.kinds.non_payable_invoice', { defaultValue: 'Non-payable invoice' });
    case 'reversal_mismatch':
      return t('payments.reviewQueue.kinds.reversal_mismatch', { defaultValue: 'Reversal mismatch' });
    case 'payout_failed':
      return t('payments.reviewQueue.kinds.payout_failed', { defaultValue: 'Payout failed' });
    case 'dispute_opened':
      return t('payments.reviewQueue.kinds.dispute_opened', { defaultValue: 'Dispute opened' });
    default:
      return t('payments.reviewQueue.kinds.other', { defaultValue: 'Other conflict' });
  }
}

function historyActionLabel(action: string, t: TFunction): string {
  switch (action) {
    case 'detected':
      return t('payments.reviewQueue.actions.detected', { defaultValue: 'Detected' });
    case 'staff_resolved':
      return t('payments.reviewQueue.actions.staffResolved', { defaultValue: 'Resolved by staff' });
    case 'dispute_opened':
      return t('payments.reviewQueue.actions.disputeOpened', { defaultValue: 'Dispute opened' });
    case 'dispute_won':
      return t('payments.reviewQueue.actions.disputeWon', { defaultValue: 'Dispute won' });
    case 'dispute_lost':
      return t('payments.reviewQueue.actions.disputeLost', { defaultValue: 'Dispute lost' });
    case 'payout_failed':
      return t('payments.reviewQueue.actions.payoutFailed', { defaultValue: 'Payout failed' });
    case 'payout_paid':
      return t('payments.reviewQueue.actions.payoutPaid', { defaultValue: 'Payout paid' });
    default:
      return action.replace(/_/g, ' ');
  }
}

const CONFLICT_KINDS: AlgapayDiscrepancyConflictKind[] = [
  'currency',
  'identity',
  'balance',
  'overpayment',
  'non_payable_invoice',
  'reversal_mismatch',
  'payout_failed',
  'dispute_opened',
  'other',
];

export function AlgaPayReviewQueuePanel({
  items,
  canResolveDiscrepancy,
  locale,
  onResolved,
}: AlgaPayReviewQueuePanelProps): React.JSX.Element {
  const { t } = useTranslation('msp/billing');
  const [statusFilter, setStatusFilter] = useState<'open' | 'resolved' | 'all'>('open');
  const [kindFilter, setKindFilter] = useState<'all' | AlgapayDiscrepancyConflictKind>('all');
  const [resolveTarget, setResolveTarget] = useState<AlgaPayReviewDiscrepancyView | null>(null);
  const [resolutionNote, setResolutionNote] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'error' | 'success'; message: string } | null>(
    null,
  );

  const openCount = useMemo(() => items.filter((i) => i.status === 'open').length, [items]);
  const resolvedCount = useMemo(() => items.filter((i) => i.status === 'resolved').length, [items]);

  const filtered = useMemo(
    () =>
      items.filter((item) => {
        if (statusFilter !== 'all' && item.status !== statusFilter) return false;
        if (kindFilter !== 'all' && item.conflictKind !== kindFilter) return false;
        return true;
      }),
    [items, statusFilter, kindFilter],
  );

  const handleConfirmResolve = async () => {
    if (!resolveTarget || !resolutionNote.trim()) return;
    setSubmitting(true);
    setFeedback(null);
    try {
      const result = await resolveAlgaPayReviewDiscrepancyAction({
        discrepancyId: resolveTarget.discrepancyId,
        resolutionNote: resolutionNote.trim(),
      });
      if (isAlgaPayActionFailure(result)) {
        setFeedback({
          type: 'error',
          message: resolveAlgaPayActionError(
            result,
            (key, opts) => t(key, opts),
            t('payments.reviewQueue.resolveError', {
              defaultValue: 'Could not resolve reconciliation conflict.',
            }),
          ),
        });
        return;
      }
      setResolveTarget(null);
      setResolutionNote('');
      setFeedback({
        type: 'success',
        message: t('payments.reviewQueue.resolveSuccess', {
          defaultValue: 'Conflict resolved and appended to audit history.',
        }),
      });
      onResolved?.();
    } catch (err) {
      setFeedback({
        type: 'error',
        message: resolveAlgaPayActionError(
          err,
          (key, opts) => t(key, opts),
          t('payments.reviewQueue.resolveError', {
            defaultValue: 'Could not resolve reconciliation conflict.',
          }),
        ),
      });
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div id="algapay-review-queue-panel" className="space-y-4">
      {feedback ? (
        <Alert
          id="algapay-review-queue-feedback-alert"
          variant={feedback.type === 'error' ? 'destructive' : 'success'}
        >
          <AlertDescription className="text-xs">{feedback.message}</AlertDescription>
        </Alert>
      ) : null}

      <Card id="algapay-review-queue-card">
        <CardHeader className="p-4 pb-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <CardTitle className="text-sm font-semibold text-[rgb(var(--color-text-900))]">
                {t('payments.reviewQueue.title', { defaultValue: 'Manual review queue' })}
              </CardTitle>
              <CardDescription className="text-xs text-[rgb(var(--color-text-500))]">
                {t('payments.reviewQueue.description', {
                  defaultValue:
                    'Quarantined currency, identity, balance, overpayment, and settlement conflicts with immutable resolution history.',
                })}
              </CardDescription>
            </div>
          </div>

          <div className="mt-3 flex flex-wrap items-center gap-2">
            <div className="flex flex-wrap gap-1.5" role="group" aria-label={t('payments.reviewQueue.filters.ariaLabel', {
              defaultValue: 'Review queue status filters',
            })}>
              <Button
                id="algapay-review-filter-open"
                type="button"
                size="sm"
                variant={statusFilter === 'open' ? 'default' : 'outline'}
                onClick={() => setStatusFilter('open')}
              >
                {t('payments.reviewQueue.filters.open', { defaultValue: 'Open' })} ({openCount})
              </Button>
              <Button
                id="algapay-review-filter-resolved"
                type="button"
                size="sm"
                variant={statusFilter === 'resolved' ? 'default' : 'outline'}
                onClick={() => setStatusFilter('resolved')}
              >
                {t('payments.reviewQueue.filters.resolved', { defaultValue: 'Resolved' })} ({resolvedCount})
              </Button>
              <Button
                id="algapay-review-filter-all"
                type="button"
                size="sm"
                variant={statusFilter === 'all' ? 'default' : 'outline'}
                onClick={() => setStatusFilter('all')}
              >
                {t('payments.reviewQueue.filters.all', { defaultValue: 'All' })} ({items.length})
              </Button>
            </div>

            <div className="w-56">
              <CustomSelect
                id="algapay-review-kind-select"
                size="sm"
                value={kindFilter}
                onValueChange={(val) => setKindFilter(val as 'all' | AlgapayDiscrepancyConflictKind)}
                options={[
                  { value: 'all', label: t('payments.reviewQueue.kinds.all', { defaultValue: 'All conflict types' }) },
                  ...CONFLICT_KINDS.map((kind) => ({ value: kind, label: conflictKindLabel(kind, t) })),
                ]}
              />
            </div>
          </div>
        </CardHeader>

        <CardContent className="space-y-3 p-4 pt-0">
          {filtered.length === 0 ? (
            <div
              id="algapay-review-queue-empty"
              className="rounded-md border border-dashed border-[rgb(var(--color-border-200))] p-6 text-center text-xs text-[rgb(var(--color-text-500))]"
            >
              {t('payments.reviewQueue.empty', {
                defaultValue: 'No reconciliation conflicts match the selected filters.',
              })}
            </div>
          ) : (
            filtered.map((item, idx) => (
              <div
                key={item.discrepancyId}
                id={`algapay-review-item-${idx}`}
                className="space-y-2.5 rounded-lg border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-background))] p-3.5"
              >
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge variant={conflictKindVariant(item.conflictKind)} size="sm">
                        {conflictKindLabel(item.conflictKind, t)}
                      </Badge>
                      <Badge
                        variant={item.status === 'open' ? 'warning' : 'success'}
                        size="sm"
                      >
                        {item.status === 'open'
                          ? t('payments.reviewQueue.status.open', { defaultValue: 'Open' })
                          : t('payments.reviewQueue.status.resolved', { defaultValue: 'Resolved' })}
                      </Badge>
                      {item.invoiceNumber ? (
                        <span className="text-xs font-semibold text-[rgb(var(--color-text-900))]">
                          {item.invoiceNumber}
                          {item.clientName ? ` · ${item.clientName}` : ''}
                        </span>
                      ) : null}
                      {item.transactionReference ? (
                        <span className="text-xs text-[rgb(var(--color-text-500))]">
                          · {item.transactionReference}
                        </span>
                      ) : null}
                    </div>
                    <p className="text-xs text-[rgb(var(--color-text-700))]">{item.detail}</p>
                  </div>

                  {item.status === 'open' && canResolveDiscrepancy ? (
                    <Button
                      id={`algapay-review-resolve-btn-${idx}`}
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => {
                        setResolveTarget(item);
                        setResolutionNote('');
                      }}
                    >
                      {t('payments.reviewQueue.resolve', { defaultValue: 'Resolve' })}
                    </Button>
                  ) : null}
                </div>

                {(item.expectedAmountMinor !== null ||
                  item.actualAmountMinor !== null ||
                  item.expectedCurrency ||
                  item.actualCurrency) ? (() => {
                  const expectedCurrency = item.expectedCurrency ?? item.actualCurrency;
                  const actualCurrency = item.actualCurrency ?? item.expectedCurrency;
                  return (
                    <div className="flex flex-wrap gap-4 rounded border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] px-3 py-2 text-xs text-[rgb(var(--color-text-700))]">
                      <span>
                        {t('payments.reviewQueue.expected', { defaultValue: 'Expected:' })}{' '}
                        <strong>
                          {item.expectedAmountMinor !== null && expectedCurrency
                            ? `${formatMinorAmount(item.expectedAmountMinor, expectedCurrency, locale)} (${expectedCurrency})`
                            : item.expectedCurrency ?? '—'}
                        </strong>
                      </span>
                      <span>
                        {t('payments.reviewQueue.actual', { defaultValue: 'Actual:' })}{' '}
                        <strong>
                          {item.actualAmountMinor !== null && actualCurrency
                            ? `${formatMinorAmount(item.actualAmountMinor, actualCurrency, locale)} (${actualCurrency})`
                            : item.actualCurrency ?? '—'}
                        </strong>
                      </span>
                    </div>
                  );
                })() : null}

                {item.history.length > 0 ? (
                  <div className="space-y-1 border-t border-[rgb(var(--color-border-200))] pt-2">
                    <div className="text-[11px] font-semibold uppercase tracking-wide text-[rgb(var(--color-text-500))]">
                      {t('payments.reviewQueue.historyTitle', { defaultValue: 'Resolution history' })}
                    </div>
                    <ul className="space-y-1">
                      {item.history.map((entry, hIdx) => (
                        <li
                          key={`${entry.at}:${hIdx}`}
                          className="text-xs text-[rgb(var(--color-text-600))]"
                        >
                          <span className="font-medium text-[rgb(var(--color-text-800))]">
                            {entry.actorName}
                          </span>{' '}
                          ({historyActionLabel(entry.action, t)}) ·{' '}
                          {formatAlgaPayTimestamp(entry.at, locale) ?? entry.at} — {entry.note}
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}
              </div>
            ))
          )}
        </CardContent>
      </Card>

      <Dialog
        id="algapay-review-resolve-dialog"
        isOpen={Boolean(resolveTarget)}
        onClose={() => {
          if (submitting) return;
          setResolveTarget(null);
        }}
        title={t('payments.reviewQueue.resolveDialogTitle', {
          defaultValue: 'Resolve reconciliation conflict',
        })}
        className="max-w-md"
        footer={
          <div className="flex justify-end gap-2">
            <Button
              id="algapay-review-resolve-cancel"
              type="button"
              variant="outline"
              disabled={submitting}
              onClick={() => setResolveTarget(null)}
            >
              {t('payments.refund.cancel', { defaultValue: 'Cancel' })}
            </Button>
            <Button
              id="algapay-review-resolve-confirm"
              type="button"
              disabled={submitting || !resolutionNote.trim()}
              onClick={() => void handleConfirmResolve()}
            >
              {submitting
                ? t('common:actions.saving')
                : t('payments.reviewQueue.confirmResolve', { defaultValue: 'Mark resolved' })}
            </Button>
          </div>
        }
      >
        <DialogContent>
          <div className="mt-2 space-y-3">
            {resolveTarget ? (
              <p className="text-xs text-[rgb(var(--color-text-700))]">
                <strong>{conflictKindLabel(resolveTarget.conflictKind, t)}</strong>
                {resolveTarget.invoiceNumber ? ` · ${resolveTarget.invoiceNumber}` : ''}
                {resolveTarget.clientName ? ` (${resolveTarget.clientName})` : ''}
              </p>
            ) : null}
            <p className="text-xs text-[rgb(var(--color-text-600))]">
              {t('payments.reviewQueue.resolveDialogBody', {
                defaultValue:
                  'Record how this conflict was reviewed and resolved. Prior history and financial ledger records remain immutable.',
              })}
            </p>
            <TextArea
              id="algapay-review-resolve-note"
              label={t('payments.reviewQueue.resolveNoteLabel', { defaultValue: 'Resolution note' })}
              value={resolutionNote}
              onChange={(e) => setResolutionNote(e.target.value)}
              placeholder={t('payments.reviewQueue.resolveNotePlaceholder', {
                defaultValue: 'e.g. Verified wrong-currency payment refunded in merchant console',
              })}
              required
            />
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}

export default AlgaPayReviewQueuePanel;
