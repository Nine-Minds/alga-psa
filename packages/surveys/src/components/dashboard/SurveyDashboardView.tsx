'use client';

import { Suspense, useEffect, useMemo, useState } from 'react';

import type {
  SurveyDashboardData,
  SurveyDashboardFilters,
  SurveyQuestionDistribution,
} from '@alga-psa/types';
import { getSurveyDashboardData } from '@alga-psa/surveys/actions/survey-actions/surveyDashboardActions';
import { getSurveyQuestionDistributions } from '@alga-psa/surveys/actions/survey-actions/surveyAnalyticsActions';
import ChartSkeleton from '@alga-psa/ui/components/skeletons/ChartSkeleton';
import LoadingIndicator from '@alga-psa/ui/components/LoadingIndicator';
import { PrintButton } from '@alga-psa/ui/components/PrintButton';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { csvFilename, type CsvDocument } from '@alga-psa/ui/lib/csv';
import { useRegisterReportCsv } from '@alga-psa/ui/lib/reportCsv';
import type { HostedReportProps } from '@alga-psa/ui/lib/reportHost';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import ResponseMetrics from './ResponseMetrics';
import ResponseTrendChart from './ResponseTrendChart';
import SatisfactionDistribution from './SatisfactionDistribution';
import TopIssuesPanel from './TopIssuesPanel';
import ResponsesList from './ResponsesList';
import QuestionDistributions from './QuestionDistributions';
import SurveyPrintReport from '../SurveyPrintReport';
import SurveyReportNoAccess from '../SurveyReportNoAccess';

type Translator = ReturnType<typeof useTranslation>['t'];

/**
 * The CSAT dashboard, as one self-fetching view.
 *
 * `/msp/surveys/dashboard` rendered this on the server; the reports hub is a client pane, so the
 * composition moved here and both mount the same component — one implementation, and the deep link
 * keeps working. It owns its no-access state, because the survey actions now go through the report
 * catalog and a refusal reads better as a sentence than as a toast over an empty dashboard.
 */
export default function SurveyDashboardView({
  filters,
  hostedRange,
}: {
  filters?: SurveyDashboardFilters;
} & HostedReportProps) {
  const { t } = useTranslation('msp/surveys');
  const [data, setData] = useState<SurveyDashboardData | null>(null);
  const [questions, setQuestions] = useState<SurveyQuestionDistribution[]>([]);
  const [noAccess, setNoAccess] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  // Hosted in the reports hub: the hub's header owns the window and the Print/CSV buttons.
  const hosted = hostedRange !== undefined;
  const hostedFrom = hostedRange?.from;
  const hostedTo = hostedRange?.to;

  useEffect(() => {
    let active = true;
    setLoading(true);
    const window: SurveyDashboardFilters = hostedFrom && hostedTo
      ? { ...filters, startDate: hostedFrom, endDate: hostedTo }
      : { ...filters };

    Promise.all([getSurveyDashboardData(window), getSurveyQuestionDistributions(window)])
      .then(([result, questionResult]) => {
        if (!active) return;
        // The action returns its refusal rather than throwing, so the catalogued sentence is the value.
        if (isActionMessageError(result) || isActionPermissionError(result)) {
          setNoAccess(getErrorMessage(result));
          setData(null);
          setQuestions([]);
          return;
        }
        setNoAccess(null);
        setData(result);
        setQuestions(questionResult);
      })
      .catch((error) => {
        console.error('Failed to load the CSAT dashboard:', error);
        if (active) {
          setNoAccess(t('dashboard.loadFailed', { defaultValue: 'Failed to load survey data.' }));
          setData(null);
          setQuestions([]);
        }
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
    };
    // The bounds are read as strings so a host handing over a fresh object each render cannot loop.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hostedFrom, hostedTo, filters?.clientId, filters?.technicianId, filters?.templateId, t]);

  useRegisterReportCsv(
    useMemo(() => (data ? () => buildSurveyDashboardCsv(data, t) : null), [data, t]),
  );

  if (noAccess) {
    return <SurveyReportNoAccess message={noAccess} />;
  }

  if (loading && !data) {
    return (
      <LoadingIndicator
        layout="stacked"
        text={t('dashboard.loadingInsights', { defaultValue: 'Loading survey insights...' })}
      />
    );
  }

  if (!data) return null;

  return (
    <div className="space-y-8">
      {hosted ? null : (
        <div className="flex justify-end">
          <PrintButton id="survey-dashboard-print" size="sm" variant="outline" />
        </div>
      )}

      <section className="animate-in fade-in-50 duration-500">
        <ResponseMetrics metrics={data.metrics} />
      </section>

      <section className="grid grid-cols-1 gap-6 2xl:grid-cols-3 animate-in fade-in-50 duration-700">
        <Suspense fallback={<ChartSkeleton type="line" />}>
          <ResponseTrendChart trend={data.trend} />
        </Suspense>
        <Suspense fallback={<ChartSkeleton type="bar" />}>
          <SatisfactionDistribution distribution={data.distribution} />
        </Suspense>
        <Suspense
          fallback={
            <LoadingIndicator
              layout="stacked"
              text={t('dashboard.loadingInsights', { defaultValue: 'Loading survey insights...' })}
            />
          }
        >
          <TopIssuesPanel issues={data.topIssues} />
        </Suspense>
      </section>

      {/* The questions the author added, beside the score they always had. */}
      <section className="animate-in fade-in-50 duration-1000">
        <QuestionDistributions questions={questions} />
      </section>

      <section className="animate-in fade-in-50 duration-1000">
        <ResponsesList responses={data.recentResponses} />
      </section>

      <SurveyPrintReport
        data={data}
        title={t('dashboard.printTitle', { defaultValue: 'Survey Dashboard' })}
        sections={['trend', 'distribution', 'topIssues', 'recentResponses']}
      />
    </div>
  );
}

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
