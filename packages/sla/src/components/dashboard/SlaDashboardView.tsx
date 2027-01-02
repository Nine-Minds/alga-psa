'use client';

import { buildSlaCsv } from '../../lib/SlaDashboardViewCsv';
export { buildSlaCsv } from '../../lib/SlaDashboardViewCsv';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { Calendar, RefreshCw } from 'lucide-react';
import { Button } from '@alga-psa/ui/components/Button';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import LoadingIndicator from '@alga-psa/ui/components/LoadingIndicator';
import { PrintableDocument } from '@alga-psa/ui/components/PrintableDocument';
import { getErrorMessage, isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { inclusiveDayCount } from '@alga-psa/reporting/actions/reportRange';
import { formatLocalYMD } from '@alga-psa/ui/components/DateRangePicker';
import type { HostedReportProps } from '@alga-psa/ui/lib/reportHost';
import { useRegisterReportCsv } from '@alga-psa/ui/lib/reportCsv';
import type {
  ISlaBreachRateByDimension,
  ISlaOverview,
  ISlaRecentBreach,
  ISlaReportingFilters,
  ISlaTicketAtRisk,
  ISlaTrendDataPoint,
} from '../../types';
import {
  getBreachRateByPriority,
  getRecentBreaches,
  getSlaOverview,
  getSlaTrend,
  getTicketsAtRisk,
} from '../../actions/slaReportingActions';
import { SlaBreachChart } from './SlaBreachChart';
import { SlaBreachesTable } from './SlaBreachesTable';
import { SlaComplianceGauge } from './SlaComplianceGauge';
import { SlaMetricsCards } from './SlaMetricsCards';
import { SlaTicketsAtRisk } from './SlaTicketsAtRisk';
import { SlaTrendChart } from './SlaTrendChart';

export type SlaDashboardRangeOption = '7d' | '14d' | '30d' | '90d';

/**
 * The last `days` calendar days ending today, inclusive — the window "Last N days" names.
 *
 * Counting back a whole `days` from now would cover N+1 days and label them N, which is how the
 * settings tab and the hub came to disagree about the same preset.
 */
function lastDaysWindow(days: number): { from: string; to: string } {
  const end = new Date();
  const start = new Date(end.getFullYear(), end.getMonth(), end.getDate() - (days - 1));
  return { from: formatLocalYMD(start), to: formatLocalYMD(end) };
}

export interface SlaDashboardData {
  overview: ISlaOverview | null;
  trend: ISlaTrendDataPoint[];
  breachByPriority: ISlaBreachRateByDimension[];
  recentBreaches: ISlaRecentBreach[];
  atRisk: ISlaTicketAtRisk[];
}

/**
 * The SLA dashboard, as one self-fetching view.
 *
 * Lifted out of the SLA settings page so the reports hub and the settings tab mount the same thing
 * rather than two copies that drift. It also owns its own no-access state: the reporting actions now
 * refuse a viewer who may not read this report, and a refusal reads better as a sentence in the pane
 * than as a toast over an empty dashboard.
 */
export function SlaDashboardView({
  onData,
  defaultRange = '30d',
  hostedRange,
}: {
  /** Lets a host (the hub) build a CSV of whatever is loaded. */
  onData?: (data: SlaDashboardData | null) => void;
  defaultRange?: SlaDashboardRangeOption;
} & HostedReportProps) {
  const { t } = useTranslation('msp/reports');
  const { formatCalendarDate } = useFormatters();
  const [range, setRange] = useState<SlaDashboardRangeOption>(defaultRange);
  // In the hub the window comes from the header (and the URL), so the select below steps aside rather
  // than offering a second, disagreeing answer to "which window am I looking at?". The bounds are read
  // off as strings, so a host passing a fresh object each render cannot send this into a refetch loop.
  const hosted = hostedRange !== undefined;
  const hostedFrom = hostedRange?.from;
  const hostedTo = hostedRange?.to;
  const timeZone = hostedRange?.timeZone;
  const [loading, setLoading] = useState(true);
  const [noAccess, setNoAccess] = useState<string | null>(null);
  const [data, setData] = useState<SlaDashboardData | null>(null);

  const rangeOptions = useMemo(
    () => [
      { value: '7d', label: t('reportsPage.dateRange.lastDays', { defaultValue: 'Last {{count}} days', count: 7 }) },
      { value: '14d', label: t('reportsPage.dateRange.lastDays', { defaultValue: 'Last {{count}} days', count: 14 }) },
      { value: '30d', label: t('reportsPage.dateRange.lastDays', { defaultValue: 'Last {{count}} days', count: 30 }) },
      { value: '90d', label: t('reportsPage.dateRange.lastDays', { defaultValue: 'Last {{count}} days', count: 90 }) },
    ],
    [t],
  );

  const fetchData = useCallback(async () => {
    // Hosted, the window is the hub's; standalone it is the select's preset, resolved to the same
    // inclusive calendar bounds. Both mounts have to resolve "Last 30 days" to the same 30 days, or the
    // settings tab and the hub report different compliance under the same label.
    const window = hostedFrom && hostedTo
      ? { from: hostedFrom, to: hostedTo }
      : lastDaysWindow(parseInt(range.replace('d', ''), 10));
    const days = Math.max(1, inclusiveDayCount(window.from, window.to));
    const filters: ISlaReportingFilters = { dateFrom: window.from, dateTo: window.to, timeZone };

    const asOf = new Date().toISOString();
    setLoading(true);
    try {
      const results = await Promise.all([
        getSlaOverview(filters, asOf),
        getSlaTrend(filters, days),
        getBreachRateByPriority(filters),
        getRecentBreaches(filters, 10),
        getTicketsAtRisk(10, filters, asOf),
      ]);
      // The reporting actions *return* their refusal (a thrown message would not survive the server-action
      // boundary), so the catalogued sentence is in the resolved value, not in a caught error.
      const refused = results.find(
        (result) => isActionMessageError(result) || isActionPermissionError(result),
      );
      if (refused) {
        setNoAccess(getErrorMessage(refused));
        setData(null);
        onData?.(null);
        return;
      }
      const [overview, trend, breachByPriority, recentBreaches, atRisk] = results;
      const loaded: SlaDashboardData = { overview, trend, breachByPriority, recentBreaches, atRisk };
      setNoAccess(null);
      setData(loaded);
      onData?.(loaded);
    } catch (error) {
      console.error('Failed to load the SLA dashboard:', error);
      setNoAccess(t('reportsPage.errors.loadReport', { defaultValue: 'Failed to load report.' }));
      setData(null);
      onData?.(null);
    } finally {
      setLoading(false);
    }
  }, [hostedFrom, hostedTo, timeZone, range, onData, t]);

  useEffect(() => {
    void fetchData();
  }, [fetchData]);

  // What is on screen as a document: the compliance headline, the breach split, and both tables. It is
  // both the CSV and the printable page, so the file and the printout cannot say different things.
  const exportDocument = useMemo(
    () => (data ? buildSlaCsv(data, hostedFrom && hostedTo ? `${hostedFrom}-${hostedTo}` : range, t) : null),
    [data, hostedFrom, hostedTo, range, t],
  );
  useRegisterReportCsv(useMemo(() => (exportDocument ? () => exportDocument : null), [exportDocument]));

  // A custom span is named in the reader's own date format, the way the hub's header names it; an ISO
  // pair on a printed page is the one bit of this report that would not be in their language.
  const windowLabel =
    hostedFrom && hostedTo
      ? t('reportsPage.dateRange.customRange', {
          defaultValue: '{{start}} to {{end}}',
          start: formatCalendarDate(hostedFrom),
          end: formatCalendarDate(hostedTo),
        })
      : t('reportsPage.dateRange.lastDays', {
          defaultValue: 'Last {{count}} days',
          count: parseInt(range.replace('d', ''), 10),
        });

  if (noAccess) {
    return (
      <p id="sla-dashboard-no-access" className="text-sm text-[rgb(var(--color-text-600))]">
        {noAccess}
      </p>
    );
  }

  if (loading && !data) {
    return (
      <div className="flex items-center justify-center py-empty">
        <LoadingIndicator
          layout="stacked"
          text={t('reportsPage.loading.slaDashboard', { defaultValue: 'Loading SLA dashboard…' })}
          spinnerProps={{ size: 'md' }}
        />
      </div>
    );
  }

  return (
    <div className="space-y-block">
      <div className="flex flex-wrap items-center justify-between gap-toolbar">
        <div className="flex items-center gap-toolbar">
          {hosted ? null : (
            <>
              <Calendar className="h-4 w-4 text-[rgb(var(--color-text-500))]" />
              <CustomSelect
                id="sla-dashboard-range"
                options={rangeOptions}
                value={range}
                onValueChange={(value: string) => setRange(value as SlaDashboardRangeOption)}
                placeholder={t('reportsPage.dateRange.selectRange', { defaultValue: 'Select date range' })}
              />
            </>
          )}
        </div>
        <Button
          id="refresh-sla-dashboard"
          variant="outline"
          onClick={() => void fetchData()}
          disabled={loading}
          className="gap-1"
        >
          <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} />
          {t('reportsPage.actions.refresh', { defaultValue: 'Refresh' })}
        </Button>
      </div>

      <SlaMetricsCards data={data?.overview ?? null} loading={loading} />

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-block">
        <SlaTrendChart data={data?.trend ?? []} loading={loading} />
        <SlaComplianceGauge
          overallRate={data?.overview?.compliance?.overallRate ?? 0}
          responseRate={data?.overview?.compliance?.responseRate ?? 0}
          resolutionRate={data?.overview?.compliance?.resolutionRate ?? 0}
          overallHref={data?.overview?.links?.tracked}
          responseHref={data?.overview?.links?.responseMeasured}
          resolutionHref={data?.overview?.links?.resolutionMeasured}
          loading={loading}
        />
      </div>

      <SlaBreachChart data={data?.breachByPriority ?? []} loading={loading} />

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-block">
        <SlaTicketsAtRisk data={data?.atRisk ?? []} loading={loading} />
        <SlaBreachesTable data={data?.recentBreaches ?? []} loading={loading} />
      </div>

      {/* The printable page. The dashboard itself is charts and gauges, which print as nothing, and
          without a print region the Print button beside this report would hide the whole document. */}
      <PrintableDocument
        id="sla-dashboard-print-region"
        title={t('reportsPage.reportCatalog.sla.title', { defaultValue: 'SLA attainment' })}
        subtitle={windowLabel}
        document={exportDocument}
        emptyMessage={t('reportsPage.empty.noData', { defaultValue: 'No data for this report.' })}
      />
    </div>
  );
}

export default SlaDashboardView;
