'use client';

import { LineChart, TrendingUp } from 'lucide-react';

import { Card, CardContent, CardHeader, CardTitle } from '@alga-psa/ui/components/Card';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { SurveyClientSatisfactionSummary } from '@alga-psa/types';

type ClientSurveySummaryCardProps = {
  summary: SurveyClientSatisfactionSummary | null;
};

export default function ClientSurveySummaryCard({ summary }: ClientSurveySummaryCardProps) {
  const { t } = useTranslation('msp/surveys');
  const { formatDate, formatNumber } = useFormatters();

  return (
    <Card className="bg-white shadow-sm">
      <CardHeader className="flex flex-row items-center justify-between pb-2">
        <CardTitle className="text-base font-semibold text-gray-900">
          {t('clientSummary.title', { defaultValue: 'Satisfaction' })}
        </CardTitle>
        <TrendingUp className="h-4 w-4 text-primary-500" />
      </CardHeader>
      <CardContent>
        {!summary ? (
          <div className="text-sm text-muted-foreground">
            {t('clientSummary.empty', {
              defaultValue: 'No survey data available for this client yet. Surveys sent after ticket closures will populate this view.',
            })}
          </div>
        ) : (
          <div className="space-y-block">
            <div className="grid grid-cols-2 gap-block">
              <div>
                <div className="text-xs uppercase tracking-wide text-muted-foreground">
                  {t('clientSummary.labels.averageRating', { defaultValue: 'Average rating' })}
                </div>
                <div className="mt-label text-2xl font-semibold text-primary-700">
                  {summary.averageRating !== null
                    ? `${formatNumber(summary.averageRating, { maximumFractionDigits: 1 })} ★`
                    : t('clientSummary.fallbacks.none', { defaultValue: '-' })}
                </div>
              </div>
              <div>
                <div className="text-xs uppercase tracking-wide text-muted-foreground">
                  {t('clientSummary.labels.responseRate', { defaultValue: 'Response rate' })}
                </div>
                <div className="mt-label text-2xl font-semibold text-primary-700">
                  {summary.responseRate !== null
                    ? `${formatNumber(summary.responseRate, { maximumFractionDigits: 1 })}%`
                    : t('clientSummary.fallbacks.none', { defaultValue: '-' })}
                </div>
              </div>
            </div>

            <div className="flex items-center justify-between rounded-md bg-muted p-tile text-sm">
              <span>{t('clientSummary.labels.totalResponses', { defaultValue: 'Total responses' })}</span>
              <span className="font-semibold text-gray-900">{summary.totalResponses}</span>
            </div>

            <div>
              <div className="text-xs uppercase tracking-wide text-muted-foreground">
                {t('clientSummary.labels.lastResponse', { defaultValue: 'Last response' })}
              </div>
              <div className="mt-label text-sm text-gray-700">
                {summary.lastResponseAt
                  ? formatDate(summary.lastResponseAt, { dateStyle: 'medium', timeStyle: 'short' })
                  : t('clientSummary.fallbacks.noResponsesYet', { defaultValue: 'No responses yet' })}
              </div>
            </div>

            {summary.trend.length > 0 && (
              <div>
                <div className="mb-head flex items-center text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  <LineChart className="mr-toolbar h-3 w-3" />
                  {t('clientSummary.labels.rollingTrend', { defaultValue: 'Rolling trend' })}
                </div>
                <ul className="space-y-fact text-xs text-muted-foreground">
                  {summary.trend.slice(-4).map((point) => (
                    <li key={point.date} className="flex items-center justify-between">
                      <span>{point.date}</span>
                      <span className="font-medium text-gray-700">
                        {point.averageRating !== null
                          ? `${formatNumber(point.averageRating, { maximumFractionDigits: 1 })} ★`
                          : t('clientSummary.fallbacks.none', { defaultValue: '-' })}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
