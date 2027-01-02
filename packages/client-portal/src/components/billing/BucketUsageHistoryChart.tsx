'use client';

import React, { useMemo } from 'react';
import { Card } from '@alga-psa/ui/components/Card';
import { TrendingUp, TrendingDown, Minus } from 'lucide-react';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { usePortalDateFormatter } from './usePortalDateFormatter';

interface BucketUsageHistoryData {
  period_start: string;
  period_end: string;
  percentage_used: number;
  hours_used: number;
  hours_total: number;
}

interface BucketUsageHistoryChartProps {
  serviceName: string;
  historyData: BucketUsageHistoryData[];
}

const BucketUsageHistoryChart: React.FC<BucketUsageHistoryChartProps> = React.memo(({
  serviceName,
  historyData
}) => {
  const { t } = useTranslation('client-portal');
  const { formatDayMonth } = usePortalDateFormatter();

  // Sort data by period start date
  const sortedData = useMemo(() => {
    return [...historyData].sort((a, b) =>
      new Date(a.period_start).getTime() - new Date(b.period_start).getTime()
    );
  }, [historyData]);

  // Calculate trend
  const trend = useMemo(() => {
    if (sortedData.length < 2) return { direction: 'stable', percentage: 0 };

    const latest = sortedData[sortedData.length - 1];
    const previous = sortedData[sortedData.length - 2];
    const change = latest.percentage_used - previous.percentage_used;

    if (Math.abs(change) < 5) return { direction: 'stable', percentage: 0 };
    return {
      direction: change > 0 ? 'up' : 'down',
      percentage: Math.abs(change)
    };
  }, [sortedData]);

  // Get max value for scaling
  const maxPercentage = useMemo(() => {
    return Math.max(...sortedData.map(d => d.percentage_used), 100);
  }, [sortedData]);

  if (sortedData.length === 0) {
    return null;
  }

  return (
    <Card className="p-card">
      <div className="flex justify-between items-start mb-head">
        <div>
          <h4 className="font-medium text-gray-900">{serviceName}</h4>
          <p className="text-sm text-gray-500">{t('billing.bucketHistory.title', { defaultValue: 'Usage history' })}</p>
        </div>
        <div className="flex items-center text-sm">
          {trend.direction === 'up' && (
            <>
              <TrendingUp className="h-4 w-4 text-red-500 mr-toolbar" />
              <span className="text-red-600">+{trend.percentage.toFixed(1)}%</span>
            </>
          )}
          {trend.direction === 'down' && (
            <>
              <TrendingDown className="h-4 w-4 text-green-500 mr-toolbar" />
              <span className="text-green-600">-{trend.percentage.toFixed(1)}%</span>
            </>
          )}
          {trend.direction === 'stable' && (
            <>
              <Minus className="h-4 w-4 text-gray-500 mr-toolbar" />
              <span className="text-gray-600">{t('billing.bucketHistory.trendStable', { defaultValue: 'Stable' })}</span>
            </>
          )}
        </div>
      </div>

      {/* Bar chart */}
      <div className="space-y-fact">
        {sortedData.map((period, index) => {
          const percentage = Math.round(period.percentage_used);
          const barColor = percentage >= 90 ? 'bg-destructive' :
                          percentage >= 75 ? 'bg-warning' :
                          'bg-success';
          const isLatest = index === sortedData.length - 1;

          return (
            <div key={`${period.period_start}-${period.period_end}`} className="relative">
              <div className="flex items-center gap-toolbar mb-fact">
                <span className="text-xs text-gray-600 w-20">
                  {formatDayMonth(period.period_start)}
                </span>
                <div className="flex-1 bg-gray-200 rounded-full h-6 relative overflow-hidden">
                  <div
                    className={`h-full rounded-full transition-all duration-300 ${barColor} ${
                      isLatest ? 'opacity-100' : 'opacity-70'
                    }`}
                    style={{ width: `${Math.min(percentage, 100)}%` }}
                  >
                    <div className="absolute inset-0 flex items-center justify-end pr-toolbar">
                      <span className="text-xs font-medium text-white">
                        {percentage}%
                      </span>
                    </div>
                  </div>
                </div>
                <span className="text-xs text-gray-600 w-16 text-right">
                  {period.hours_used.toFixed(1)}h
                </span>
              </div>
              {isLatest && (
                <span className="absolute -top-1 left-20 text-[10px] text-blue-600 font-medium">
                  {t('billing.bucketHistory.current', { defaultValue: 'Current' })}
                </span>
              )}
            </div>
          );
        })}
      </div>

      {/* Summary */}
      <div className="mt-block pt-block border-t">
        <div className="grid grid-cols-3 gap-toolbar text-center">
          <div>
            <p className="text-xs text-gray-500">{t('billing.bucketHistory.avgUsage', { defaultValue: 'Avg usage' })}</p>
            <p className="text-sm font-medium">
              {Math.round(
                sortedData.reduce((sum, d) => sum + d.percentage_used, 0) / sortedData.length
              )}%
            </p>
          </div>
          <div>
            <p className="text-xs text-gray-500">{t('billing.bucketHistory.peak', { defaultValue: 'Peak' })}</p>
            <p className="text-sm font-medium">
              {Math.round(Math.max(...sortedData.map(d => d.percentage_used)))}%
            </p>
          </div>
          <div>
            <p className="text-xs text-gray-500">{t('billing.bucketHistory.periods', { defaultValue: 'Periods' })}</p>
            <p className="text-sm font-medium">{sortedData.length}</p>
          </div>
        </div>
      </div>
    </Card>
  );
});

BucketUsageHistoryChart.displayName = 'BucketUsageHistoryChart';

export default BucketUsageHistoryChart;
