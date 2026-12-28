'use client';

/**
 * Client Service Summary — the MSP view.
 *
 * One client, one window: what the MSP did for them. Shown in the Reports hub
 * (with a client picker) and on the client record (with the client fixed), and
 * it prints to something you can hand across a table. Section visibility comes
 * from the action's echo, never from a guess here: a section the viewer's role
 * does not reach is named as missing rather than rendered empty.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import { Button } from '@alga-psa/ui/components/Button';
import { ClientPicker } from '@alga-psa/ui/components/ClientPicker';
import { DateRangePicker, formatLocalYMD, type DateRange } from '@alga-psa/ui/components/DateRangePicker';
import { useRegisterReportCsv } from '@alga-psa/ui/lib/reportCsv';
import { formatAllowancePeriod, formatServiceSummaryInstant } from '@alga-psa/reporting/lib/clientServiceSummaryDates';
import { buildClientServiceSummaryCsv } from '@alga-psa/reporting/lib/clientServiceSummaryCsv';
import { PrintButton } from '@alga-psa/ui/components/PrintButton';
import { PrintableTable, type PrintableTableColumn } from '@alga-psa/ui/components/PrintableTable';
import { getErrorMessage } from '@alga-psa/ui/lib/errorHandling';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { searchClientsForPicker } from '@alga-psa/clients/actions/clientPickerActions';
import { getClientServiceSummaryReport } from '@alga-psa/reporting/actions/clientServiceSummaryActions';
import type {
  ClientServiceSummary,
  ClientServiceSummaryOmission,
  ClientServiceSummarySection,
} from '@alga-psa/reporting/actions/clientServiceSummaryActions';
import {
  checkReportDateRange,
  REPORT_RANGE_PROBLEMS,
  type ReportRangeDays,
  type ReportRangeInput,
} from '@alga-psa/reporting/actions/reportRange';
import type { ReportRangeEcho } from '@alga-psa/reporting/actions/helpdeskReportActions';
import {
  isReportActionError,
  LoadingReport,
  MetricCard,
  ReportTicketLink,
  PrintHeader,
  PrintReportRoot,
  PrintSummary,
  type PrintMetric,
} from './reportPrimitives';

type TranslateFn = (key: string, options?: Record<string, unknown>) => string;

export interface ClientServiceSummaryReportProps {
  /** The hub's shared window; ignored when the view owns its own selector. */
  range?: ReportRangeInput;
  selectedClientId?: string | null;
  onClientChange?: (clientId: string | null) => void;
  /** Fixed client (client record); omit for the hub's picker. */
  clientId?: string;
  onWindowLoaded?: (window: ReportRangeEcho) => void;
}

/**
 * An SLA duration, in the viewer's language. The unit markers are translated
 * (German reads "2 Std. 15 Min.") using the same key shapes the SLA badge
 * already uses elsewhere.
 */
function formatMinutes(value: number | null, emptyText: string, t: TranslateFn): string {
  if (value === null || value <= 0) return emptyText;
  if (value < 60) {
    return t('reportsPage.units.durationMinutes', { defaultValue: '{{minutes}}m', minutes: Math.round(value) });
  }
  const hours = Math.floor(value / 60);
  const minutes = Math.round(value % 60);
  return minutes > 0
    ? t('reportsPage.units.durationHoursMinutes', { defaultValue: '{{hours}}h {{minutes}}m', hours, minutes })
    : t('reportsPage.units.durationHours', { defaultValue: '{{hours}}h', hours });
}

/** English section names, so a missing key still reads as a sentence. */
const SECTION_DEFAULTS: Record<ClientServiceSummarySection, string> = {
  tickets: 'Tickets',
  sla: 'Service levels',
  hours: 'Work delivered',
  buckets: 'Prepaid hours',
  projects: 'Projects',
  csat: 'Satisfaction',
};

/** Why a section is not here, in the viewer's language. */
export function omissionText(omission: ClientServiceSummaryOmission, t: TranslateFn): string {
  const section = t(`reportsPage.serviceSummary.sections.${omission.section}`, {
    defaultValue: SECTION_DEFAULTS[omission.section] ?? omission.section,
  });
  if (omission.reason === 'permission') {
    return t('reportsPage.serviceSummary.omitted.permission', {
      defaultValue: '{{section}} is not shown: your role does not include this data.',
      section,
    });
  }
  if (omission.reason === 'setting') {
    return t('reportsPage.serviceSummary.omitted.setting', {
      defaultValue: '{{section}} is not shown: it is switched off for this report.',
      section,
    });
  }
  return t('reportsPage.serviceSummary.omitted.scope', {
    defaultValue: '{{section}} is not shown: you only see part of this client’s records.',
    section,
  });
}

function SectionCard({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="rounded-md border border-[rgb(var(--color-border-200))] p-4">
      <h3 className="text-sm font-semibold text-[rgb(var(--color-text-900))]">{title}</h3>
      <div className="mt-3">{children}</div>
    </div>
  );
}

function OmittedNotes({ omissions, t }: { omissions: ClientServiceSummaryOmission[]; t: TranslateFn }) {
  if (omissions.length === 0) return null;
  return (
    <ul id="client-service-summary-omitted" className="space-y-1 rounded-md border border-dashed border-[rgb(var(--color-border-200))] p-3">
      {omissions.map((omission) => (
        <li key={`${omission.section}:${omission.reason}`} className="text-xs text-[rgb(var(--color-text-500))]">
          {omissionText(omission, t)}
        </li>
      ))}
    </ul>
  );
}

/** The summary itself, for a client that has already been chosen. */
function SummaryBody({
  report,
  t,
}: {
  report: ClientServiceSummary;
  t: TranslateFn;
}) {
  const emptyText = t('reportsPage.empty.noData', { defaultValue: 'No data for this report.' });
  const dash = t('units.dash', { defaultValue: '—' });
  // The print page is handed to the client, so its window reads as dates in the
  // viewer's locale rather than as the ISO days the server echoed.
  const { formatCalendarDate, formatNumber } = useFormatters();
  const formatHours = (value: number | null) => value === null ? dash : t('contractReports.profitability.formats.hours', {
    defaultValue: '{{value}} hrs', value: formatNumber(value, { maximumFractionDigits: 1 }),
  });
  const formatRating = (value: number | null, empty: string) => value === null ? empty
    : t('reportsPage.serviceSummary.rating', {
      defaultValue: '{{value}} / 5',
      value: formatNumber(value, { minimumFractionDigits: 1, maximumFractionDigits: 1 }),
    });

  const formatCompliance = (met: number, missed: number, rate: number | null) =>
    rate === null ? dash : `${met}/${met + missed} (${formatNumber(rate)}%)`;

  const balanceCaption = [t('reportsPage.serviceSummary.periodUsageNote', {
    defaultValue: 'Usage is for the selected period. Allowances use current contract configuration; remaining hours are calculated at period end.',
  }), report.buckets?.some(row => row.usedHours === null) && t('reportsPage.serviceSummary.incompleteUsage', {
    defaultValue: 'A dash means there is too little usage history to calculate this value.',
  })].filter(Boolean).join(' ');
  const completionCaption = t('reportsPage.serviceSummary.completionHistoryNote', {
    defaultValue: 'Completions use recorded status changes; older projects without history are excluded from the completion count.',
  });
  const printMetrics: PrintMetric[] = [];
  if (report.includedSections.includes('tickets') && report.tickets) {
    printMetrics.push(
      { label: t('reportsPage.serviceSummary.metrics.ticketsOpened', { defaultValue: 'Tickets opened' }), value: report.tickets.openedInPeriod },
      { label: t('reportsPage.serviceSummary.metrics.ticketsClosed', { defaultValue: 'Tickets closed' }), value: report.tickets.closedInPeriod },
      { label: t('reportsPage.serviceSummary.metrics.ticketsOpenAtEnd', { defaultValue: 'Open at period end' }), value: report.tickets.openAtPeriodEnd },
    );
  }
  if (report.includedSections.includes('hours') && report.hours) {
    printMetrics.push(
      { label: t('reportsPage.metrics.totalHours', { defaultValue: 'Total hours' }), value: formatHours(report.hours.totalHours) },
      { label: t('reportsPage.metrics.billableHours', { defaultValue: 'Billable hours' }), value: formatHours(report.hours.billableHours) },
    );
  }
  if (report.includedSections.includes('projects') && report.projects) {
    printMetrics.push(
      { label: t('reportsPage.serviceSummary.metrics.projectsOpen', { defaultValue: 'Open projects' }), value: report.projects.open },
      { label: t('reportsPage.serviceSummary.metrics.projectsCompleted', { defaultValue: 'Projects completed in period' }), value: report.projects.completedInPeriod },
    );
  }
  if (report.includedSections.includes('csat') && report.csat) {
    printMetrics.push(
      { label: t('reportsPage.serviceSummary.metrics.csatResponses', { defaultValue: 'Responses' }), value: report.csat.responseCount },
      { label: t('reportsPage.serviceSummary.metrics.csatAllTime', { defaultValue: 'All-time average' }), value: formatRating(report.csat.allTimeAverage, dash) },
      { label: t('reportsPage.serviceSummary.metrics.csatResponseRate', { defaultValue: 'Response rate (%)' }), value: report.csat.responseRate === null ? dash : formatNumber(report.csat.responseRate) },
    );
    printMetrics.push({
      label: t('reportsPage.serviceSummary.metrics.csatPeriod', { defaultValue: 'Satisfaction' }),
      value: formatRating(report.csat.periodAverage, dash),
    });
  }

  type TicketRow = NonNullable<ClientServiceSummary['tickets']>['rows'][number];
  const ticketColumns: PrintableTableColumn<TicketRow>[] = [
    { key: 'number', header: t('reportsPage.serviceSummary.table.ticketNumber', { defaultValue: 'Ticket' }), render: (row) => row.ticketNumber },
    { key: 'title', header: t('reportsPage.serviceSummary.table.title', { defaultValue: 'Title' }), render: (row) => row.title },
    { key: 'priority', header: t('reportsPage.serviceSummary.table.priority', { defaultValue: 'Priority' }), render: (row) => row.priority || dash },
    { key: 'status', header: t('reportsPage.serviceSummary.table.status', { defaultValue: 'Status' }), render: (row) => row.status || t('reportsPage.serviceSummary.table.noStatus', { defaultValue: 'No status' }) },
    { key: 'opened', header: t('reportsPage.serviceSummary.table.opened', { defaultValue: 'Opened' }), render: (row) => formatServiceSummaryInstant(row.openedAt, report.timeZone, formatCalendarDate) },
    { key: 'closed', header: t('reportsPage.serviceSummary.table.closed', { defaultValue: 'Closed' }), render: (row) => (row.closedAt ? formatServiceSummaryInstant(row.closedAt, report.timeZone, formatCalendarDate) : dash) },
  ];

  type ProjectRow = NonNullable<ClientServiceSummary['projects']>['rows'][number];
  const projectColumns: PrintableTableColumn<ProjectRow>[] = [
    { key: 'name', header: t('reportsPage.serviceSummary.table.project', { defaultValue: 'Project' }), render: (row) => row.projectName },
    { key: 'status', header: t('reportsPage.serviceSummary.table.status', { defaultValue: 'Status' }), render: (row) => row.statusName || t('reportsPage.serviceSummary.table.noStatus', { defaultValue: 'No status' }) },
    { key: 'start', header: t('reportsPage.serviceSummary.table.start', { defaultValue: 'Start' }), render: (row) => (row.startDate ? formatCalendarDate(row.startDate) : dash) },
    { key: 'completed', header: t('reportsPage.serviceSummary.table.completedInPeriod', { defaultValue: 'Completed in period' }), render: (row) => row.completedInPeriod ? t('reportsPage.serviceSummary.table.yes', { defaultValue: 'Yes' }) : t('reportsPage.serviceSummary.table.no', { defaultValue: 'No' }) },
    { key: 'end', header: t('reportsPage.serviceSummary.table.end', { defaultValue: 'Deadline' }), render: (row) => (row.endDate ? formatCalendarDate(row.endDate) : dash) },
    {
      key: 'hours',
      header: t('reportsPage.serviceSummary.table.hoursVsBudget', { defaultValue: 'Hours / budget' }),
      render: (row) =>
        `${formatHours(row.actualHours ?? 0)} / ${row.budgetedHours ? formatHours(row.budgetedHours) : dash}`,
    },
  ];

  type BucketRow = NonNullable<ClientServiceSummary['buckets']>[number];
  const bucketLabel = (row: BucketRow) => (
    <span>
      {row.label || t('reportsPage.serviceSummary.table.pool', { defaultValue: 'Prepaid pool' })}
      <small className="block">{formatAllowancePeriod(row, formatCalendarDate)}</small>
    </span>
  );
  const bucketColumns: PrintableTableColumn<BucketRow>[] = [
    { key: 'label', header: t('reportsPage.serviceSummary.table.pool', { defaultValue: 'Prepaid pool' }), render: bucketLabel },
    { key: 'purchased', header: t('reportsPage.serviceSummary.table.purchased', { defaultValue: 'Purchased' }), render: (row) => formatHours(row.purchasedHours) },
    { key: 'used', header: t('reportsPage.serviceSummary.table.used', { defaultValue: 'Used' }), render: (row) => formatHours(row.usedHours) },
    { key: 'rollover', header: t('reportsPage.serviceSummary.table.rollover', { defaultValue: 'Rolled over' }), render: (row) => formatHours(row.rolloverHours) },
    { key: 'remaining', header: t('reportsPage.serviceSummary.table.remaining', { defaultValue: 'Remaining' }), render: (row) => formatHours(row.remainingHours) },
  ];

  type ServiceRow = NonNullable<ClientServiceSummary['hours']>['byService'][number];
  // Time logged without a service comes back with an empty name; it is counted
  // in the total, so it is named here rather than left blank on a printed page.
  const noService = t('reportsPage.serviceSummary.table.noService', { defaultValue: 'Other work' });
  const serviceColumns: PrintableTableColumn<ServiceRow>[] = [
    { key: 'service', header: t('reportsPage.serviceSummary.table.service', { defaultValue: 'Service' }), render: (row) => row.serviceName || noService },
    { key: 'hours', header: t('reportsPage.metrics.totalHours', { defaultValue: 'Total hours' }), render: (row) => formatHours(row.hours) },
  ];

  return (
    <>
      <div className="space-y-4">
        {report.includedSections.includes('tickets') && report.tickets ? (
          <div className="grid gap-3 md:grid-cols-3">
            <MetricCard label={t('reportsPage.serviceSummary.metrics.ticketsOpened', { defaultValue: 'Tickets opened' })} value={report.tickets.openedInPeriod} href={report.tickets.links?.opened} />
            <MetricCard label={t('reportsPage.serviceSummary.metrics.ticketsClosed', { defaultValue: 'Tickets closed' })} value={report.tickets.closedInPeriod} href={report.tickets.links?.closed} />
            <MetricCard label={t('reportsPage.serviceSummary.metrics.ticketsOpenAtEnd', { defaultValue: 'Open at period end' })} value={report.tickets.openAtPeriodEnd} href={report.tickets.links?.openAtEnd} />
          </div>
        ) : null}

        {report.includedSections.includes('sla') && report.sla ? (
          <SectionCard title={t('reportsPage.serviceSummary.sections.sla', { defaultValue: 'Service levels' })}>
            <div className="grid gap-3 md:grid-cols-4">
              <MetricCard
                label={t('reportsPage.serviceSummary.metrics.responseMet', { defaultValue: 'Response met' })}
                value={formatCompliance(report.sla.responseMet, report.sla.responseMissed, report.sla.responseRate)}
                href={report.sla.links?.response}
              />
              <MetricCard
                label={t('reportsPage.serviceSummary.metrics.resolutionMet', { defaultValue: 'Resolution met' })}
                value={formatCompliance(report.sla.resolutionMet, report.sla.resolutionMissed, report.sla.resolutionRate)}
                href={report.sla.links?.resolution}
              />
              <MetricCard
                label={t('reportsPage.serviceSummary.metrics.avgResponse', { defaultValue: 'Avg response' })}
                value={(
                  <>
                    <ReportTicketLink href={report.sla.links?.avgResponse}>{formatMinutes(report.sla.avgResponseMinutes, dash, t)}</ReportTicketLink>
                    {' / '}
                    <ReportTicketLink href={report.sla.links?.targetResponse}>{formatMinutes(report.sla.targetResponseMinutes, dash, t)}</ReportTicketLink>
                  </>
                )}
              />
              <MetricCard
                label={t('reportsPage.serviceSummary.metrics.avgResolution', { defaultValue: 'Avg resolution' })}
                value={(
                  <>
                    <ReportTicketLink href={report.sla.links?.avgResolution}>{formatMinutes(report.sla.avgResolutionMinutes, dash, t)}</ReportTicketLink>
                    {' / '}
                    <ReportTicketLink href={report.sla.links?.targetResolution}>{formatMinutes(report.sla.targetResolutionMinutes, dash, t)}</ReportTicketLink>
                  </>
                )}
              />
            </div>
          </SectionCard>
        ) : null}

        {report.includedSections.includes('hours') && report.hours ? (
          <SectionCard title={t('reportsPage.serviceSummary.sections.hours', { defaultValue: 'Work delivered' })}>
            <div className="grid gap-3 md:grid-cols-2">
              <MetricCard label={t('reportsPage.metrics.totalHours', { defaultValue: 'Total hours' })} value={formatHours(report.hours.totalHours)} />
              <MetricCard label={t('reportsPage.metrics.billableHours', { defaultValue: 'Billable hours' })} value={formatHours(report.hours.billableHours)} />
            </div>
            <ul className="mt-3 space-y-1">
              {report.hours.byService.length === 0 ? (
                <li className="text-sm text-[rgb(var(--color-text-500))]">{emptyText}</li>
              ) : (
                report.hours.byService.map((row) => (
                  <li key={row.serviceId || 'unassigned'} className="flex justify-between gap-3 text-sm">
                    <span className="truncate text-[rgb(var(--color-text-700))]">{row.serviceName || noService}</span>
                    <span className="font-medium text-[rgb(var(--color-text-900))]">{formatHours(row.hours)}</span>
                  </li>
                ))
              )}
            </ul>
          </SectionCard>
        ) : null}

        {report.includedSections.includes('buckets') && report.buckets ? (
          <SectionCard title={t('reportsPage.serviceSummary.sections.buckets', { defaultValue: 'Prepaid hours' })}>
            {balanceCaption && <p className="mb-3 text-sm text-[rgb(var(--color-text-500))]">{balanceCaption}</p>}
            {report.buckets.length === 0 ? (
              <p className="text-sm text-[rgb(var(--color-text-500))]">
                {t('reportsPage.serviceSummary.empty.noBuckets', { defaultValue: 'This client has no prepaid hour pools.' })}
              </p>
            ) : (
              <ul className="space-y-1">
                {report.buckets.map((row) => (
                  <li key={row.bucketKey} className="flex justify-between gap-3 text-sm">
                    {bucketLabel(row)}
                    <span className="font-medium text-[rgb(var(--color-text-900))]">
                      {t('reportsPage.serviceSummary.bucketLine', {
                        defaultValue: '{{used}} of {{purchased}} used, {{remaining}} left',
                        used: formatHours(row.usedHours),
                        purchased: formatHours(row.purchasedHours),
                        remaining: formatHours(row.remainingHours),
                      })}
                      {' · '}{t('reportsPage.serviceSummary.table.rollover', { defaultValue: 'Rolled over' })} {formatHours(row.rolloverHours)}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </SectionCard>
        ) : null}

        {report.includedSections.includes('projects') && report.projects ? (
          <SectionCard title={t('reportsPage.serviceSummary.sections.projects', { defaultValue: 'Projects' })}>
            <p className="mb-3 text-sm text-[rgb(var(--color-text-500))]">{completionCaption}</p>
            <div className="grid gap-3 md:grid-cols-2">
              <MetricCard label={t('reportsPage.serviceSummary.metrics.projectsOpen', { defaultValue: 'Open projects' })} value={report.projects.open} />
              <MetricCard label={t('reportsPage.serviceSummary.metrics.projectsCompleted', { defaultValue: 'Projects completed in period' })} value={report.projects.completedInPeriod} />
            </div>
            <ul className="mt-3 space-y-1">
              {report.projects.rows.length === 0 ? (
                <li className="text-sm text-[rgb(var(--color-text-500))]">{emptyText}</li>
              ) : (
                report.projects.rows.map((row) => (
                  <li key={row.projectId} className="flex justify-between gap-3 text-sm">
                    <span className="truncate text-[rgb(var(--color-text-700))]">{row.projectName}</span>
                    <span className="text-[rgb(var(--color-text-500))]">{row.statusName || t('reportsPage.serviceSummary.table.noStatus', { defaultValue: 'No status' })}</span>
                  </li>
                ))
              )}
            </ul>
          </SectionCard>
        ) : null}

        {report.includedSections.includes('csat') && report.csat ? (
          <SectionCard title={t('reportsPage.serviceSummary.sections.csat', { defaultValue: 'Satisfaction' })}>
            <div className="grid gap-3 md:grid-cols-3">
              <MetricCard label={t('reportsPage.serviceSummary.metrics.csatPeriod', { defaultValue: 'Satisfaction' })} value={formatRating(report.csat.periodAverage, dash)} />
              <MetricCard label={t('reportsPage.serviceSummary.metrics.csatResponses', { defaultValue: 'Responses' })} value={report.csat.responseCount} />
              <MetricCard label={t('reportsPage.serviceSummary.metrics.csatAllTime', { defaultValue: 'All-time average' })} value={formatRating(report.csat.allTimeAverage, dash)} />
            </div>
          </SectionCard>
        ) : null}

        <OmittedNotes omissions={report.omittedSections} t={t} />
      </div>

      <PrintReportRoot>
        <PrintHeader
          title={t('reportsPage.serviceSummary.printTitle', {
            defaultValue: 'Service summary — {{client}}',
            client: report.clientName,
          })}
          subtitle={t('reportsPage.dateRange.customRange', {
            defaultValue: '{{start}} to {{end}}',
            start: formatCalendarDate(report.period.from),
            end: formatCalendarDate(report.period.to),
          })}
        />
        <PrintSummary metrics={printMetrics} />
        {report.includedSections.includes('sla') && report.sla ? (
          <PrintSummary
            metrics={[
              {
                label: t('reportsPage.serviceSummary.metrics.responseMet', { defaultValue: 'Response met' }),
                value: formatCompliance(report.sla.responseMet, report.sla.responseMissed, report.sla.responseRate),
              },
              {
                label: t('reportsPage.serviceSummary.metrics.resolutionMet', { defaultValue: 'Resolution met' }),
                value: formatCompliance(report.sla.resolutionMet, report.sla.resolutionMissed, report.sla.resolutionRate),
              },
              {
                label: t('reportsPage.serviceSummary.metrics.avgResponse', { defaultValue: 'Avg response' }),
                value: `${formatMinutes(report.sla.avgResponseMinutes, dash, t)} / ${formatMinutes(report.sla.targetResponseMinutes, dash, t)}`,
              },
              {
                label: t('reportsPage.serviceSummary.metrics.avgResolution', { defaultValue: 'Avg resolution' }),
                value: `${formatMinutes(report.sla.avgResolutionMinutes, dash, t)} / ${formatMinutes(report.sla.targetResolutionMinutes, dash, t)}`,
              },
            ]}
          />
        ) : null}
        {report.includedSections.includes('sla') && report.sla ? (
          <PrintSummary metrics={[
            { label: t('reportsPage.serviceSummary.metrics.responseMissed', { defaultValue: 'Response missed' }), value: report.sla.responseMissed },
            { label: t('reportsPage.serviceSummary.metrics.resolutionMissed', { defaultValue: 'Resolution missed' }), value: report.sla.resolutionMissed },
          ]} />
        ) : null}
        {report.includedSections.includes('hours') && report.hours ? (
          <PrintableTable
            title={t('reportsPage.serviceSummary.sections.hours', { defaultValue: 'Work delivered' })}
            rows={report.hours.byService}
            columns={serviceColumns}
            getRowKey={(row) => row.serviceId || 'unassigned'}
            emptyMessage={emptyText}
          />
        ) : null}
        {report.includedSections.includes('buckets') && report.buckets ? (
          <PrintableTable
            title={[t('reportsPage.serviceSummary.sections.buckets', { defaultValue: 'Prepaid hours' }), balanceCaption].filter(Boolean).join(' — ')}
            rows={report.buckets}
            columns={bucketColumns}
            getRowKey={(row) => row.bucketKey}
            emptyMessage={t('reportsPage.serviceSummary.empty.noBuckets', { defaultValue: 'This client has no prepaid hour pools.' })}
          />
        ) : null}
        {report.includedSections.includes('projects') && report.projects ? (
          <PrintableTable
            title={[t('reportsPage.serviceSummary.sections.projects', { defaultValue: 'Projects' }), completionCaption].join(' — ')}
            rows={report.projects.rows}
            columns={projectColumns}
            getRowKey={(row) => row.projectId}
            emptyMessage={emptyText}
          />
        ) : null}
        {report.includedSections.includes('tickets') && report.tickets ? (
          <PrintableTable
            title={t('reportsPage.serviceSummary.sections.tickets', { defaultValue: 'Tickets' })}
            rows={report.tickets.rows}
            columns={ticketColumns}
            getRowKey={(row) => row.ticketId}
            emptyMessage={emptyText}
          />
        ) : null}
        {report.omittedSections.length > 0 ? (
          <section className="app-print-table-section">
            {report.omittedSections.map((omission) => (
              <p key={`${omission.section}:${omission.reason}`} style={{ fontSize: '8pt' }}>
                {omissionText(omission, t)}
              </p>
            ))}
          </section>
        ) : null}
      </PrintReportRoot>
    </>
  );
}

export default function ClientServiceSummaryReport({
  range = 30,
  selectedClientId,
  onClientChange,
  clientId: fixedClientId,
  onWindowLoaded,
}: ClientServiceSummaryReportProps) {
  const { t } = useTranslation('msp/reports');
  const [pickedClientId, setPickedClientId] = useState<string | null>(null);
  const clientId = fixedClientId ?? selectedClientId ?? pickedClientId;
  const [report, setReport] = useState<ClientServiceSummary | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!clientId) {
      setReport(null);
      setError(null);
      return;
    }
    let cancelled = false;
    setReport(null);
    setError(null);
    getClientServiceSummaryReport(clientId, range)
      .then((data) => {
        if (isReportActionError(data)) {
          if (!cancelled) setError(getErrorMessage(data));
          return;
        }
        if (cancelled) return;
        setReport(data);
        onWindowLoaded?.(data);
      })
      .catch((err) => {
        console.error('Failed to load client service summary:', err);
        if (!cancelled) setError(t('reportsPage.errors.loadReport', { defaultValue: 'Failed to load report.' }));
      });
    return () => {
      cancelled = true;
    };
  }, [clientId, range, t, onWindowLoaded]);

  const { formatCalendarDate } = useFormatters();
  useRegisterReportCsv(useMemo(() => report ? () => buildClientServiceSummaryCsv(report, 'msp', t, formatCalendarDate) : null, [report, t, formatCalendarDate]));

  return (
    <div className="space-y-4">
      {fixedClientId ? null : (
        <div className="max-w-sm">
          {/* The picker's own action already narrows to the clients this user
              may read, portfolio restrictions included. */}
          <ClientPicker
            id="client-service-summary-client-picker"
            searchClients={searchClientsForPicker}
            selectedClientId={clientId}
            onSelect={onClientChange ?? setPickedClientId}
            placeholder={t('reportsPage.serviceSummary.pickClient', { defaultValue: 'Select a client' })}
          />
        </div>
      )}
      {!clientId ? (
        <p className="text-sm text-[rgb(var(--color-text-500))]">
          {t('reportsPage.serviceSummary.pickClientHint', {
            defaultValue: 'Choose a client to build their service summary.',
          })}
        </p>
      ) : error ? (
        <p className="text-sm text-[rgb(var(--color-destructive))]">{error}</p>
      ) : !report ? (
        <LoadingReport />
      ) : (
        <SummaryBody report={report} t={t} />
      )}
    </div>
  );
}

/**
 * The same report on the client record: the client is fixed, so the tab owns
 * its own window selector and print button.
 */
export function ClientServiceSummaryTab({ clientId }: { clientId: string; clientName?: string }) {
  const { t } = useTranslation('msp/reports');
  const [rangeDays, setRangeDays] = useState<ReportRangeDays>(90);
  const [customRange, setCustomRange] = useState<DateRange>({ from: undefined, to: undefined });
  const [today] = useState(() => new Date());

  const customPick = useMemo(() => {
    if (!(customRange.from && customRange.to)) return null;
    const picked = { from: formatLocalYMD(customRange.from), to: formatLocalYMD(customRange.to) };
    return { range: picked, problem: checkReportDateRange(picked, formatLocalYMD(today)) };
  }, [customRange, today]);
  const range = useMemo<ReportRangeInput>(
    () => (customPick && !customPick.problem ? customPick.range : rangeDays),
    [customPick, rangeDays],
  );
  const customProblem = customPick?.problem ? REPORT_RANGE_PROBLEMS[customPick.problem] : null;
  const onWindowLoaded = useCallback(() => undefined, []);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        {[7, 30, 90].map((days) => (
          <Button
            key={days}
            id={`client-service-summary-range-${days}`}
            variant={!customPick && rangeDays === days ? 'default' : 'outline'}
            size="sm"
            onClick={() => {
              setRangeDays(days as ReportRangeDays);
              setCustomRange({ from: undefined, to: undefined });
            }}
          >
            {t('reportsPage.dateRange.lastDays', { defaultValue: 'Last {{count}} days', count: days })}
          </Button>
        ))}
        <DateRangePicker
          id="client-service-summary-custom-range"
          value={customRange}
          onChange={setCustomRange}
          containerClassName=""
          datePickerClassName="min-w-[150px]"
          fromPlaceholder={t('reportsPage.dateRange.customFrom', { defaultValue: 'From date' })}
          toPlaceholder={t('reportsPage.dateRange.customTo', { defaultValue: 'To date' })}
          constrainOrder
          maxDate={today}
        />
        <PrintButton id="client-service-summary-print" size="sm" variant="outline" />
        {customProblem ? (
          <p id="client-service-summary-range-error" role="alert" className="w-full text-xs text-[rgb(var(--color-destructive))]">
            {t(customProblem.key, { defaultValue: customProblem.template, ...customProblem.params })}
          </p>
        ) : null}
      </div>
      <ClientServiceSummaryReport range={range} clientId={clientId} onWindowLoaded={onWindowLoaded} />
    </div>
  );
}
