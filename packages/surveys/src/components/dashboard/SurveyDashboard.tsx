import { Suspense } from 'react';

import type { SurveyDashboardFilters } from '@alga-psa/types';
import { getSurveyDashboardData } from '@alga-psa/surveys/actions/survey-actions/surveyDashboardActions';
import { getSurveyQuestionDistributions } from '@alga-psa/surveys/actions/survey-actions/surveyAnalyticsActions';
import ResponseMetrics from './ResponseMetrics';
import ResponseTrendChart from './ResponseTrendChart';
import SatisfactionDistribution from './SatisfactionDistribution';
import TopIssuesPanel from './TopIssuesPanel';
import ResponsesList from './ResponsesList';
import QuestionDistributions from './QuestionDistributions';
import ChartSkeleton from '@alga-psa/ui/components/skeletons/ChartSkeleton';
import LoadingIndicator from '@alga-psa/ui/components/LoadingIndicator';
import { PrintButton } from '@alga-psa/ui/components/PrintButton';
import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';
import SurveyPrintReport from '../SurveyPrintReport';

type SurveyDashboardProps = {
  filters?: SurveyDashboardFilters;
};

export default async function SurveyDashboard({ filters }: SurveyDashboardProps) {
  const [data, questions] = await Promise.all([
    getSurveyDashboardData(filters),
    getSurveyQuestionDistributions(filters),
  ]);
  const { t } = await getServerTranslation(undefined, 'msp/surveys');

  return (
    <div className="space-y-8">
      <div className="flex justify-end">
        <PrintButton id="survey-dashboard-print" size="sm" variant="outline" />
      </div>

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
              text={t('dashboard.loadingInsights', {
                defaultValue: 'Loading survey insights...',
              })}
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
