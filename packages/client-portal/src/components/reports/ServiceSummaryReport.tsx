'use client';

/**
 * Service Summary — the client portal view.
 *
 * The same report the MSP prints, built by the same server-side core, but
 * carrying only what portal pages already show: aggregates, the service
 * breakdown the billing page shows, the prepaid balances the dashboard shows,
 * and the project fields the projects list shows. No per-ticket rows, no
 * internal estimates, no technician names.
 *
 * Every section here is drawn strictly from the action's `includedSections`
 * echo. A section the MSP switched off, the role does not reach, or the
 * contact's visibility scope does not cover is named as absent instead of
 * rendered empty.
 */

import { useEffect, useMemo, useState } from 'react';
import { Card, CardContent, CardHeader, CardTitle } from '@alga-psa/ui/components/Card';
import { Button } from '@alga-psa/ui/components/Button';
import { DateRangePicker, formatLocalYMD, type DateRange } from '@alga-psa/ui/components/DateRangePicker';
import { ClientReportsShell } from './ClientReportsShell';
import type { ClientPortalReportAccess } from './clientPortalReports';
import { useRegisterReportCsv } from '@alga-psa/ui/lib/reportCsv';
import { formatAllowancePeriod } from '@alga-psa/reporting/lib/clientServiceSummaryDates';
import { buildClientServiceSummaryCsv } from '@alga-psa/reporting/lib/clientServiceSummaryCsv';
import { Skeleton } from '@alga-psa/ui/components/Skeleton';
import { getErrorMessage, isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { getClientPortalServiceSummary } from '../../actions/client-portal-actions/client-reports';
import type { ClientServiceSummary } from '../../actions/client-portal-actions/client-reports';
import {
  checkReportDateRange,
  REPORT_RANGE_PROBLEMS,
  type ReportRangeDays,
  type ReportRangeInput,
} from '@alga-psa/reporting/actions/reportRange';

type TranslateFn = ReturnType<typeof useTranslation>['t'];

const isReturnedActionError = (value: unknown): boolean =>
  isActionMessageError(value) || isActionPermissionError(value);

/**
 * A response/resolution time, in the viewer's language — the unit markers are
 * translated, not the English "h"/"m", using the key shapes the SLA badge uses.
 */
function formatMinutes(value: number, dash: string, t: TranslateFn): string {
  if (!value || value <= 0) return dash;
  if (value < 60) {
    return t('reports.units.durationMinutes', { defaultValue: '{{minutes}}m', minutes: Math.round(value) });
  }
  const hours = Math.floor(value / 60);
  const minutes = Math.round(value % 60);
  return minutes > 0
    ? t('reports.units.durationHoursMinutes', { defaultValue: '{{hours}}h {{minutes}}m', hours, minutes })
    : t('reports.units.durationHours', { defaultValue: '{{hours}}h', hours });
}

function Metric({ label, value }: { label: string; value: string | number }) {
  return (
    <div className="rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] p-3">
      <p className="text-xs font-medium text-[rgb(var(--color-text-500))]">{label}</p>
      <p className="mt-1 text-2xl font-semibold text-[rgb(var(--color-text-900))]">{value}</p>
    </div>
  );
}

function SummarySection({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">{title}</CardTitle>
      </CardHeader>
      <CardContent>{children}</CardContent>
    </Card>
  );
}

export function ServiceSummaryReport({ initialRange = 90, ...access }: ClientPortalReportAccess & { initialRange?: ReportRangeInput }) {
  return <ClientReportsShell selectedKey="service-summary" {...access}><ServiceSummaryContent initialRange={initialRange} /></ClientReportsShell>;
}

export function ServiceSummaryContent({ initialRange = 90 }: { initialRange?: ReportRangeInput }) {
  const { t } = useTranslation('client-portal');
  const { t: csvT } = useTranslation('msp/reports');
  const { formatCalendarDate, formatNumber } = useFormatters();
  const formatHours = (value: number, translate: TranslateFn) => translate('reports.units.hours', {
    defaultValue: '{{value}} h', value: formatNumber(value, { maximumFractionDigits: 1 }),
  });
  const [rangeDays, setRangeDays] = useState<ReportRangeDays>(initialRange === 7 || initialRange === 30 ? initialRange : 90);
  const [customRange, setCustomRange] = useState<DateRange>(typeof initialRange === 'object' ? { from: new Date(`${initialRange.from}T00:00:00`), to: new Date(`${initialRange.to}T00:00:00`) } : { from: undefined, to: undefined });
  const [today] = useState(() => new Date());
  const [report, setReport] = useState<ClientServiceSummary | null>(null);
  const [error, setError] = useState<string | null>(null);

  const customPick = useMemo(() => {
    if (!(customRange.from && customRange.to)) return null;
    const picked = { from: formatLocalYMD(customRange.from), to: formatLocalYMD(customRange.to) };
    return { range: picked, problem: checkReportDateRange(picked, formatLocalYMD(today)) };
  }, [customRange, today]);
  const range = useMemo<ReportRangeInput>(
    () => (customPick && !customPick.problem ? customPick.range : rangeDays),
    [customPick, rangeDays],
  );
  useEffect(() => {
    if (window.location.pathname !== '/client-portal/reports/service-summary') return;
    const params = new URLSearchParams();
    if (typeof range === 'number') params.set('days', String(range));
    else if (range) { params.set('from', range.from); params.set('to', range.to); }
    window.history.replaceState(window.history.state, '', `${window.location.pathname}?${params}`);
  }, [range]);

  // Range validation uses the portal's own translated messages.
  const customProblem = customPick?.problem
    ? {
        ...REPORT_RANGE_PROBLEMS[customPick.problem],
        key: `reports.range.errors.${customPick.problem}`,
      }
    : null;

  useEffect(() => {
    let cancelled = false;
    setReport(null);
    setError(null);
    getClientPortalServiceSummary(range)
      .then((data) => {
        if (isReturnedActionError(data)) {
          if (!cancelled) setError(getErrorMessage(data));
          return;
        }
        if (cancelled) return;
        setReport(data as ClientServiceSummary);
      })
      .catch((err) => {
        console.error('Failed to load service summary:', err);
        if (!cancelled) {
          setError(t('reports.errors.load', { defaultValue: 'This report could not be loaded.' }));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [range, t]);

  useRegisterReportCsv(useMemo(() => report ? () => buildClientServiceSummaryCsv(report, 'portal', csvT, formatCalendarDate) : null, [report, csvT, formatCalendarDate]));

  const dash = t('reports.units.dash', { defaultValue: '—' });
  const noStatus = t('reports.serviceSummary.noStatus', { defaultValue: 'No status' });
  const formatRating = (value: number | null) => value === null ? dash : t('reports.serviceSummary.rating', {
    defaultValue: '{{value}} / 5',
    value: formatNumber(value, { minimumFractionDigits: 1, maximumFractionDigits: 1 }),
  });

  return (
    <div className="space-y-4">
      {/* The print region below is `app-print-root`, so PrintButton keeps that
          subtree and hides these controls on its own. */}
      <div className="flex flex-wrap items-center gap-2" data-print-hide>
        {[7, 30, 90].map((days) => (
          <Button
            key={days}
            id={`client-portal-report-range-${days}`}
            variant={!customPick && rangeDays === days ? 'default' : 'outline'}
            size="sm"
            onClick={() => {
              setRangeDays(days as ReportRangeDays);
              setCustomRange({ from: undefined, to: undefined });
            }}
          >
            {t('reports.range.lastDays', { defaultValue: 'Last {{count}} days', count: days })}
          </Button>
        ))}
        <DateRangePicker
          id="client-portal-report-custom-range"
          value={customRange}
          onChange={setCustomRange}
          containerClassName=""
          datePickerClassName="min-w-[150px]"
          fromPlaceholder={t('reports.range.from', { defaultValue: 'From date' })}
          toPlaceholder={t('reports.range.to', { defaultValue: 'To date' })}
          constrainOrder
          maxDate={today}
        />
        {customProblem ? (
          <p id="client-portal-report-range-error" role="alert" className="w-full text-xs text-[rgb(var(--color-destructive))]">
            {t(customProblem.key, { defaultValue: customProblem.template, ...customProblem.params })}
          </p>
        ) : null}
      </div>

      {error ? (
        <p className="text-sm text-[rgb(var(--color-destructive))]">{error}</p>
      ) : !report ? (
        <div className="space-y-3">
          <Skeleton className="h-20" />
          <Skeleton className="h-48" />
        </div>
      ) : (
        <div className="app-print-root space-y-4">
          <div>
            <h2 className="text-lg font-semibold text-[rgb(var(--color-text-900))]">
              {t('reports.serviceSummary.title', { defaultValue: 'Service summary' })}
            </h2>
            <p className="text-sm text-[rgb(var(--color-text-500))]">
              {t('reports.serviceSummary.period', {
                defaultValue: '{{start}} to {{end}}',
                start: formatCalendarDate(report.period.from),
                end: formatCalendarDate(report.period.to),
              })}
            </p>
          </div>

          {report.includedSections.includes('tickets') && report.tickets ? (
            <SummarySection title={t('reports.serviceSummary.sections.tickets', { defaultValue: 'Support requests' })}>
              <div className="grid gap-3 md:grid-cols-3">
                <Metric label={t('reports.serviceSummary.metrics.opened', { defaultValue: 'Opened' })} value={report.tickets.openedInPeriod} />
                <Metric label={t('reports.serviceSummary.metrics.closed', { defaultValue: 'Closed' })} value={report.tickets.closedInPeriod} />
                <Metric label={t('reports.serviceSummary.metrics.openAtEnd', { defaultValue: 'Still open' })} value={report.tickets.openAtPeriodEnd} />
              </div>
              {report.tickets.byStatus.length > 0 ? (
                <ul className="mt-3 space-y-1">
                  {report.tickets.byStatus.map((bucket) => (
                    <li key={bucket.label} className="flex justify-between gap-3 text-sm">
                      <span className="truncate text-[rgb(var(--color-text-700))]">{bucket.label || noStatus}</span>
                      <span className="font-medium text-[rgb(var(--color-text-900))]">{bucket.count}</span>
                    </li>
                  ))}
                </ul>
              ) : null}
            </SummarySection>
          ) : null}

          {report.includedSections.includes('sla') && report.sla ? (
            <SummarySection title={t('reports.serviceSummary.sections.sla', { defaultValue: 'Service levels' })}>
              <div className="grid gap-3 md:grid-cols-4">
                <Metric label={t('reports.serviceSummary.metrics.responseRate', { defaultValue: 'Response on time' })} value={report.sla.responseRate === null ? dash : `${formatNumber(report.sla.responseRate)}%`} />
                <Metric label={t('reports.serviceSummary.metrics.resolutionRate', { defaultValue: 'Resolved on time' })} value={report.sla.resolutionRate === null ? dash : `${formatNumber(report.sla.resolutionRate)}%`} />
                <Metric label={t('reports.serviceSummary.metrics.avgResponse', { defaultValue: 'Average response' })} value={formatMinutes(report.sla.avgResponseMinutes, dash, t)} />
                <Metric label={t('reports.serviceSummary.metrics.avgResolution', { defaultValue: 'Average resolution' })} value={formatMinutes(report.sla.avgResolutionMinutes, dash, t)} />
              </div>
            </SummarySection>
          ) : null}

          {report.includedSections.includes('hours') && report.hours ? (
            <SummarySection title={t('reports.serviceSummary.sections.hours', { defaultValue: 'Hours by service' })}>
              <div className="grid gap-3 md:grid-cols-2">
                <Metric label={t('reports.serviceSummary.metrics.totalHours', { defaultValue: 'Total hours' })} value={formatHours(report.hours.totalHours, t)} />
                <Metric label={t('reports.serviceSummary.metrics.billableHours', { defaultValue: 'Billable hours' })} value={formatHours(report.hours.billableHours, t)} />
              </div>
              <ul className="mt-3 space-y-1">
                {report.hours.byService.length === 0 ? (
                  <li className="text-sm text-[rgb(var(--color-text-500))]">
                    {t('reports.serviceSummary.empty.noHours', { defaultValue: 'No hours were logged in this period.' })}
                  </li>
                ) : (
                  report.hours.byService.map((row) => (
                    <li key={row.serviceId || 'unassigned'} className="flex justify-between gap-3 text-sm">
                      <span className="truncate text-[rgb(var(--color-text-700))]">
                        {row.serviceName
                          || t('reports.serviceSummary.hours.noService', { defaultValue: 'Other work' })}
                      </span>
                      <span className="font-medium text-[rgb(var(--color-text-900))]">{formatHours(row.hours, t)}</span>
                    </li>
                  ))
                )}
              </ul>
            </SummarySection>
          ) : null}

          {report.includedSections.includes('buckets') && report.buckets ? (
            <SummarySection title={t('reports.serviceSummary.sections.buckets', { defaultValue: 'Prepaid hours' })}>
              <p className="mb-3 text-sm text-[rgb(var(--color-text-500))]">{t('reports.serviceSummary.periodUsageNote', {
                defaultValue: 'Usage is for the selected period. Allowances use current contract configuration; remaining hours are calculated at period end.',
              })}</p>
              {report.buckets.some(row => row.usedHours === null) && (
                <p className="mb-3 text-sm">{csvT('reportsPage.serviceSummary.incompleteUsage', {
                  defaultValue: 'A dash means there is too little usage history to calculate this value.',
                })}</p>
              )}
              {report.buckets.length === 0 ? (
                <p className="text-sm text-[rgb(var(--color-text-500))]">
                  {t('reports.serviceSummary.empty.noBuckets', { defaultValue: 'You have no prepaid hour pools.' })}
                </p>
              ) : (
                <ul className="space-y-2">
                  {report.buckets.map((row) => (
                    <li key={row.bucketKey} className="flex flex-wrap justify-between gap-3 text-sm">
                      <span className="text-[rgb(var(--color-text-700))]">
                        {row.label || t('reports.serviceSummary.sections.buckets', { defaultValue: 'Prepaid hours' })}
                        <small className="block">{formatAllowancePeriod(row, formatCalendarDate)}</small>
                      </span>
                      <span className="text-[rgb(var(--color-text-900))]">
                        {t('reports.serviceSummary.bucketLine', {
                          defaultValue: '{{used}} used of {{purchased}} — {{remaining}} remaining',
                          used: row.usedHours === null ? dash : formatHours(row.usedHours, t),
                          purchased: formatHours(row.purchasedHours, t),
                          remaining: row.remainingHours === null ? dash : formatHours(row.remainingHours, t),
                        })}
                        {' · '}{t('reports.serviceSummary.rollover', { defaultValue: 'Rolled over: {{hours}}', hours: formatHours(row.rolloverHours, t) })}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </SummarySection>
          ) : null}

          {report.includedSections.includes('projects') && report.projects ? (
            <SummarySection title={t('reports.serviceSummary.sections.projects', { defaultValue: 'Projects' })}>
              <p className="mb-3 text-sm text-[rgb(var(--color-text-500))]">{t('reports.serviceSummary.completionHistoryNote', {
                defaultValue: 'Completions use recorded status changes; older projects without history are excluded from the completion count.',
              })}</p>
              <div className="grid gap-3 md:grid-cols-2">
                <Metric label={t('reports.serviceSummary.metrics.projectsOpen', { defaultValue: 'Open projects' })} value={report.projects.open} />
                <Metric label={t('reports.serviceSummary.metrics.projectsCompleted', { defaultValue: 'Projects completed in period' })} value={report.projects.completedInPeriod} />
              </div>
              <ul className="mt-3 space-y-1">
                {report.projects.rows.length === 0 ? (
                  <li className="text-sm text-[rgb(var(--color-text-500))]">
                    {t('reports.serviceSummary.empty.noProjects', { defaultValue: 'No projects in this period.' })}
                  </li>
                ) : (
                  report.projects.rows.map((row) => (
                    <li key={row.projectId} className="flex flex-wrap justify-between gap-3 text-sm">
                      <span className="truncate text-[rgb(var(--color-text-700))]">
                        {row.projectNumber ? `${row.projectNumber} · ` : ''}
                        {row.projectName}
                      </span>
                      <span className="text-[rgb(var(--color-text-500))]">
                        {row.statusName || noStatus}
                        {row.completedInPeriod ? ` · ${t('reports.serviceSummary.completedInPeriod', { defaultValue: 'Completed in period' })}` : ''}
                        {row.startDate || row.endDate
                          ? ` · ${row.startDate ? formatCalendarDate(row.startDate) : dash} – ${row.endDate ? formatCalendarDate(row.endDate) : dash}`
                          : ''}
                      </span>
                    </li>
                  ))
                )}
              </ul>
            </SummarySection>
          ) : null}

          {report.includedSections.includes('csat') && report.csat ? (
            <SummarySection title={t('reports.serviceSummary.sections.csat', { defaultValue: 'Your feedback' })}>
              <div className="grid gap-3 md:grid-cols-3">
                <Metric
                  label={t('reports.serviceSummary.metrics.csatPeriod', { defaultValue: 'Average rating' })}
                  value={formatRating(report.csat.periodAverage)}
                />
                <Metric label={t('reports.serviceSummary.metrics.csatResponses', { defaultValue: 'Responses' })} value={report.csat.responseCount} />
                <Metric
                  label={t('reports.serviceSummary.metrics.csatAllTime', { defaultValue: 'All-time average' })}
                  value={formatRating(report.csat.allTimeAverage)}
                />
              </div>
            </SummarySection>
          ) : null}

          {report.omittedSections.length > 0 ? (
            <ul id="client-portal-report-omitted" className="space-y-1 rounded-md border border-dashed border-[rgb(var(--color-border-200))] p-3">
              {report.omittedSections.map((omission) => (
                <li key={`${omission.section}:${omission.reason}`} className="text-xs text-[rgb(var(--color-text-500))]">
                  {t('reports.serviceSummary.omitted', {
                    defaultValue: '{{section}} is not included in this report.',
                    section: t(`reports.serviceSummary.sections.${omission.section}`, {
                      defaultValue: omission.section,
                    }),
                  })}
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      )}
    </div>
  );
}

export default ServiceSummaryReport;
