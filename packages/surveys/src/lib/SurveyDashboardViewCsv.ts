import { csvFilename, type CsvDocument } from '@alga-psa/ui/lib/csv';
import type { SurveyDashboardData } from '@alga-psa/types';
type Translator = (key: string, options?: Record<string, unknown>) => string;

/**
 * What the dashboard is showing, as CSV: the headline metrics, the trend, the rating split and the
 * recent responses — the same four blocks (and the same column labels) as its print report.
 */
export function buildSurveyDashboardCsv(data: SurveyDashboardData, t: Translator): CsvDocument {
  return {
    filename: csvFilename(['csat-dashboard']),
    sections: [
      {
        title: t('dashboard.printTitle', { defaultValue: 'Survey Dashboard' }),
        headers: [
          t('print.metrics.invitations', { defaultValue: 'Invitations' }),
          t('print.metrics.responses', { defaultValue: 'Responses' }),
          t('print.metrics.responseRate', { defaultValue: 'Response Rate' }),
          t('print.metrics.averageRating', { defaultValue: 'Average Rating' }),
          t('print.metrics.outstanding', { defaultValue: 'Outstanding' }),
          t('print.metrics.recentNegative', { defaultValue: 'Recent Negative' }),
        ],
        rows: [[
          data.metrics.totalInvitations,
          data.metrics.totalResponses,
          data.metrics.responseRate,
          data.metrics.averageRating ?? '',
          data.metrics.outstandingInvitations,
          data.metrics.recentNegativeResponses,
        ]],
      },
      {
        title: t('print.sections.trend', { defaultValue: 'Response Trend' }),
        headers: [
          t('print.columns.date', { defaultValue: 'Date' }),
          t('print.columns.averageRating', { defaultValue: 'Average Rating' }),
          t('print.columns.responses', { defaultValue: 'Responses' }),
        ],
        rows: data.trend.map((point) => [point.date, point.averageRating ?? '', point.responseCount]),
      },
      {
        title: t('print.sections.distribution', { defaultValue: 'Satisfaction Distribution' }),
        headers: [
          t('print.columns.rating', { defaultValue: 'Rating' }),
          t('print.columns.responses', { defaultValue: 'Responses' }),
          t('print.columns.share', { defaultValue: 'Share' }),
        ],
        rows: data.distribution.map((bucket) => [bucket.rating, bucket.count, bucket.percentage]),
      },
      {
        title: t('print.sections.recentResponses', { defaultValue: 'Recent Responses' }),
        headers: [
          t('print.columns.submitted', { defaultValue: 'Submitted' }),
          t('print.columns.ticket', { defaultValue: 'Ticket' }),
          t('print.columns.client', { defaultValue: 'Client' }),
          t('print.columns.rating', { defaultValue: 'Rating' }),
          t('print.columns.technician', { defaultValue: 'Technician' }),
          t('print.columns.comment', { defaultValue: 'Comment' }),
        ],
        rows: data.recentResponses.map((response) => [
          response.submittedAt,
          response.ticketNumber ?? '',
          response.clientName ?? '',
          response.rating,
          response.technicianName ?? '',
          response.comment ?? '',
        ]),
      },
    ],
  };
}
