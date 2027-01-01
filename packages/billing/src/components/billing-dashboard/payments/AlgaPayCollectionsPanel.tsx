'use client';

import React, { useLayoutEffect, useMemo, useState } from 'react';
import type { TFunction } from 'i18next';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@alga-psa/ui/components/Card';
import { Button } from '@alga-psa/ui/components/Button';
import { Badge, type BadgeVariant } from '@alga-psa/ui/components/Badge';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Dialog } from '@alga-psa/ui/components/Dialog';
import { TextArea } from '@alga-psa/ui/components/TextArea';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@alga-psa/ui/components/Table';
import { useFeatureFlag } from '@alga-psa/ui/hooks/useFeatureFlag';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { withdrawAlgaPayInvoiceDelegationAction } from '../../../actions/algapayDelegationActions';
import type {
  AlgaPayCollectionItem,
  AlgaPayCollectionStatus,
  AlgaPayFeeSummaryItem,
  AlgaPayOperationsSummaryCounts,
  AlgaPayRefundablePaymentView,
} from '../../../services/algapay/operationsReadModel';
import {
  formatAlgaPayTimestamp,
  formatMinorAmount,
  isAlgaPayActionFailure,
  resolveAlgaPayActionError,
} from './algaPayFormatting';
import { AlgaPayAdjustmentDialog } from './AlgaPayAdjustmentDialog';
import type { AdjustmentAdmission, AdjustmentDiscovery } from './algaPayAdjustmentAdmission';
import type { AdjustmentReceipts } from './algaPayAdjustmentReceipts';
import { AlgaPayPaymentRefreshError } from './AlgaPayPaymentRefreshError';
import { AlgaPayAdjustmentEntry } from './AlgaPayAdjustmentEntry';
import { AlgaPayRefundDialog } from './AlgaPayRefundDialog';
import { ListFilterToolbar } from '@alga-psa/ui/components/ListFilterToolbar';
import { selectFilter } from '@alga-psa/ui/components/ListFilters';
import { Form } from '@alga-psa/ui/components/Form';
import { FormField } from '@alga-psa/ui/components/FormField';
import { useListController } from '@alga-psa/ui/hooks/useListController';

export interface AlgaPayCollectionsPanelProps {
  collections: AlgaPayCollectionItem[];
  feeSummary: AlgaPayFeeSummaryItem[];
  summaryCounts: AlgaPayOperationsSummaryCounts;
  canRefund: boolean;
  canWithdraw: boolean;
  locale?: string;
  onActionCompleted?: () => void;
  paymentRefreshFailed?: boolean;
  paymentRefreshing?: boolean;
}

function statusBadgeVariant(status: AlgaPayCollectionStatus): BadgeVariant {
  switch (status) {
    case 'settled':
      return 'success';
    case 'upcoming':
    case 'processing':
      return 'info';
    case 'failed':
    case 'disputed':
      return 'error';
    case 'returned':
      return 'warning';
    case 'refunded':
      return 'secondary';
  }
}

function formatMethodLabel(method: string | null, t: TFunction): string {
  if (!method) return '—';
  if (method === 'ach_debit') return t('payments.collections.methods.achDebit', { defaultValue: 'ACH debit' });
  if (method === 'card') return t('payments.collections.methods.card', { defaultValue: 'Card' });
  return method;
}

export function AlgaPayCollectionsPanel({
  collections,
  feeSummary,
  summaryCounts,
  canRefund,
  canWithdraw,
  locale,
  onActionCompleted,
  paymentRefreshFailed = false,
  paymentRefreshing = false,
}: AlgaPayCollectionsPanelProps): React.JSX.Element {
  const { t, i18n } = useTranslation('msp/billing');
  const flag = useFeatureFlag('alga-pay', { defaultValue: false });
  const adjustmentsEnabled = flag.enabled && flag.resolved && !flag.loading && !flag.error;
  const [adjustment, setAdjustment] = useState<{
    discovery: AdjustmentDiscovery;
    invoiceId: string;
    transactionReference: string;
    paymentReference: string;
    receipts: AdjustmentReceipts;
    admission: AdjustmentAdmission;
  }>();
  const [refundTarget, setRefundTarget] = useState<AlgaPayCollectionItem | null>(null);
  const [withdrawTarget, setWithdrawTarget] = useState<AlgaPayCollectionItem | null>(null);
  const [withdrawReason, setWithdrawReason] = useState('');
  const [withdrawBusy, setWithdrawBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'error' | 'success'; message: string } | null>(
    null,
  );

  const translateStatus = (status: AlgaPayCollectionStatus): string => {
    switch (status) {
      case 'upcoming':
        return t('payments.collections.status.upcoming', { defaultValue: 'Upcoming' });
      case 'processing':
        return t('payments.collections.status.processing', { defaultValue: 'Processing' });
      case 'settled':
        return t('payments.collections.status.settled', { defaultValue: 'Settled' });
      case 'failed':
        return t('payments.collections.status.failed', { defaultValue: 'Failed' });
      case 'returned':
        return t('payments.collections.status.returned', { defaultValue: 'Returned' });
      case 'disputed':
        return t('payments.collections.status.disputed', { defaultValue: 'Disputed' });
      case 'refunded':
        return t('payments.collections.status.refunded', { defaultValue: 'Refunded' });
    }
  };

  const statusOption = (value: AlgaPayCollectionStatus) => ({ value, label: `${translateStatus(value)} (${summaryCounts[value]})` });
  const list = useListController({
    id: 'algapay-collections',
    filters: [
      selectFilter({
        key: 'status',
        name: t('payments.collections.columns.status', { defaultValue: 'Status' }),
        all: 'all',
        options: [
          { value: 'all', label: `${t('payments.collections.filters.all', { defaultValue: 'All' })} (${collections.length})` },
          statusOption('upcoming'),
          statusOption('processing'),
          statusOption('settled'),
          statusOption('failed'),
          statusOption('returned'),
          statusOption('disputed'),
          statusOption('refunded'),
        ],
      }),
    ],
    rows: collections,
    match: (item, { values }) => values.status === 'all' || item.status === values.status,
    address: { prefix: 'collections.' },
  });

  const adjustmentInScope = adjustmentsEnabled && adjustment && list.rows.some(item =>
    item.invoiceId === adjustment.invoiceId && item.transactionReference === adjustment.transactionReference
    && item.paymentReference === adjustment.paymentReference);
  useLayoutEffect(() => {
    if (!adjustmentInScope) setAdjustment(undefined);
  }, [adjustmentInScope]);

  const handleConfirmWithdraw = async () => {
    if (withdrawBusy) return;
    if (!withdrawTarget || !withdrawReason.trim()) return;
    setWithdrawBusy(true);
    setFeedback(null);
    try {
      const result = await withdrawAlgaPayInvoiceDelegationAction({
        invoiceId: withdrawTarget.invoiceId,
        reason: withdrawReason.trim(),
      });
      if (isAlgaPayActionFailure(result)) {
        setFeedback({
          type: 'error',
          message: resolveAlgaPayActionError(
            result,
            (key, opts) => t(key, opts),
            t('payments.collections.withdrawError', {
              defaultValue: 'Could not withdraw invoice from AlgaPay.',
            }),
          ),
        });
        return;
      }
      setWithdrawTarget(null);
      setWithdrawReason('');
      setFeedback({
        type: 'success',
        message: t('payments.collections.withdrawSuccess', {
          defaultValue: 'Withdrawal request queued for AlgaPay.',
        }),
      });
      onActionCompleted?.();
    } catch (err) {
      setFeedback({
        type: 'error',
        message: resolveAlgaPayActionError(
          err,
          (key, opts) => t(key, opts),
          t('payments.collections.withdrawError', {
            defaultValue: 'Could not withdraw invoice from AlgaPay.',
          }),
        ),
      });
    } finally {
      setWithdrawBusy(false);
    }
  };

  const refundPaymentOptions: AlgaPayRefundablePaymentView[] = useMemo(() => {
    if (!refundTarget || !refundTarget.paymentReference || !refundTarget.transactionReference) {
      return [];
    }
    return [
      {
        paymentId: refundTarget.paymentReference,
        paymentDisplayReference: refundTarget.paymentDisplayReference,
        transactionId: refundTarget.transactionReference,
        method: refundTarget.method,
        grossAmountMinor: refundTarget.amountMinor,
        alreadyRefundedOrReversedMinor: refundTarget.alreadyRefundedOrReversedMinor,
        pendingRefundMinor: refundTarget.pendingRefundMinor,
        remainingRefundableMinor: refundTarget.remainingRefundableMinor,
        currencyCode: refundTarget.currencyCode,
        settledAt: refundTarget.occurredAt,
        eligible: refundTarget.canRefund && refundTarget.remainingRefundableMinor > 0,
        ineligibleReason: null,
      },
    ];
  }, [refundTarget]);

  return (
    <div id="algapay-collections-panel" className="space-y-block">
      {feedback ? (
        <Alert
          id="algapay-collections-feedback-alert"
          variant={feedback.type === 'error' ? 'destructive' : 'success'}
        >
          <AlertDescription className="text-xs">{feedback.message}</AlertDescription>
        </Alert>
      ) : null}

      {paymentRefreshFailed && onActionCompleted && (
        <AlgaPayPaymentRefreshError refreshing={paymentRefreshing} onRetry={onActionCompleted} />
      )}
      {feeSummary.length > 0 ? (
        <Card id="algapay-fee-ledger-summary-card">
          <CardHeader className="pb-2">
            <CardTitle className="text-sm font-semibold text-[rgb(var(--color-text-900))]">
              {t('payments.feeLedger.title', { defaultValue: 'Separate AlgaPay fee totals' })}
            </CardTitle>
            <CardDescription className="text-xs text-[rgb(var(--color-text-500))]">
              {t('payments.feeLedger.description', {
                defaultValue:
                  'Processing, return, dispute, and payout fees are tracked separately from gross invoice receivables.',
              })}
            </CardDescription>
          </CardHeader>
          <CardContent className="pt-2">
            <div className="grid gap-block md:grid-cols-2 lg:grid-cols-3">
              {feeSummary.map((summary) => (
                <div
                  key={summary.currencyCode}
                  id={`algapay-fee-summary-${summary.currencyCode}`}
                  className="rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-background))] p-tile text-xs"
                >
                  <div className="flex items-center justify-between font-semibold text-[rgb(var(--color-text-900))]">
                    <span>{summary.currencyCode}</span>
                    <span>{formatMinorAmount(summary.totalMinor, summary.currencyCode, locale)}</span>
                  </div>
                  <div className="mt-title grid grid-cols-2 gap-1 text-[rgb(var(--color-text-600))]">
                    <span>
                      {t('payments.feeLedger.processing', { defaultValue: 'Processing:' })}{' '}
                      {formatMinorAmount(summary.processingMinor, summary.currencyCode, locale)}
                    </span>
                    <span>
                      {t('payments.feeLedger.return', { defaultValue: 'Return:' })}{' '}
                      {formatMinorAmount(summary.returnMinor, summary.currencyCode, locale)}
                    </span>
                    <span>
                      {t('payments.feeLedger.dispute', { defaultValue: 'Dispute:' })}{' '}
                      {formatMinorAmount(summary.disputeMinor, summary.currencyCode, locale)}
                    </span>
                    <span>
                      {t('payments.feeLedger.payout', { defaultValue: 'Payout:' })}{' '}
                      {formatMinorAmount(summary.payoutMinor, summary.currencyCode, locale)}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          </CardContent>
        </Card>
      ) : null}

      <Card id="algapay-collections-card">
        <CardHeader>
          <div className="flex flex-wrap items-center justify-between gap-toolbar">
            <div>
              <CardTitle className="text-sm font-semibold text-[rgb(var(--color-text-900))]">
                {t('payments.collections.title', { defaultValue: 'Collections & payment states' })}
              </CardTitle>
              <CardDescription className="text-xs text-[rgb(var(--color-text-500))]">
                {t('payments.collections.description', {
                  defaultValue:
                    'Monitor upcoming collections, pending ACH settlements, settled payments, failures, returns, disputes, and refunds.',
                })}
              </CardDescription>
            </div>
          </div>
          <ListFilterToolbar controller={list} className="mt-block" />
        </CardHeader>
        <CardContent className="pt-0">
          {list.rows.length === 0 ? (
            <div
              id="algapay-collections-empty"
              className="rounded-md border border-dashed border-[rgb(var(--color-border-200))] p-empty text-center text-xs text-[rgb(var(--color-text-500))]"
            >
              {t('payments.collections.empty', {
                defaultValue: 'No AlgaPay collection activity matches this filter.',
              })}
            </div>
          ) : (
            <div className="overflow-x-auto">
              <Table id="algapay-collections-table">
                <TableHeader>
                  <TableRow>
                    <TableHead>{t('payments.collections.columns.invoice', { defaultValue: 'Invoice & client' })}</TableHead>
                    <TableHead>{t('payments.collections.columns.status', { defaultValue: 'Status' })}</TableHead>
                    <TableHead>{t('payments.collections.columns.method', { defaultValue: 'Method & ref' })}</TableHead>
                    <TableHead>{t('payments.collections.columns.amount', { defaultValue: 'Amount' })}</TableHead>
                    <TableHead>{t('payments.collections.columns.fees', { defaultValue: 'Fees' })}</TableHead>
                    <TableHead>{t('payments.collections.columns.updated', { defaultValue: 'Timestamp' })}</TableHead>
                    <TableHead className="text-right">{t('payments.collections.columns.actions', { defaultValue: 'Actions' })}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {list.rows.map((item, idx) => (
                    <TableRow key={item.itemKey}>
                      <TableCell>
                        <div className="font-medium text-[rgb(var(--color-text-900))]">
                          {item.invoiceNumber}
                        </div>
                        <div className="text-xs text-[rgb(var(--color-text-500))]">
                          {item.clientName}
                        </div>
                      </TableCell>
                      <TableCell>
                        <div className="space-y-fact">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <Badge variant={statusBadgeVariant(item.status)} size="sm">
                              {translateStatus(item.status)}
                            </Badge>
                            {item.scheduledAutopay && item.status === 'upcoming' ? (
                              <Badge variant="outline" size="sm">
                                {t('payments.collections.autopayScheduled', { defaultValue: 'Autopay' })}
                              </Badge>
                            ) : null}
                            {item.disputeStatus ? (
                              <Badge
                                variant={
                                  item.disputeStatus === 'opened'
                                    ? 'error'
                                    : item.disputeStatus === 'won'
                                      ? 'success'
                                      : 'warning'
                                }
                                size="sm"
                              >
                                {t(`payments.collections.dispute.${item.disputeStatus}`, {
                                  defaultValue: `Dispute ${item.disputeStatus}`,
                                })}
                              </Badge>
                            ) : null}
                            {item.recoveryStatus === 'recovered' ? (
                              <Badge variant="success" size="sm">
                                {t('payments.collections.recovered', { defaultValue: 'Recovered' })}
                              </Badge>
                            ) : item.recoveryStatus === 'needs_recovery' ? (
                              <Badge variant="warning" size="sm">
                                {t('payments.collections.needsRecovery', { defaultValue: 'Needs recovery' })}
                              </Badge>
                            ) : null}
                          </div>
                          {item.achPendingSuppressesDunning ? (
                            <p className="text-[11px] text-[rgb(var(--color-text-600))]">
                              {t('payments.collections.achSuppressed', {
                                defaultValue: 'Pending ACH — reminders & checkout suppressed',
                              })}
                            </p>
                          ) : null}
                          {item.failureDetail ? (
                            <p className="text-[11px] text-[rgb(var(--color-text-600))]">
                              {item.failureCode ? `${item.failureCode}: ` : ''}
                              {item.failureDetail}
                            </p>
                          ) : null}
                          {item.disputeEvidenceDueBy && item.disputeStatus === 'opened' ? (
                            <p className="text-[11px] text-[rgb(var(--badge-error-text))]">
                              {t('payments.collections.evidenceDue', { defaultValue: 'Evidence due:' })}{' '}
                              {formatAlgaPayTimestamp(item.disputeEvidenceDueBy, locale)}
                            </p>
                          ) : null}
                        </div>
                      </TableCell>
                      <TableCell>
                        <div className="text-xs text-[rgb(var(--color-text-800))]">
                          {formatMethodLabel(item.method, t)}
                        </div>
                        {item.paymentDisplayReference ? (
                          <div className="text-[11px] text-[rgb(var(--color-text-500))]">
                            {t('payments.adjustments.paymentReference', { reference: item.paymentDisplayReference })}
                          </div>
                        ) : item.paymentReference ? (
                          <div className="text-[11px] text-[rgb(var(--color-text-500))]">
                            {item.paymentReference}
                          </div>
                        ) : null}
                      </TableCell>
                      <TableCell>
                        <div className="font-medium text-[rgb(var(--color-text-900))]">
                          {formatMinorAmount(item.amountMinor, item.currencyCode, locale)}
                        </div>
                        {item.status === 'settled' && item.refundedAmountMinor > 0 ? (
                          <div className="text-[11px] text-[rgb(var(--color-text-500))]">
                            {t('payments.collections.refundedPartial', { defaultValue: 'Refunded:' })}{' '}
                            {formatMinorAmount(item.refundedAmountMinor, item.currencyCode, locale)}
                          </div>
                        ) : null}
                      </TableCell>
                      <TableCell>
                        <span className="text-xs text-[rgb(var(--color-text-700))]">
                          {item.feeAmountMinor > 0
                            ? formatMinorAmount(item.feeAmountMinor, item.currencyCode, locale)
                            : '—'}
                        </span>
                      </TableCell>
                      <TableCell>
                        <span className="text-xs text-[rgb(var(--color-text-600))]">
                          {formatAlgaPayTimestamp(item.occurredAt, locale) ?? '—'}
                        </span>
                      </TableCell>
                      <TableCell className="text-right">
                        <div className="flex flex-wrap justify-end gap-1.5">
                          {item.transactionReference && item.paymentReference && (
                            <AlgaPayAdjustmentEntry
                              key={item.paymentReference}
                              enabled={adjustmentsEnabled}
                              eligibilityRefresh={collections}
                              onOpen={(discovery, receipts, admission) => {
                                if (item.transactionReference && item.paymentReference) setAdjustment({
                                  discovery, receipts, admission, invoiceId: item.invoiceId,
                                  transactionReference: item.transactionReference, paymentReference: item.paymentReference,
                                });
                              }}
                              invoiceId={item.invoiceId}
                              transactionReference={item.transactionReference}
                              locale={locale ?? i18n.language}
                              onReserved={() => onActionCompleted?.()}
                              legacy={canRefund && item.canRefund ? (
                                <Button
                                  id={`algapay-collection-refund-btn-${idx}`}
                                  type="button"
                                  variant="outline"
                                  size="sm"
                                  onClick={() => setRefundTarget(item)}
                                >
                                  {t('payments.collections.actions.refund', { defaultValue: 'Refund' })}
                                </Button>
                              ) : null}
                            />
                          )}
                          {canWithdraw && item.canWithdraw ? (
                            <Button
                              id={`algapay-collection-withdraw-btn-${idx}`}
                              type="button"
                              variant="outline"
                              size="sm"
                              onClick={() => {
                                setWithdrawTarget(item);
                                setWithdrawReason('');
                              }}
                            >
                              {t('payments.collections.actions.withdraw', { defaultValue: 'Withdraw' })}
                            </Button>
                          ) : null}
                        </div>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </CardContent>
      </Card>

      {adjustmentsEnabled && (
        <AlgaPayAdjustmentDialog
          isOpen={Boolean(adjustmentInScope)}
          discovery={adjustmentInScope ? adjustment?.discovery : undefined}
          eligibilityRefresh={collections}
          transactionReference={adjustmentInScope ? adjustment?.transactionReference : undefined}
          receipts={adjustmentInScope ? adjustment?.receipts : undefined}
          onClose={() => setAdjustment(undefined)}
          admission={adjustmentInScope ? adjustment?.admission : undefined}
          locale={locale ?? i18n.language}
          onReserved={() => onActionCompleted?.()}
        />
      )}

      {refundTarget ? (
        <AlgaPayRefundDialog
          isOpen={Boolean(refundTarget)}
          onClose={() => setRefundTarget(null)}
          invoiceId={refundTarget.invoiceId}
          invoiceNumber={refundTarget.invoiceNumber}
          clientName={refundTarget.clientName}
          payments={refundPaymentOptions}
          initialPaymentId={refundTarget.paymentReference}
          locale={locale}
          idPrefix="algapay-collections-refund"
          onRefunded={() => {
            setFeedback({
              type: 'success',
              message: t('payments.refund.queued', {
                defaultValue: 'Refund request submitted to AlgaPay.',
              }),
            });
            onActionCompleted?.();
          }}
        />
      ) : null}

      <Dialog
        id="algapay-collections-withdraw-dialog"
        isOpen={Boolean(withdrawTarget)}
        onClose={() => {
          if (withdrawBusy) return;
          setWithdrawTarget(null);
        }}
        title={t('payments.collections.withdrawDialogTitle', {
          defaultValue: 'Withdraw invoice from AlgaPay',
        })}
        width="small"
        footer={
          <>
            <Button
              id="algapay-collections-withdraw-cancel"
              type="button"
              variant="outline"
              disabled={withdrawBusy}
              onClick={() => setWithdrawTarget(null)}
            >
              {t('payments.refund.cancel', { defaultValue: 'Cancel' })}
            </Button>
            <Button
              id="algapay-collections-withdraw-confirm"
              variant="destructive"
              disabled={withdrawBusy}
              type="submit"
              form="algapay-collections-withdraw-form"
            >
              {withdrawBusy
                ? t('payments.collections.withdrawing', { defaultValue: 'Withdrawing...' })
                : t('payments.collections.confirmWithdraw', { defaultValue: 'Confirm withdrawal' })}
            </Button>
          </>
        }
      >
        <Form id="algapay-collections-withdraw-form" onSubmit={() => void handleConfirmWithdraw()}>
          {withdrawTarget ? (
            <p className="text-xs font-medium text-[rgb(var(--color-text-800))]">
              {withdrawTarget.invoiceNumber} · {withdrawTarget.clientName}
            </p>
          ) : null}
          <p className="text-xs text-[rgb(var(--color-text-600))]">
            {t('payments.collections.withdrawDialogBody', {
              defaultValue:
                'Withdrawing stops online collection at AlgaPay and records your reason in the audit log.',
            })}
          </p>
          <FormField
            label={t('payments.collections.withdrawReasonLabel', { defaultValue: 'Reason (audited)' })}
            required
            error={!withdrawReason.trim()
              ? t('common:form.missing.enterReason', { defaultValue: 'Enter a reason.' })
              : null}
          >
            <TextArea
              id="algapay-collections-withdraw-reason"
              value={withdrawReason}
              onChange={(e) => setWithdrawReason(e.target.value)}
              placeholder={t('payments.collections.withdrawReasonPlaceholder', {
                defaultValue: 'e.g. Client paying directly by wire transfer',
              })}
            />
          </FormField>
        </Form>
      </Dialog>
    </div>
  );
}

export default AlgaPayCollectionsPanel;
