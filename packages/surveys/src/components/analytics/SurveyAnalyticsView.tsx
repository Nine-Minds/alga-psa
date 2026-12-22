'use client';

import { buildSurveyAnalyticsCsv } from '../../lib/SurveyAnalyticsViewCsv';
export { buildSurveyAnalyticsCsv } from '../../lib/SurveyAnalyticsViewCsv';

import { useEffect, useMemo, useState } from 'react';

import type { SurveyDashboardData, SurveyDashboardFilters } from '@alga-psa/types';
import { getSurveyDashboardData } from '@alga-psa/surveys/actions/survey-actions/surveyDashboardActions';
import { Card, CardContent, CardHeader, CardTitle } from '@alga-psa/ui/components/Card';
import LoadingIndicator from '@alga-psa/ui/components/LoadingIndicator';
import { PrintButton } from '@alga-psa/ui/components/PrintButton';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { useRegisterReportCsv } from '@alga-psa/ui/lib/reportCsv';
import type { HostedReportProps } from '@alga-psa/ui/lib/reportHost';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import ResponseFilters, { type ResponseFilterState } from '../responses/ResponseFilters';
import type { SurveyFilterOptions } from '../../actions/survey-actions/surveyResponseFilterActions';
import { format, parseISO } from 'date-fns';
import ResponseAnalyticsChart from './ResponseAnalyticsChart';
import ExportOptions from './ExportOptions';
import SurveyPrintReport from '../SurveyPrintReport';
import SurveyReportNoAccess from '../SurveyReportNoAccess';


/**
 * CSAT analytics, as one self-fetching view.
 *
 * Same move as the dashboard: the screen rendered this on the server, the reports hub needs a client
 * pane, so the composition lives here and both mount it. Hosted in the hub it drops its own heading
 * row and export buttons — the hub's header carries Print and Export CSV — and reports on the window
 * the hub handed it.
 */
export default function SurveyAnalyticsView({ hostedRange, filters, onFiltersChange }: HostedReportProps & {
  filters?: SurveyDashboardFilters;
  onFiltersChange?: (filters: SurveyDashboardFilters) => void;
} = {}) {
  const { t } = useTranslation('msp/surveys');
  const [data, setData] = useState<SurveyDashboardData | null>(null);
  const [noAccess, setNoAccess] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const hosted = hostedRange !== undefined;
  const hostedFrom = hostedRange?.from;
  const hostedTo = hostedRange?.to;
  const timeZone = hostedRange?.timeZone;

  const [appliedFilters, setAppliedFilters] = useState<SurveyDashboardFilters>(filters ?? {});
  const applyFilters = (nextFilters: SurveyDashboardFilters) => {
    setAppliedFilters(nextFilters);
    onFiltersChange?.(nextFilters);
  };
  const [filterOptions, setFilterOptions] = useState<SurveyFilterOptions>({ templates: [], technicians: [] });
  useEffect(() => {
    const next = filters ?? {};
    setAppliedFilters((prev) =>
      prev.technicianId === next.technicianId &&
      prev.templateId === next.templateId &&
      prev.clientId === next.clientId &&
      prev.startDate === next.startDate &&
      prev.endDate === next.endDate
        ? prev
        : next,
    );
  }, [filters?.technicianId, filters?.templateId, filters?.clientId, filters?.startDate, filters?.endDate]);
  useEffect(() => {
    let active = true;
    // Loaded on use: importing it statically pulls the auth and report-access
    // graph into everything that only wants this module's CSV builder.
    import('../../actions/survey-actions/surveyResponseFilterActions')
      .then(({ getSurveyFilterOptions }) => getSurveyFilterOptions())
      .then(options => { if (active) setFilterOptions(options); }).catch(console.error);
    return () => { active = false; };
  }, []);
  const initialFilters = useMemo<ResponseFilterState>(() => ({
    ...appliedFilters,
    dateRange: {
      from: appliedFilters.startDate ? parseISO(appliedFilters.startDate) : undefined,
      to: appliedFilters.endDate ? parseISO(appliedFilters.endDate) : undefined,
    },
  }), [appliedFilters]);

  useEffect(() => {
    let active = true;
    setLoading(true);
    const reportFilters: SurveyDashboardFilters =
      hostedFrom && hostedTo ? { ...appliedFilters, startDate: hostedFrom, endDate: hostedTo, timeZone } : { ...appliedFilters };

    getSurveyDashboardData(reportFilters)
      .then((result) => {
        if (!active) return;
        if (isActionMessageError(result) || isActionPermissionError(result)) {
          setNoAccess(getErrorMessage(result));
          setData(null);
          return;
        }
        setNoAccess(null);
        setData(result);
      })
      .catch((error) => {
        console.error('Failed to load CSAT analytics:', error);
        if (active) {
          setNoAccess(t('dashboard.loadFailed', { defaultValue: 'Failed to load survey data.' }));
          setData(null);
        }
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
    };
  }, [hostedFrom, hostedTo, timeZone, appliedFilters, t]);

  const chartData = useMemo(
    () =>
      (data?.trend ?? []).map((point) => ({
        label: point.date,
        averageRating: point.averageRating ?? 0,
        responseRate: data?.metrics.responseRate ?? 0,
        responseCount: point.responseCount,
      })),
    [data],
  );

  useRegisterReportCsv(
    useMemo(() => (data ? () => buildSurveyAnalyticsCsv(data, t) : null), [data, t]),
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
    <div className="space-y-6">
      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-base font-semibold">
            {t('analytics.page.filtersTitle', { defaultValue: 'Analytics Filters' })}
          </CardTitle>
        </CardHeader>
        <CardContent>
          <ResponseFilters
            options={filterOptions}
            initialFilters={initialFilters}
            hideDateRange={hosted}
            onApply={({ templateId, technicianId, clientId, dateRange }) => applyFilters({
              templateId, technicianId, clientId,
              startDate: dateRange?.from ? format(dateRange.from, 'yyyy-MM-dd') : undefined,
              endDate: dateRange?.to ? format(dateRange.to, 'yyyy-MM-dd') : undefined,
            })}
            onReset={() => applyFilters({})}
          />
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="flex flex-col gap-3 pb-3 lg:flex-row lg:items-center lg:justify-between">
          <div>
            <CardTitle className="text-base font-semibold">
              {t('analytics.page.overviewTitle', { defaultValue: 'Satisfaction Overview' })}
            </CardTitle>
            <p className="text-sm text-muted-foreground">
              {t('analytics.page.overviewDescription', {
                defaultValue: 'Compare average satisfaction and response rates over time. Additional segmentation will arrive in later iterations.',
              })}
            </p>
          </div>
          {hosted ? null : (
            <div className="flex flex-wrap items-center gap-2">
              <ExportOptions />
              <PrintButton id="survey-analytics-print" variant="outline" />
            </div>
          )}
        </CardHeader>
        <CardContent>
          <ResponseAnalyticsChart data={chartData} />
        </CardContent>
      </Card>

      <SurveyPrintReport
        data={data}
        title={t('analytics.page.overviewTitle', { defaultValue: 'Satisfaction Overview' })}
        subtitle={t('analytics.page.overviewDescription', {
          defaultValue: 'Compare average satisfaction and response rates over time. Additional segmentation will arrive in later iterations.',
        })}
        sections={['trend']}
      />
    </div>
  );
}
