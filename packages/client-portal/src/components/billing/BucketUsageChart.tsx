'use client';

import React from 'react';
import { Badge } from '@alga-psa/ui/components/Badge';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { ClientBucketUsageResult } from '@alga-psa/client-portal/actions';
import {
  getRemainingMinutes,
  getBucketMeterColors,
  formatBucketHours,
  unnamedPoolLabel,
} from './bucketUsageMeter';
import { usePortalDateFormatter } from './usePortalDateFormatter';

interface BucketUsageChartProps {
  bucketData: ClientBucketUsageResult;
}

const BucketUsageChart: React.FC<BucketUsageChartProps> = React.memo(({ bucketData }) => {
  const { t } = useTranslation('features/billing');
  const { formatDate } = usePortalDateFormatter();
  const percentage = Math.round(bucketData.percentage_used);

  const remainingMinutes = getRemainingMinutes(bucketData);
  const totalWithRollover = bucketData.total_minutes + bucketData.rolled_over_minutes;
  const remainingHours = remainingMinutes / 60;
  const isOver = remainingMinutes < 0;
  const overHours = isOver ? -remainingHours : 0;
  const meterColors = getBucketMeterColors(remainingMinutes, totalWithRollover);

  const clampPercent = (value: number): number => Math.max(0, Math.min(100, value));

  let baseFillPercent = clampPercent(percentage);
  let overFillPercent = 0;
  if (isOver && percentage > 100) {
    // Overage: scale total consumption (used) onto the full track so the
    // overage stays INSIDE the bar instead of painting a segment beyond it.
    // With percentage_used uncapped upstream (2513% has been observed live),
    // an unclamped `width: percentage - 100` would streak far past the track.
    // base = 100 * total/used = 100 * 100/percentage; red = the remainder.
    baseFillPercent = clampPercent((100 * 100) / percentage);
    overFillPercent = clampPercent(100 - baseFillPercent);
  }
  const hasPeriod = Boolean(bucketData.period_start && bucketData.period_end);

  // Empty rather than 'N/A' for a missing bound: the chip is only rendered
  // when both ends exist. The shared formatter keeps the date-only value in
  // UTC, so the chip is not shifted by the viewer's timezone.
  const formatPeriodChipDate = (dateStr: string | undefined): string =>
    (dateStr ? formatDate(dateStr) : '');

  return (
    <div className={`border rounded-lg p-card shadow-sm ${meterColors.bgLight} ${meterColors.border}`}>
      <div className="flex justify-between items-start mb-head">
        <div>
          <h4 className="font-medium text-gray-900">{bucketData.service_name || bucketData.display_label || unnamedPoolLabel(bucketData, t)}</h4>
        </div>
        {hasPeriod && (
          <span className="inline-flex items-center rounded-full bg-gray-100 px-2.5 py-0.5 text-xs font-medium text-gray-600">
            {formatPeriodChipDate(bucketData.period_start)} – {formatPeriodChipDate(bucketData.period_end)}
          </span>
        )}
      </div>

      <div className="mt-block">
        {isOver ? (
          <div className="flex items-center gap-toolbar">
            <span className={`text-lg font-semibold ${meterColors.text}`}>
              {t('bucket.overageSummary', {
                hours: formatBucketHours(overHours),
                defaultValue: '{{hours}} hours over',
              })}
            </span>
            <Badge variant="error">{t('bucket.overBucket', 'OVER BUCKET')}</Badge>
          </div>
        ) : bucketData.rolled_over_minutes > 0 ? (
          <div className="text-lg font-semibold text-gray-900">
            {t('bucket.remainingSummaryWithRollover', {
              remaining: formatBucketHours(remainingHours),
              total: formatBucketHours(bucketData.hours_total),
              rollover: formatBucketHours(bucketData.rolled_over_minutes / 60),
              defaultValue: '{{remaining}} hours left of {{total}} (incl. {{rollover}} rollover)',
            })}
          </div>
        ) : (
          <div className="text-lg font-semibold text-gray-900">
            {t('bucket.remainingSummary', {
              remaining: formatBucketHours(remainingHours),
              total: formatBucketHours(bucketData.hours_total),
              defaultValue: '{{remaining}} hours left of {{total}}',
            })}
          </div>
        )}

        <div className="mt-fact flex justify-between items-center mb-fact">
          <span className="text-sm font-medium">{t('bucket.usage', 'Usage')}</span>
          <span className={`text-sm font-medium ${meterColors.text}`}>
            {percentage}%
          </span>
        </div>
        <div className="relative w-full h-2.5 overflow-hidden rounded-full">
          <div className="absolute inset-0 bg-gray-200 rounded-full"></div>
          <div
            className={`absolute inset-y-0 left-0 ${isOver ? 'rounded-l-full' : 'rounded-full'} ${meterColors.bg}`}
            style={{ width: `${baseFillPercent}%` }}
          ></div>
          {overFillPercent > 0 && (
            <div
              className="absolute inset-y-0 rounded-r-full bg-destructive"
              style={{ left: `${baseFillPercent}%`, width: `${overFillPercent}%` }}
            ></div>
          )}
        </div>
        <div className="flex justify-between mt-1 text-xs text-gray-500">
          <span>
            {t('bucket.usedHours', {
              hours: formatBucketHours(bucketData.hours_used),
              defaultValue: '{{hours}}h used',
            })}
          </span>
          <span>
            {isOver
              ? t('bucket.overHours', {
                  hours: formatBucketHours(overHours),
                  defaultValue: '{{hours}}h OVER',
                })
              : t('bucket.leftHours', {
                  hours: formatBucketHours(remainingHours),
                  defaultValue: '{{hours}}h left',
                })}
          </span>
        </div>
      </div>
    </div>
  );
});

// Add display name for debugging
BucketUsageChart.displayName = 'BucketUsageChart';

export default BucketUsageChart;
