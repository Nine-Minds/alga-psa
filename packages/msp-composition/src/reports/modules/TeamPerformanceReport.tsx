'use client';

import { reportBucketLabel, reportPersonName } from '@alga-psa/reporting/lib/reportLabels';
import { useEffect, useMemo, useState } from 'react';
import { getErrorMessage, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { csvFilename, type CsvDocument } from '@alga-psa/ui/lib/csv';
import { PrintableTable, type PrintableTableColumn } from '@alga-psa/ui/components/PrintableTable';
import {
  isReportActionError,
  LoadingReport,
  MetricCard,
  ReportTicketLink,
  PrintHeader,
  PrintReportRoot,
  PrintSummary,
  ReportNoAccess,
} from '../reportPrimitives';
import { useRegisterReportCsv } from '@alga-psa/ui/lib/reportCsv';
import {
  getTeamPerformanceReport,
  type ReportRangeInput,
  type TeamPerformanceReport,
} from '@alga-psa/reporting/actions/helpdeskReportActions';
import { BucketList, formatHoursDuration, PrintBarChart, rangeFilenamePart, rangeSubtitle, RosterScopeNote, useFormatDay, type OnWindowLoaded , type TranslateFn } from './reportShared';

export default function TeamPerformanceView({ range, onWindowLoaded }: { range: ReportRangeInput; onWindowLoaded?: OnWindowLoaded }) {
  const { t } = useTranslation('msp/reports');
  const formatDay = useFormatDay();
  const [report, setReport] = useState<TeamPerformanceReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [noAccess, setNoAccess] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setReport(null);
    setError(null);
    setNoAccess(null);
    getTeamPerformanceReport(range)
      .then((data) => {
        if (isReportActionError(data)) {
          if (!cancelled) (isActionPermissionError(data) ? setNoAccess : setError)(getErrorMessage(data));
          return;
        }
        if (cancelled) return;
        setReport(data);
        onWindowLoaded?.(data);
      })
      .catch((err) => {
        console.error('Failed to load team performance report:', err);
        if (!cancelled) setError(t('reportsPage.errors.loadReport', { defaultValue: 'Failed to load report.' }));
      });
    return () => {
      cancelled = true;
    };
  }, [range, t, onWindowLoaded]);

  // Export exactly the payload on screen, for the window the server echoed back.
  useRegisterReportCsv(useMemo(() => (report ? () => buildCsv(report, t) : null), [report, t]));

  if (noAccess) return <ReportNoAccess id="team-performance-no-access" message={noAccess} />;
  if (error) return <p className="text-sm text-[rgb(var(--color-destructive))]">{error}</p>;
  if (!report) return <LoadingReport />;

  const emptyDuration = t('reportsPage.empty.notAvailable', { defaultValue: 'n/a' });
  const emptyText = t('reportsPage.empty.noData', { defaultValue: 'No data for this report.' });
  const openByAssignee = report.openByAssignee.map(bucket => ({ ...bucket, label: reportBucketLabel(bucket, t) }));
  const closedByAssignee = report.closedByAssignee.map(bucket => ({ ...bucket, label: reportBucketLabel(bucket, t) }));
  const printTitle = t('reportsPage.reportCatalog.teamPerformance.title', { defaultValue: 'Team performance' });
  const printSubtitle = rangeSubtitle(report, t, formatDay);

  type ByAssigneeRow = (typeof report.byAssignee)[number];
  const byAssigneeColumns: PrintableTableColumn<ByAssigneeRow>[] = [
    { key: 'name', header: t('reportsPage.table.assignee', { defaultValue: 'Assignee' }), render: (row) => reportPersonName(row, t) },
    { key: 'created', header: t('reportsPage.table.created', { defaultValue: 'Created' }), render: (row) => row.createdTickets },
    { key: 'closed', header: t('reportsPage.table.closed', { defaultValue: 'Closed' }), render: (row) => row.closedTickets },
    { key: 'open', header: t('reportsPage.table.open', { defaultValue: 'Open' }), render: (row) => row.openTickets },
    { key: 'avg', header: t('reportsPage.table.avgResolution', { defaultValue: 'Avg. resolution' }), render: (row) => formatHoursDuration(row.avgResolutionHours, emptyDuration) },
  ];

  return (
    <>
      <div className="space-y-block">
      <RosterScopeNote scope={report.rosterScope} t={t} />
        <div className="grid gap-block md:grid-cols-5">
          <MetricCard label={t('reportsPage.metrics.created', { defaultValue: 'Created' })} value={report.summary.createdTickets} href={report.summaryLinks?.createdTickets} />
          <MetricCard label={t('reportsPage.metrics.closed', { defaultValue: 'Closed' })} value={report.summary.closedTickets} href={report.summaryLinks?.closedTickets} />
          <MetricCard label={t('reportsPage.metrics.openAssigned', { defaultValue: 'Open assigned' })} value={report.summary.openAssignedTickets} href={report.summaryLinks?.openAssignedTickets} />
          <MetricCard label={t('reportsPage.metrics.activeAssignees', { defaultValue: 'Active assignees' })} value={report.summary.activeAssignees} href={report.summaryLinks?.activeAssignees} />
          <MetricCard label={t('reportsPage.metrics.avgResolutionTime', { defaultValue: 'Avg. resolution time' })} value={formatHoursDuration(report.summary.avgResolutionHours, emptyDuration)} href={report.summaryLinks?.avgResolutionHours} />
        </div>
        <div className="grid gap-block lg:grid-cols-[2fr_1fr]">
          <div className="rounded-md border border-[rgb(var(--color-border-200))]">
            <div className="border-b border-[rgb(var(--color-border-200))] p-tile">
              <h3 className="text-sm font-semibold text-[rgb(var(--color-text-900))]">
                {t('reportsPage.sections.performanceByAssignee', { defaultValue: 'Performance by assignee' })}
              </h3>
            </div>
            <div className="overflow-x-auto">
              <table className="min-w-full divide-y divide-[rgb(var(--color-border-200))] text-sm">
                <thead className="bg-[rgb(var(--color-border-100))]">
                  <tr>
                    <th className="px-tile-x py-list-row text-left font-medium text-[rgb(var(--color-text-600))]">{t('reportsPage.table.assignee', { defaultValue: 'Assignee' })}</th>
                    <th className="px-tile-x py-list-row text-right font-medium text-[rgb(var(--color-text-600))]">{t('reportsPage.table.created', { defaultValue: 'Created' })}</th>
                    <th className="px-tile-x py-list-row text-right font-medium text-[rgb(var(--color-text-600))]">{t('reportsPage.table.closed', { defaultValue: 'Closed' })}</th>
                    <th className="px-tile-x py-list-row text-right font-medium text-[rgb(var(--color-text-600))]">{t('reportsPage.table.open', { defaultValue: 'Open' })}</th>
                    <th className="px-tile-x py-list-row text-right font-medium text-[rgb(var(--color-text-600))]">{t('reportsPage.table.avgResolution', { defaultValue: 'Avg. resolution' })}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[rgb(var(--color-border-200))]">
                  {report.byAssignee.length === 0 ? (
                    <tr>
                      <td className="px-tile-x py-list-row text-[rgb(var(--color-text-500))]" colSpan={5}>
                        {emptyText}
                      </td>
                    </tr>
                  ) : (
                    report.byAssignee.map((assignee) => (
                      <tr key={assignee.userId}>
                        <td className="px-tile-x py-list-row font-medium text-[rgb(var(--color-text-900))]">{reportPersonName(assignee, t)}</td>
                        <td className="px-tile-x py-list-row text-right text-[rgb(var(--color-text-700))]"><ReportTicketLink href={assignee.links?.created}>{assignee.createdTickets}</ReportTicketLink></td>
                        <td className="px-tile-x py-list-row text-right text-[rgb(var(--color-text-700))]"><ReportTicketLink href={assignee.links?.closed}>{assignee.closedTickets}</ReportTicketLink></td>
                        <td className="px-tile-x py-list-row text-right text-[rgb(var(--color-text-700))]"><ReportTicketLink href={assignee.links?.open}>{assignee.openTickets}</ReportTicketLink></td>
                        <td className="px-tile-x py-list-row text-right text-[rgb(var(--color-text-700))]"><ReportTicketLink href={assignee.avgResolutionHours === null ? undefined : assignee.links?.resolutionTime}>{formatHoursDuration(assignee.avgResolutionHours, emptyDuration)}</ReportTicketLink></td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
          <div className="space-y-block">
            <BucketList title={t('reportsPage.sections.openByAssignee', { defaultValue: 'Open by assignee' })} buckets={openByAssignee} emptyText={emptyText} />
            <BucketList title={t('reportsPage.sections.closedByAssignee', { defaultValue: 'Closed by assignee' })} buckets={closedByAssignee} emptyText={emptyText} />
          </div>
        </div>
      </div>
      <PrintReportRoot>
        <PrintHeader title={printTitle} subtitle={printSubtitle} />
        <PrintSummary
          metrics={[
            { label: t('reportsPage.metrics.created', { defaultValue: 'Created' }), value: report.summary.createdTickets },
            { label: t('reportsPage.metrics.closed', { defaultValue: 'Closed' }), value: report.summary.closedTickets },
            { label: t('reportsPage.metrics.openAssigned', { defaultValue: 'Open assigned' }), value: report.summary.openAssignedTickets },
            { label: t('reportsPage.metrics.activeAssignees', { defaultValue: 'Active assignees' }), value: report.summary.activeAssignees },
            { label: t('reportsPage.metrics.avgResolutionTime', { defaultValue: 'Avg. resolution time' }), value: formatHoursDuration(report.summary.avgResolutionHours, emptyDuration) },
          ]}
        />
        <PrintableTable
          title={t('reportsPage.sections.performanceByAssignee', { defaultValue: 'Performance by assignee' })}
          rows={report.byAssignee}
          columns={byAssigneeColumns}
          getRowKey={(row) => row.userId}
          emptyMessage={emptyText}
        />
        <PrintBarChart title={t('reportsPage.sections.openByAssignee', { defaultValue: 'Open by assignee' })} buckets={openByAssignee} emptyText={emptyText} />
        <PrintBarChart title={t('reportsPage.sections.closedByAssignee', { defaultValue: 'Closed by assignee' })} buckets={closedByAssignee} emptyText={emptyText} />
      </PrintReportRoot>
    </>
  );
}

/** Summary plus the per-assignee table exactly as the screen orders it. */
export function buildCsv(report: TeamPerformanceReport, t: TranslateFn): CsvDocument {
  const empty = t('reportsPage.empty.notAvailable', { defaultValue: 'n/a' });
  return {
    filename: csvFilename(['team-performance', rangeFilenamePart(report)]),
    sections: [
      {
        title: t('reportsPage.reportCatalog.teamPerformance.title', { defaultValue: 'Team performance' }),
        headers: [t('reportsPage.table.metric', { defaultValue: 'Metric' }), t('reportsPage.table.value', { defaultValue: 'Value' })],
        rows: [
          [t('reportsPage.metrics.created', { defaultValue: 'Created' }), report.summary.createdTickets],
          [t('reportsPage.metrics.closed', { defaultValue: 'Closed' }), report.summary.closedTickets],
          [t('reportsPage.metrics.openAssigned', { defaultValue: 'Open assigned' }), report.summary.openAssignedTickets],
          [t('reportsPage.metrics.activeAssignees', { defaultValue: 'Active assignees' }), report.summary.activeAssignees],
          [
            t('reportsPage.metrics.avgResolutionTime', { defaultValue: 'Avg. resolution time' }),
            report.summary.avgResolutionHours ?? empty,
          ],
        ],
      },
      {
        title: t('reportsPage.sections.performanceByAssignee', { defaultValue: 'Performance by assignee' }),
        headers: [
          t('reportsPage.table.assignee', { defaultValue: 'Assignee' }),
          t('reportsPage.table.created', { defaultValue: 'Created' }),
          t('reportsPage.table.closed', { defaultValue: 'Closed' }),
          t('reportsPage.table.open', { defaultValue: 'Open' }),
          t('reportsPage.table.avgResolution', { defaultValue: 'Avg. resolution' }),
        ],
        rows: report.byAssignee.map((row) => [
          reportPersonName(row, t),
          row.createdTickets,
          row.closedTickets,
          row.openTickets,
          row.avgResolutionHours ?? empty,
        ]),
      },
    ],
  };
}
