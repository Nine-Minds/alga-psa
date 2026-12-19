import { csvFilename, type CsvDocument } from '@alga-psa/ui/lib/csv';
import type { SurveyDashboardData } from '@alga-psa/types';
type Translator = (key: string, options?: Record<string, unknown>) => string;

/** The satisfaction trend behind the chart, point by point, for the window on screen. */
export function buildSurveyAnalyticsCsv(data: SurveyDashboardData, t: Translator): CsvDocument {
  return {
    filename: csvFilename(['csat-analytics']),
    sections: [
      {
        title: t('analytics.page.overviewTitle', { defaultValue: 'Satisfaction Overview' }),
        headers: [
          t('print.columns.date', { defaultValue: 'Date' }),
          t('print.columns.averageRating', { defaultValue: 'Average Rating' }),
          t('print.columns.responses', { defaultValue: 'Responses' }),
          t('print.metrics.responseRate', { defaultValue: 'Response Rate' }),
        ],
        rows: data.trend.map((point) => [
          point.date,
          point.averageRating ?? '',
          point.responseCount,
          data.metrics.responseRate,
        ]),
      },
    ],
  };
}
