'use client';

import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, RotateCcw } from 'lucide-react';
import { Alert, AlertDescription, AlertTitle } from '@alga-psa/ui/components/Alert';
import { Badge, type BadgeVariant } from '@alga-psa/ui/components/Badge';
import { Button } from '@alga-psa/ui/components/Button';
import { useFeatureFlag } from '@alga-psa/ui/hooks/useFeatureFlag';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  getAlgaPayInvoiceTimelineAction,
  type AlgaPayInvoiceTimelineResult,
} from '../../../actions/algapayOperationsActions';
import type {
  AlgaPayInvoiceTimelineEventKind,
} from '../../../services/algapay/operationsReadModel';
import {
  formatAlgaPayTimestamp,
  formatMinorAmount,
  isAlgaPayActionFailure,
} from '../payments/algaPayFormatting';
import { AlgaPayAdjustmentEntry } from '../payments/AlgaPayAdjustmentEntry';
import { AlgaPayPaymentRefreshError } from '../payments/AlgaPayPaymentRefreshError';
import { AlgaPayRefundDialog } from '../payments/AlgaPayRefundDialog';

export interface AlgaPayInvoiceTimelinePanelProps {
  invoiceId: string;
  isFinalized: boolean;
  readOnly?: boolean;
  refreshKey?: number;
  /** A parent that refreshes the invoice advances refreshKey here. */
  onUpdated?: () => void;
}

function eventBadgeVariant(kind: AlgaPayInvoiceTimelineEventKind, status: string): BadgeVariant {
  switch (kind) {
    case 'payment_settled':
    case 'discrepancy_resolved':
      return 'success';
    case 'payment_processing':
    case 'delegation':
    case 'delivery':
    case 'reservation':
    case 'refund_requested':
      return 'info';
    case 'payment_failed':
    case 'refund_failed':
    case 'dispute_opened':
    case 'discrepancy':
      return 'error';
    case 'payment_returned':
      return 'warning';
    case 'dispute_resolved':
      return status === 'won' ? 'success' : 'warning';
    case 'payout':
      return status === 'paid' ? 'success' : status === 'failed' ? 'error' : 'info';
    case 'refund_succeeded':
    case 'fee':
    default:
      return 'secondary';
  }
}

/**
 * Staff-facing AlgaPay chronological timeline, inline alerts, separate fees, payouts,
 * discrepancies, and permissioned Refund control for delegated invoices.
 *
 * Strictly gated behind `alga-pay` (default false): when off, renders nothing and fires zero queries.
 */
export function AlgaPayInvoiceTimelinePanel(props: AlgaPayInvoiceTimelinePanelProps) {
  const flag = useFeatureFlag('alga-pay', { defaultValue: false });
  if (!flag.enabled || !props.isFinalized || !props.invoiceId) return null;
  return <InvoiceTimeline key={JSON.stringify([props.invoiceId, props.readOnly ?? false])} {...props}
    adjustmentsEnabled={flag.resolved && !flag.loading && !flag.error} />;
}

function InvoiceTimeline({
  invoiceId, readOnly = false, refreshKey = 0, onUpdated, adjustmentsEnabled,
}: AlgaPayInvoiceTimelinePanelProps & { adjustmentsEnabled: boolean }) {
  const { t: tBilling } = useTranslation('msp/billing');
  const { t } = useTranslation('msp/invoicing');
  const { locale } = useFormatters();

  const version = useRef(0);
  const scope = useRef(0);
  const [loading, setLoading] = useState(true);
  const [refreshFailed, setRefreshFailed] = useState(false);
  const [data, setData] = useState<AlgaPayInvoiceTimelineResult | null>(null);
  const [expanded, setExpanded] = useState(true);
  const [refundDialogOpen, setRefundDialogOpen] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);

  const payoutStatusLabels: Record<string, string> = {
    pending: t('invoicePreview.algapay.payoutStatuses.pending', { defaultValue: 'Pending' }),
    in_transit: t('invoicePreview.algapay.payoutStatuses.inTransit', { defaultValue: 'In transit' }),
    paid: t('invoicePreview.algapay.payoutStatuses.paid', { defaultValue: 'Paid' }),
    failed: t('invoicePreview.algapay.payoutStatuses.failed', { defaultValue: 'Failed' }),
    canceled: t('invoicePreview.algapay.payoutStatuses.canceled', { defaultValue: 'Canceled' }),
  };
  // Keyed by the status codes the timeline events carry; the delegation and fee codes overlap with
  // the payment ones, so they have their own words.
  const eventStatusLabels: Record<string, string> = {
    ...payoutStatusLabels,
    cancelled: payoutStatusLabels.canceled,
    withdrawn: t('invoicePreview.algapay.states.withdrawn', { defaultValue: 'Withdrawn' }),
    partially_paid: t('invoicePreview.algapay.states.partiallyPaid', { defaultValue: 'Partially paid' }),
    collection_pending: t('invoicePreview.algapay.states.collectionInProgress', { defaultValue: 'Collection in progress' }),
    in_flight: t('invoicePreview.algapay.eventStatuses.inFlight', { defaultValue: 'In progress' }),
    succeeded: t('invoicePreview.algapay.eventStatuses.succeeded', { defaultValue: 'Succeeded' }),
    sent: t('invoicePreview.algapay.eventStatuses.sent', { defaultValue: 'Sent' }),
    delivered: t('invoicePreview.algapay.eventStatuses.delivered', { defaultValue: 'Delivered' }),
    delayed: t('invoicePreview.algapay.eventStatuses.delayed', { defaultValue: 'Delayed' }),
    bounced: t('invoicePreview.algapay.eventStatuses.bounced', { defaultValue: 'Bounced' }),
    reserved: t('invoicePreview.algapay.eventStatuses.reserved', { defaultValue: 'Reserved' }),
    confirmed: t('invoicePreview.algapay.eventStatuses.confirmed', { defaultValue: 'Confirmed' }),
    released: t('invoicePreview.algapay.eventStatuses.released', { defaultValue: 'Released' }),
    expired: t('invoicePreview.algapay.eventStatuses.expired', { defaultValue: 'Expired' }),
    processing: t('invoicePreview.algapay.eventStatuses.processing', { defaultValue: 'Processing' }),
    settled: t('invoicePreview.algapay.eventStatuses.settled', { defaultValue: 'Settled' }),
    returned: t('invoicePreview.algapay.eventStatuses.returned', { defaultValue: 'Returned' }),
    refunded: t('invoicePreview.algapay.eventStatuses.refunded', { defaultValue: 'Refunded' }),
    open: t('invoicePreview.algapay.eventStatuses.open', { defaultValue: 'Open' }),
    opened: t('invoicePreview.algapay.eventStatuses.opened', { defaultValue: 'Opened' }),
    won: t('invoicePreview.algapay.eventStatuses.won', { defaultValue: 'Won' }),
    lost: t('invoicePreview.algapay.eventStatuses.lost', { defaultValue: 'Lost' }),
    resolved: t('invoicePreview.algapay.eventStatuses.resolved', { defaultValue: 'Resolved' }),
  };
  const delegationStatusLabels: Record<string, string> = {
    open: t('invoicePreview.algapay.states.active', { defaultValue: 'Active' }),
    expired: t('invoicePreview.algapay.states.authorityExpired', { defaultValue: 'Authority expired' }),
  };
  const feeKindLabels: Record<string, string> = {
    processing: t('invoicePreview.algapay.feeKinds.processing', { defaultValue: 'Processing fee' }),
    return: t('invoicePreview.algapay.feeKinds.return', { defaultValue: 'Return fee' }),
    dispute: t('invoicePreview.algapay.feeKinds.dispute', { defaultValue: 'Dispute fee' }),
    payout: t('invoicePreview.algapay.feeKinds.payout', { defaultValue: 'Payout fee' }),
  };
  const eventStatusLabel = (kind: AlgaPayInvoiceTimelineEventKind, status: string): string =>
    (kind === 'delegation' ? delegationStatusLabels[status] : kind === 'fee' ? feeKindLabels[status] : undefined)
    ?? eventStatusLabels[status]
    ?? status.replace(/_/g, ' ');

  const loadTimeline = useCallback(async () => {
    const request = ++version.current;
    const requestScope = scope.current;
    setLoading(true);
    try {
      const result = await getAlgaPayInvoiceTimelineAction(invoiceId);
      if (requestScope !== scope.current) return;
      if (!result || isAlgaPayActionFailure(result) || result.timeline.invoiceId !== invoiceId) {
        version.current++;
        setLoading(false);
        setRefreshFailed(false);
        setData(null);
        setFeedback(null);
        setRefundDialogOpen(false);
        return;
      }
      if (request !== version.current) return;
      setRefreshFailed(false);
      setData(result);
    } catch {
      if (request === version.current) setRefreshFailed(true);
    } finally {
      if (request === version.current) setLoading(false);
    }
  }, [invoiceId]);

  useLayoutEffect(() => () => { scope.current++; }, []);
  useLayoutEffect(() => () => { version.current++; }, [refreshKey]);
  useEffect(() => { void loadTimeline(); }, [loadTimeline, refreshKey]);

  const refreshAfterUpdate = onUpdated ?? (() => void loadTimeline());
  const refreshError = refreshFailed
    ? <AlgaPayPaymentRefreshError refreshing={loading} onRetry={() => void loadTimeline()} />
    : null;
  if (!data) return refreshError;

  const { timeline: view, permissions } = data;
  const eligibleRefundPayments = view.refundablePayments.filter(
    (p) => p.eligible && p.remainingRefundableMinor > 0,
  );
  const showRefundButton =
    !readOnly && permissions.canRefund && eligibleRefundPayments.length > 0;

  return (
    <div
      id="algapay-invoice-timeline-panel"
      data-testid="algapay-invoice-timeline-panel"
      className="mb-block space-y-field rounded-lg border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] p-card"
    >
      <div className="flex flex-wrap items-center justify-between gap-toolbar">
        <button
          id="algapay-invoice-timeline-toggle"
          type="button"
          onClick={() => setExpanded((prev) => !prev)}
          className="inline-flex items-center gap-label text-sm font-semibold text-[rgb(var(--color-text-900))]"
        >
          {expanded ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
          <span>
            {t('invoicePreview.algapay.timelineTitle', {
              defaultValue: 'AlgaPay payment activity & timeline',
            })}
          </span>
          <Badge variant="default-muted" size="sm">
            {view.timeline.length}
          </Badge>
        </button>

        <div className="flex flex-wrap items-center gap-toolbar">
          {view.totalFeesMinor > 0 ? (
            <span
              id="algapay-invoice-fees-total"
              className="text-xs text-[rgb(var(--color-text-600))]"
            >
              {t('invoicePreview.algapay.feesLabel', { defaultValue: 'AlgaPay fees:' })}{' '}
              <strong className="text-[rgb(var(--color-text-900))]">
                {formatMinorAmount(view.totalFeesMinor, view.currencyCode, locale)}
              </strong>
            </span>
          ) : null}

          {!readOnly && (
            <AlgaPayAdjustmentEntry
              enabled={adjustmentsEnabled}
              invoiceId={invoiceId}
              eligibilityRefresh={refreshKey}
              locale={locale}
              onReserved={refreshAfterUpdate}
              legacy={showRefundButton ? (
                <Button
                  id="algapay-invoice-refund-button"
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    setFeedback(null);
                    setRefundDialogOpen(true);
                  }}
                >
                  <RotateCcw className="mr-1.5 h-3.5 w-3.5" />
                  {t('invoicePreview.algapay.issueRefund', { defaultValue: 'Issue refund' })}
                </Button>
              ) : null}
            />
          )}
        </div>
      </div>

      {refreshError}

      {feedback ? (
        <Alert id="algapay-invoice-timeline-feedback" variant="success">
          <AlertDescription className="text-xs">{feedback}</AlertDescription>
        </Alert>
      ) : null}

      {view.alerts.length > 0 ? (
        <div id="algapay-invoice-timeline-alerts" className="space-y-head">
          {view.alerts.map((alert) => (
            <Alert
              key={alert.id}
              id={`algapay-invoice-alert-${alert.kind}`}
              variant={
                alert.severity === 'error'
                  ? 'destructive'
                  : alert.severity === 'warning'
                    ? 'warning'
                    : 'info'
              }
            >
              <AlertTitle className="text-xs font-semibold">{alert.title}</AlertTitle>
              <AlertDescription className="text-xs">{alert.detail}</AlertDescription>
            </Alert>
          ))}
        </div>
      ) : null}

      {expanded ? (
        <div className="space-y-field">
          {view.payouts.length > 0 ? (
            <div
              id="algapay-invoice-payouts-strip"
              className="flex flex-wrap items-center gap-toolbar rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-background))] px-3 py-2 text-xs"
            >
              <span className="font-medium text-[rgb(var(--color-text-700))]">
                {t('invoicePreview.algapay.payoutsLabel', { defaultValue: 'Linked payouts:' })}
              </span>
              {view.payouts.map((p) => (
                <Badge
                  key={p.payoutId}
                  variant={p.status === 'paid' ? 'success' : p.status === 'failed' ? 'error' : 'info'}
                  size="sm"
                >
                  {t('invoicePreview.algapay.payoutSummary', {
                    payoutId: p.payoutId,
                    status: payoutStatusLabels[p.status] ?? p.status,
                    amount: formatMinorAmount(p.netAmountMinor, p.currencyCode, locale),
                    date: p.arrivalDate,
                    defaultValue: '{{payoutId}} · {{status}} · Net {{amount}} ({{date}})',
                  })}
                </Badge>
              ))}
            </div>
          ) : null}

          <ol
            id="algapay-invoice-timeline-list"
            className="space-y-head border-l-2 border-[rgb(var(--color-border-200))] pl-3"
          >
            {view.timeline.map((evt) => (
              <li
                key={evt.eventKey}
                className="rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-background))] p-2.5 text-xs"
              >
                <div className="flex flex-wrap items-center justify-between gap-toolbar">
                  <div className="flex flex-wrap items-center gap-label">
                    <Badge variant={eventBadgeVariant(evt.kind, evt.status)} size="sm">
                      {eventStatusLabel(evt.kind, evt.status)}
                    </Badge>
                    <span className="font-medium text-[rgb(var(--color-text-900))]">
                      {evt.title}
                    </span>
                    {evt.paymentDisplayReference ? (
                      <span className="text-[rgb(var(--color-text-500))]">
                        {tBilling('payments.adjustments.paymentReference', { reference: evt.paymentDisplayReference })}
                      </span>
                    ) : evt.reference ? (
                      <span className="text-[rgb(var(--color-text-500))]">
                        ({evt.reference})
                      </span>
                    ) : null}
                  </div>
                  <div className="flex items-center gap-toolbar">
                    {evt.amountMinor !== null && evt.currencyCode ? (
                      <span className="font-semibold text-[rgb(var(--color-text-900))]">
                        {formatMinorAmount(evt.amountMinor, evt.currencyCode, locale)}
                      </span>
                    ) : null}
                    <span className="text-[11px] text-[rgb(var(--color-text-500))]">
                      {formatAlgaPayTimestamp(evt.occurredAt, locale) ?? evt.occurredAt}
                    </span>
                  </div>
                </div>
                {evt.detail ? (
                  <p className="mt-help text-[rgb(var(--color-text-600))]">{evt.detail}</p>
                ) : null}
                {evt.actorName ? (
                  <p className="mt-title text-[11px] text-[rgb(var(--color-text-500))]">
                    {t('invoicePreview.algapay.byActor', { defaultValue: 'By:' })} {evt.actorName}
                  </p>
                ) : null}
                {evt.evidenceDueBy ? (
                  <p className="mt-title text-[11px] text-[rgb(var(--badge-error-text))]">
                    {t('invoicePreview.algapay.evidenceDueBy', { defaultValue: 'Evidence due:' })}{' '}
                    {formatAlgaPayTimestamp(evt.evidenceDueBy, locale) ?? evt.evidenceDueBy}
                  </p>
                ) : null}
              </li>
            ))}
          </ol>
        </div>
      ) : null}

      {showRefundButton ? (
        <AlgaPayRefundDialog
          isOpen={refundDialogOpen}
          onClose={() => setRefundDialogOpen(false)}
          invoiceId={invoiceId}
          invoiceNumber={view.invoiceNumber}
          clientName={view.clientName}
          payments={eligibleRefundPayments}
          locale={locale}
          idPrefix="algapay-invoice-refund"
          onRefunded={() => {
            setFeedback(
              t('invoicePreview.algapay.refundQueued', {
                defaultValue: 'AlgaPay refund request submitted.',
              }),
            );
            refreshAfterUpdate();
          }}
        />
      ) : null}
    </div>
  );
}

export default AlgaPayInvoiceTimelinePanel;
