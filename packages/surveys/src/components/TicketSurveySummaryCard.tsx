'use client';

import { Star, MessageCircle } from 'lucide-react';
import { ContentCard } from '@alga-psa/ui/components';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { SurveyTicketSatisfactionSummary } from '@alga-psa/types';

type TicketSurveySummaryCardProps = {
  id?: string;
  summary: SurveyTicketSatisfactionSummary | null | undefined;
};

export default function TicketSurveySummaryCard({ id = 'ticket-survey-summary', summary }: TicketSurveySummaryCardProps) {
  const { t } = useTranslation('msp/surveys');
  const { formatDate } = useFormatters();
  const hasContent = !!summary && summary.totalResponses > 0;

  return (
    <ContentCard
      id={id}
      collapsible
      defaultExpanded={hasContent}
      title={t('ticketSummary.title', { defaultValue: 'Customer feedback' })}
      headerIcon={<Star className="w-5 h-5" />}
      count={summary?.totalResponses}
    >
      {!hasContent ? (
        <div className="py-empty text-center text-gray-500">
          {t('ticketSummary.empty', {
            defaultValue: 'No survey responses received for this ticket yet.',
          })}
        </div>
      ) : (
        <div className="space-y-block">
          <div>
            <div className="text-xs uppercase tracking-wide text-gray-500">
              {t('ticketSummary.labels.latestRating', { defaultValue: 'Latest rating' })}
            </div>
            <div className="mt-fact flex items-center gap-toolbar">
              <span className="text-2xl font-semibold text-primary-700">
                {summary?.latestResponseRating ?? t('ticketSummary.fallbacks.none', { defaultValue: '-' })} ★
              </span>
              {summary?.latestResponseAt && (
                <span className="text-xs text-gray-500">
                  {formatDate(summary.latestResponseAt, { dateStyle: 'medium', timeStyle: 'short' })}
                </span>
              )}
            </div>
          </div>

          {summary?.latestResponseComment?.trim() && (
            <div className="rounded-md bg-gray-50 p-tile text-sm text-gray-700">
              <div className="mb-head flex items-center text-xs font-semibold uppercase tracking-wide text-gray-500">
                <MessageCircle className="mr-toolbar h-3 w-3" />
                {t('ticketSummary.labels.comment', { defaultValue: 'Comment' })}
              </div>
              <p className="leading-relaxed">{summary.latestResponseComment}</p>
            </div>
          )}

          <div className="flex items-center justify-between border-t pt-line text-sm text-gray-500">
            <span>{t('ticketSummary.labels.totalResponses', { defaultValue: 'Total responses' })}</span>
            <span className="font-medium text-gray-900">{summary?.totalResponses}</span>
          </div>
        </div>
      )}
    </ContentCard>
  );
}
