'use client';

import React from 'react';
import { Receipt } from 'lucide-react';
import { Card, CardContent, CardHeader, CardTitle } from '@alga-psa/ui/components/Card';
import { Badge } from '@alga-psa/ui/components/Badge';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { AlgaPayFeeScheduleView } from '../../../services/algapay/connectionService';
import {
  formatAlgaPayTimestamp,
  formatBasisPointsPercent,
  formatMinorAmount,
} from './algaPayFormatting';

interface AlgaPayFeeScheduleCardProps {
  feeSchedule: AlgaPayFeeScheduleView | null;
  isStale: boolean;
  locale?: string;
}

export function AlgaPayFeeScheduleCard({
  feeSchedule,
  isStale,
  locale,
}: AlgaPayFeeScheduleCardProps): React.JSX.Element {
  const { t } = useTranslation('msp/billing');

  const formatFeeAmount = (minorUnits: number, currency: string): string => {
    const formatted = formatMinorAmount(minorUnits, currency, locale);
    if (minorUnits === 0) {
      return t('payments.fees.zeroFeeFormatted', {
        amount: formatted,
        defaultValue: '{{amount}} (no fee)',
      });
    }
    return formatted;
  };

  return (
    <Card id="algapay-fee-schedule-card">
      <CardHeader className="pb-2">
        <div className="flex items-center justify-between gap-toolbar">
          <CardTitle className="flex items-center gap-toolbar text-sm font-semibold text-[rgb(var(--color-text-800))] min-w-0">
            <Receipt className="h-4 w-4 flex-shrink-0 text-[rgb(var(--color-primary-500))]" />
            <span className="truncate">
              {t('payments.fees.title', { defaultValue: 'Fee schedule' })}
            </span>
          </CardTitle>
          <div className="flex items-center gap-1.5 flex-shrink-0">
            {isStale && (
              <Badge id="algapay-fees-stale-badge" variant="warning" size="sm">
                {t('payments.badges.stale', { defaultValue: 'Stale' })}
              </Badge>
            )}
            {feeSchedule && (
              <Badge id="algapay-fees-currency-badge" variant="secondary" size="sm">
                {feeSchedule.currency}
              </Badge>
            )}
          </div>
        </div>
      </CardHeader>

      <CardContent className="pt-1">
        {feeSchedule === null ? (
          <p
            id="algapay-fees-unavailable"
            className="text-sm text-[rgb(var(--color-text-400))]"
          >
            {t('payments.fees.unavailable', {
              defaultValue: 'Fees unavailable. Rates will appear once AlgaPay publishes an active fee schedule.',
            })}
          </p>
        ) : (
          <div className="space-y-block">
            {isStale && (
              <p className="text-xs text-[rgb(var(--color-text-500))]">
                {t('payments.fees.staleNotice', {
                  defaultValue: 'Showing the last synced fee schedule. Refresh when the connection is back online.',
                })}
              </p>
            )}

            <div className="space-y-fact text-sm">
              <div className="flex items-center justify-between gap-toolbar">
                <span className="text-[rgb(var(--color-text-500))]">
                  {t('payments.fees.cardLabel', { defaultValue: 'Card processing' })}
                </span>
                <span
                  id="algapay-fee-card-value"
                  className="font-medium text-[rgb(var(--color-text-800))] flex-shrink-0"
                >
                  {t('payments.fees.cardRateFormat', {
                    percentage: formatBasisPointsPercent(feeSchedule.card.percentageBasisPoints, locale),
                    fixed: formatFeeAmount(feeSchedule.card.fixedAmount, feeSchedule.currency),
                    defaultValue: '{{percentage}} + {{fixed}}',
                  })}
                </span>
              </div>

              <div className="flex items-center justify-between gap-toolbar">
                <span className="text-[rgb(var(--color-text-500))]">
                  {t('payments.fees.achDebitLabel', { defaultValue: 'ACH debit' })}
                </span>
                <span
                  id="algapay-fee-ach-value"
                  className="font-medium text-[rgb(var(--color-text-800))] flex-shrink-0"
                >
                  {formatFeeAmount(feeSchedule.achDebit.flatAmount, feeSchedule.currency)}
                </span>
              </div>

              <div className="flex items-center justify-between gap-toolbar">
                <span className="text-[rgb(var(--color-text-500))]">
                  {t('payments.fees.returnFeeLabel', { defaultValue: 'Return fee' })}
                </span>
                <span
                  id="algapay-fee-return-value"
                  className="font-medium text-[rgb(var(--color-text-800))] flex-shrink-0"
                >
                  {formatFeeAmount(feeSchedule.returnFee, feeSchedule.currency)}
                </span>
              </div>

              <div className="flex items-center justify-between gap-toolbar">
                <span className="text-[rgb(var(--color-text-500))]">
                  {t('payments.fees.disputeFeeLabel', { defaultValue: 'Dispute fee' })}
                </span>
                <span
                  id="algapay-fee-dispute-value"
                  className="font-medium text-[rgb(var(--color-text-800))] flex-shrink-0"
                >
                  {formatFeeAmount(feeSchedule.disputeFee, feeSchedule.currency)}
                </span>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-x-toolbar gap-y-1 border-t border-[rgb(var(--color-border-100))] pt-2 text-xs text-[rgb(var(--color-text-400))]">
              <span id="algapay-fee-schedule-version">
                {t('payments.fees.version', {
                  version: feeSchedule.version,
                  defaultValue: 'Schedule {{version}}',
                })}
              </span>
              {formatAlgaPayTimestamp(feeSchedule.effectiveAt, locale) && (
                <>
                  <span aria-hidden="true">&middot;</span>
                  <span id="algapay-fee-schedule-effective-at">
                    {t('payments.fees.effectiveAt', {
                      date: formatAlgaPayTimestamp(feeSchedule.effectiveAt, locale),
                      defaultValue: 'Effective {{date}}',
                    })}
                  </span>
                </>
              )}
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
