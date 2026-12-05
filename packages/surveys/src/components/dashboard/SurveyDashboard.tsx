import { Suspense } from 'react';

import type { SurveyDashboardFilters } from '@alga-psa/types';
import { getSurveyDashboardData } from '@alga-psa/surveys/actions/survey-actions/surveyDashboardActions';
import ResponseMetrics from './ResponseMetrics';
import ResponseTrendChart from './ResponseTrendChart';
import SatisfactionDistribution from './SatisfactionDistribution';
import TopIssuesPanel from './TopIssuesPanel';
import ResponsesList from './ResponsesList';
import ChartSkeleton from '@alga-psa/ui/components/skeletons/ChartSkeleton';
import LoadingIndicator from '@alga-psa/ui/components/LoadingIndicator';
import { PrintButton } from '@alga-psa/ui/components/PrintButton';
import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import SurveyPrintReport from '../SurveyPrintReport';
import SurveyReportNoAccess from '../SurveyReportNoAccess';

type SurveyDashboardProps = {
  filters?: SurveyDashboardFilters;
};

export default async function SurveyDashboard({ filters }: SurveyDashboardProps) {
  const data = await getSurveyDashboardData(filters);
  const { t } = await getServerTranslation(undefined, 'msp/surveys');

  // CSAT is a catalog report now, so a role that may not read it gets the catalogued sentence instead of
  // the render crashing on a refusal payload.
  if (isActionMessageError(data) || isActionPermissionError(data)) {
    return <SurveyReportNoAccess message={getErrorMessage(data)} />;
  }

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
