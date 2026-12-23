'use client';

import React, { useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@alga-psa/ui/components/Card';
import { Button } from '@alga-psa/ui/components/Button';
import { Badge, type BadgeVariant } from '@alga-psa/ui/components/Badge';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import Drawer from '@alga-psa/ui/components/Drawer';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@alga-psa/ui/components/Table';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { AlgaPayPayoutView } from '../../../services/algapay/operationsReadModel';
import { formatAlgaPayTimestamp, formatMinorAmount } from './algaPayFormatting';

export interface AlgaPayPayoutsPanelProps {
  payouts: AlgaPayPayoutView[];
  locale?: string;
  refreshing?: boolean;
  onRefreshPayouts?: () => void;
}

function payoutBadgeVariant(status: AlgaPayPayoutView['status']): BadgeVariant {
  switch (status) {
    case 'paid':
      return 'success';
    case 'pending':
    case 'in_transit':
      return 'info';
    case 'failed':
      return 'error';
    case 'canceled':
      return 'default-muted';
  }
}

export function AlgaPayPayoutsPanel({
  payouts,
  locale,
  refreshing = false,
  onRefreshPayouts,
}: AlgaPayPayoutsPanelProps): React.JSX.Element {
  const { t } = useTranslation('msp/billing');
  const [selectedPayout, setSelectedPayout] = useState<AlgaPayPayoutView | null>(null);

  const translatePayoutStatus = (status: AlgaPayPayoutView['status']): string => {
    switch (status) {
      case 'pending':
        return t('payments.payouts.status.pending', { defaultValue: 'Pending' });
      case 'in_transit':
        return t('payments.payouts.status.inTransit', { defaultValue: 'In transit' });
      case 'paid':
        return t('payments.payouts.status.paid', { defaultValue: 'Paid' });
      case 'failed':
        return t('payments.payouts.status.failed', { defaultValue: 'Failed' });
      case 'canceled':
        return t('payments.payouts.status.canceled', { defaultValue: 'Canceled' });
    }
  };

  return (
    <div id="algapay-payouts-panel" className="space-y-4">
      <Card id="algapay-payouts-card">
        <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 p-4 pb-3">
          <div>
            <CardTitle className="text-sm font-semibold text-[rgb(var(--color-text-900))]">
              {t('payments.payouts.title', { defaultValue: 'Merchant payouts' })}
            </CardTitle>
            <CardDescription className="text-xs text-[rgb(var(--color-text-500))]">
              {t('payments.payouts.description', {
                defaultValue:
                  'Settlement payouts with gross, fee, and net breakdowns linked to settled invoices.',
              })}
            </CardDescription>
          </div>
          {onRefreshPayouts ? (
            <Button
              id="algapay-payouts-refresh-button"
              type="button"
              variant="outline"
              size="sm"
              disabled={refreshing}
              onClick={onRefreshPayouts}
            >
              <RefreshCw className={`mr-1.5 h-3.5 w-3.5 ${refreshing ? 'animate-spin' : ''}`} />
              {refreshing
                ? t('payments.payouts.refreshing', { defaultValue: 'Refreshing...' })
                : t('payments.payouts.refresh', { defaultValue: 'Refresh payouts' })}
            </Button>
          ) : null}
        </CardHeader>
        <CardContent className="p-4 pt-0">
          {payouts.length === 0 ? (
            <div
              id="algapay-payouts-empty"
              className="rounded-md border border-dashed border-[rgb(var(--color-border-200))] p-6 text-center text-xs text-[rgb(var(--color-text-500))]"
            >
              {t('payments.payouts.empty', {
                defaultValue: 'No payouts have been recorded yet.',
              })}
            </div>
          ) : (
            <div className="overflow-x-auto">
              <Table id="algapay-payouts-table">
                <TableHeader>
                  <TableRow>
                    <TableHead>{t('payments.payouts.columns.reference', { defaultValue: 'Payout' })}</TableHead>
                    <TableHead>{t('payments.payouts.columns.status', { defaultValue: 'Status' })}</TableHead>
                    <TableHead>{t('payments.payouts.columns.arrival', { defaultValue: 'Arrival / Paid' })}</TableHead>
                    <TableHead>{t('payments.payouts.columns.gross', { defaultValue: 'Gross' })}</TableHead>
                    <TableHead>{t('payments.payouts.columns.fees', { defaultValue: 'Fees' })}</TableHead>
                    <TableHead>{t('payments.payouts.columns.net', { defaultValue: 'Net' })}</TableHead>
                    <TableHead>{t('payments.payouts.columns.payments', { defaultValue: 'Payments' })}</TableHead>
                    <TableHead className="text-right">{t('payments.payouts.columns.details', { defaultValue: 'Details' })}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {payouts.map((payout, idx) => (
                    <TableRow key={payout.payoutId}>
                      <TableCell>
                        <span className="font-medium text-[rgb(var(--color-text-900))]">
                          {payout.payoutId}
                        </span>
                      </TableCell>
                      <TableCell>
                        <div className="space-y-1">
                          <Badge variant={payoutBadgeVariant(payout.status)} size="sm">
                            {translatePayoutStatus(payout.status)}
                          </Badge>
                          {payout.failureReason ? (
                            <p className="text-[11px] text-[rgb(var(--badge-error-text))]">
                              {payout.failureReason}
                            </p>
                          ) : null}
                        </div>
                      </TableCell>
                      <TableCell>
                        <div className="text-xs text-[rgb(var(--color-text-800))]">
                          {payout.arrivalDate}
                        </div>
                        {payout.paidAt ? (
                          <div className="text-[11px] text-[rgb(var(--color-text-500))]">
                            {t('payments.payouts.paidAt', { defaultValue: 'Paid:' })}{' '}
                            {formatAlgaPayTimestamp(payout.paidAt, locale)}
                          </div>
                        ) : null}
                      </TableCell>
                      <TableCell>
                        {formatMinorAmount(payout.grossAmountMinor, payout.currencyCode, locale)}
                      </TableCell>
                      <TableCell>
                        {formatMinorAmount(payout.feeAmountMinor, payout.currencyCode, locale)}
                      </TableCell>
                      <TableCell className="font-semibold text-[rgb(var(--color-text-900))]">
                        {formatMinorAmount(payout.netAmountMinor, payout.currencyCode, locale)}
                      </TableCell>
                      <TableCell>
                        <span className="text-xs text-[rgb(var(--color-text-600))]">
                          {payout.paymentCount}
                        </span>
                      </TableCell>
                      <TableCell className="text-right">
                        <Button
                          id={`algapay-payout-detail-btn-${idx}`}
                          type="button"
                          variant="outline"
                          size="sm"
                          onClick={() => setSelectedPayout(payout)}
                        >
                          {t('payments.payouts.viewDetail', { defaultValue: 'View details' })}
                        </Button>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </CardContent>
      </Card>

      <Drawer
        id="algapay-payout-detail-drawer"
        isOpen={Boolean(selectedPayout)}
        onClose={() => setSelectedPayout(null)}
        width="560px"
        footer={
          <Button
            id="algapay-payout-detail-close"
            type="button"
            variant="outline"
            onClick={() => setSelectedPayout(null)}
          >
            {t('payments.payouts.close', { defaultValue: 'Close' })}
          </Button>
        }
      >
        {selectedPayout ? (
          <div className="space-y-4">
            <div className="space-y-1">
              <div className="flex items-center gap-2">
                <h3 className="text-base font-semibold text-[rgb(var(--color-text-900))]">
                  {t('payments.payouts.drawerTitle', { defaultValue: 'Payout details' })} ·{' '}
                  {selectedPayout.payoutId}
                </h3>
                <Badge variant={payoutBadgeVariant(selectedPayout.status)} size="sm">
                  {translatePayoutStatus(selectedPayout.status)}
                </Badge>
              </div>
              <p className="text-xs text-[rgb(var(--color-text-500))]">
                {t('payments.payouts.arrivalDate', { defaultValue: 'Arrival date:' })}{' '}
                {selectedPayout.arrivalDate}
                {selectedPayout.paidAt
                  ? ` · ${t('payments.payouts.paidAt', { defaultValue: 'Paid:' })} ${formatAlgaPayTimestamp(selectedPayout.paidAt, locale)}`
                  : ''}
              </p>
            </div>

            {selectedPayout.failureReason ? (
              <Alert variant="destructive" id="algapay-payout-failure-alert">
                <AlertDescription className="text-xs">
                  {selectedPayout.failureReason}
                </AlertDescription>
              </Alert>
            ) : null}

            <div className="grid grid-cols-3 gap-3 rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-background))] p-3 text-xs">
              <div>
                <div className="text-[rgb(var(--color-text-500))]">
                  {t('payments.payouts.columns.gross', { defaultValue: 'Gross' })}
                </div>
                <div className="mt-0.5 font-semibold text-[rgb(var(--color-text-900))]">
                  {formatMinorAmount(
                    selectedPayout.grossAmountMinor,
                    selectedPayout.currencyCode,
                    locale,
                  )}
                </div>
              </div>
              <div>
                <div className="text-[rgb(var(--color-text-500))]">
                  {t('payments.payouts.columns.fees', { defaultValue: 'Fees' })}
                </div>
                <div className="mt-0.5 font-semibold text-[rgb(var(--color-text-900))]">
                  {formatMinorAmount(
                    selectedPayout.feeAmountMinor,
                    selectedPayout.currencyCode,
                    locale,
                  )}
                </div>
              </div>
              <div>
                <div className="text-[rgb(var(--color-text-500))]">
                  {t('payments.payouts.columns.net', { defaultValue: 'Net' })}
                </div>
                <div className="mt-0.5 font-semibold text-[rgb(var(--color-text-900))]">
                  {formatMinorAmount(
                    selectedPayout.netAmountMinor,
                    selectedPayout.currencyCode,
                    locale,
                  )}
                </div>
              </div>
            </div>

            <div className="space-y-2">
              <h4 className="text-xs font-semibold uppercase tracking-wide text-[rgb(var(--color-text-600))]">
                {t('payments.payouts.includedPayments', { defaultValue: 'Included invoices & payments' })}
              </h4>
              {selectedPayout.linkedPayments.length === 0 ? (
                <p className="text-xs text-[rgb(var(--color-text-500))]">
                  {t('payments.payouts.noLinkedPayments', {
                    defaultValue: 'No linked invoice payments found for this payout.',
                  })}
                </p>
              ) : (
                <Table id="algapay-payout-linked-payments-table">
                  <TableHeader>
                    <TableRow>
                      <TableHead>{t('payments.payouts.invoiceColumn', { defaultValue: 'Invoice' })}</TableHead>
                      <TableHead>{t('payments.payouts.clientColumn', { defaultValue: 'Client' })}</TableHead>
                      <TableHead>{t('payments.payouts.paymentRefColumn', { defaultValue: 'Payment ref' })}</TableHead>
                      <TableHead className="text-right">{t('payments.payouts.amountColumn', { defaultValue: 'Amount' })}</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {selectedPayout.linkedPayments.map((lp) => (
                      <TableRow key={lp.paymentReference}>
                        <TableCell className="font-medium text-[rgb(var(--color-text-900))]">
                          {lp.invoiceNumber ?? '—'}
                        </TableCell>
                        <TableCell className="text-xs text-[rgb(var(--color-text-700))]">
                          {lp.clientName ?? '—'}
                        </TableCell>
                        <TableCell className="text-xs text-[rgb(var(--color-text-600))]">
                          {lp.paymentReference}
                        </TableCell>
                        <TableCell className="text-right text-xs font-medium text-[rgb(var(--color-text-900))]">
                          {lp.amountMinor !== null
                            ? formatMinorAmount(lp.amountMinor, lp.currencyCode, locale)
                            : '—'}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )}
            </div>
          </div>
        ) : null}
      </Drawer>
    </div>
  );
}

export default AlgaPayPayoutsPanel;
