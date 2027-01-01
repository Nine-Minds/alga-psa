'use client';

import { useMemo } from 'react';

import {
  Area,
  AreaChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { Sparkles } from 'lucide-react';

import type { SurveyTrendPoint } from '@alga-psa/types';
import { Card, CardContent, CardHeader, CardTitle } from '@alga-psa/ui/components/Card';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

type ResponseTrendChartProps = {
  trend: SurveyTrendPoint[];
};

export default function ResponseTrendChart({ trend }: ResponseTrendChartProps) {
  const { t } = useTranslation('msp/surveys');

  const ratingDomain = useMemo<[number, number]>(() => {
    if (trend.length === 0) {
      return [0, 5];
    }

    const maxRating = Math.max(
      0,
      ...trend
        .map((point) => point.averageRating ?? 0)
        .filter((value) => typeof value === 'number' && !Number.isNaN(value))
    );

    return [0, Math.max(5, Math.ceil(maxRating + 0.5))];
  }, [trend]);

  return (
    <Card className="col-span-1 flex flex-col border-border-200 shadow-sm transition-shadow duration-200 hover:shadow-md">
      <CardHeader className="flex flex-row items-center justify-between space-y-0">
        <CardTitle className="text-base font-semibold text-text-900">
          {t('dashboard.responseTrend.title', { defaultValue: 'Response trend' })}
        </CardTitle>
        <div className="rounded-lg bg-primary-500/10 p-toolbar shadow-sm">
          <Sparkles className="h-4 w-4 text-primary-500" />
        </div>
      </CardHeader>
      <CardContent className="mt-head flex-1">
        {trend.length === 0 ? (
          <div className="flex h-48 flex-col items-center justify-center gap-block rounded-lg bg-gradient-to-br from-primary-500/5 to-transparent p-tile">
            <div className="rounded-full bg-primary-500/15 p-field">
              <Sparkles className="h-6 w-6 text-primary-500" />
            </div>
            <p className="text-center text-sm font-medium text-text-600">
              {t('dashboard.responseTrend.emptyTitle', {
                defaultValue: 'No responses captured for the selected period.',
              })}
            </p>
            <p className="text-center text-xs text-text-500">
              {t('dashboard.responseTrend.emptyDescription', {
                defaultValue: 'Check back after customers submit feedback.',
              })}
            </p>
          </div>
        ) : (
          <div className="h-64">
            <ResponsiveContainer width="100%" height="100%">
              <AreaChart data={trend}>
                <defs>
                  <linearGradient id="surveyTrend" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%" stopColor="rgb(var(--color-primary-500))" stopOpacity={0.4} />
                    <stop offset="95%" stopColor="rgb(var(--color-primary-500))" stopOpacity={0} />
                  </linearGradient>
                </defs>
                <CartesianGrid strokeDasharray="3 3" strokeOpacity={0.1} />
                <XAxis dataKey="date" stroke="currentColor" fontSize={12} tickLine={false} />
                <YAxis
                  yAxisId="rating"
                  stroke="currentColor"
                  fontSize={12}
                  tickLine={false}
                  domain={ratingDomain}
                  allowDecimals={false}
                />
                <YAxis
                  yAxisId="responses"
                  orientation="right"
                  stroke="currentColor"
                  fontSize={12}
                  tickLine={false}
                  allowDecimals={false}
                />
                <Tooltip
                  contentStyle={{
                    fontSize: '0.75rem',
                    backgroundColor: 'rgb(var(--color-card))',
                    borderColor: 'rgb(var(--color-border-200))',
                    borderRadius: '0.5rem',
                    color: 'rgb(var(--color-text-900))',
                  }}
                  formatter={(value: number, name: string) => {
                    if (name === 'averageRating') {
                      return [
                        `${value.toFixed(1)} ★`,
                        t('dashboard.responseTrend.tooltip.averageRating', {
                          defaultValue: 'Average rating',
                        }),
                      ];
                    }
                    if (name === 'responseCount') {
                      return [
                        value,
                        t('dashboard.responseTrend.tooltip.responses', {
                          defaultValue: 'Responses',
                        }),
                      ];
                    }
                    return [value, name];
                  }}
                  labelFormatter={(label: string) =>
                    t('dashboard.responseTrend.tooltip.date', {
                      defaultValue: 'Date: {{label}}',
                      label,
                    })
                  }
                />
                <Area
                  type="monotone"
                  dataKey="averageRating"
                  yAxisId="rating"
                  stroke="rgb(var(--color-primary-500))"
                  fill="url(#surveyTrend)"
                  strokeWidth={2}
                />
                <Area
                  type="monotone"
                  dataKey="responseCount"
                  yAxisId="responses"
                  stroke="rgb(var(--color-primary-300))"
                  fill="rgba(99, 102, 241, 0.15)"
                  strokeWidth={1}
                  dot={false}
                />
              </AreaChart>
            </ResponsiveContainer>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
