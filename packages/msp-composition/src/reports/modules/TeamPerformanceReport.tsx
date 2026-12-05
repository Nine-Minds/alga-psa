'use client';

import { useEffect, useMemo, useState } from 'react';
import { getErrorMessage } from '@alga-psa/ui/lib/errorHandling';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { csvFilename, type CsvDocument } from '@alga-psa/ui/lib/csv';
import { PrintableTable, type PrintableTableColumn } from '@alga-psa/ui/components/PrintableTable';
import {
  isReportActionError,
  LoadingReport,
  MetricCard,
  PrintHeader,
  PrintReportRoot,
  PrintSummary,
} from '../reportPrimitives';
import { useRegisterReportCsv } from '@alga-psa/ui/lib/reportCsv';
import {
  getTeamPerformanceReport,
  type ReportRangeInput,
  type TeamPerformanceReport,
} from '@alga-psa/reporting/actions/helpdeskReportActions';
import { BucketList, formatHoursDuration, PrintBarChart, rangeSubtitle, useFormatDay, type OnWindowLoaded , type FormatDayFn, type TranslateFn } from './reportShared';

export default function TeamPerformanceView({ range, onWindowLoaded }: { range: ReportRangeInput; onWindowLoaded?: OnWindowLoaded }) {
  const { t } = useTranslation('msp/reports');
  const formatDay = useFormatDay();
  const [report, setReport] = useState<TeamPerformanceReport | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setReport(null);
    setError(null);
    getTeamPerformanceReport(range)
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
        console.error('Failed to load team performance report:', err);
        if (!cancelled) setError(t('reportsPage.errors.loadReport', { defaultValue: 'Failed to load report.' }));
      });
    return () => {
      cancelled = true;
    };
  }, [range, t, onWindowLoaded]);

  // Export exactly the payload on screen, for the window the server echoed back.
  useRegisterReportCsv(useMemo(() => (report ? () => buildCsv(report, t, formatDay) : null), [report, t, formatDay]));

  if (error) return <p className="text-sm text-[rgb(var(--color-destructive))]">{error}</p>;
  if (!report) return <LoadingReport />;

  const emptyDuration = t('reportsPage.empty.notAvailable', { defaultValue: 'n/a' });
  const emptyText = t('reportsPage.empty.noData', { defaultValue: 'No data for this report.' });
  const printTitle = t('reportsPage.reportCatalog.teamPerformance.title', { defaultValue: 'Team Performance' });
  const printSubtitle = rangeSubtitle(report, t, formatDay);

  type ByAssigneeRow = (typeof report.byAssignee)[number];
  const byAssigneeColumns: PrintableTableColumn<ByAssigneeRow>[] = [
    { key: 'name', header: t('reportsPage.table.assignee', { defaultValue: 'Assignee' }), render: (row) => row.name },
    { key: 'created', header: t('reportsPage.table.created', { defaultValue: 'Created' }), render: (row) => row.createdTickets },
    { key: 'closed', header: t('reportsPage.table.closed', { defaultValue: 'Closed' }), render: (row) => row.closedTickets },
    { key: 'open', header: t('reportsPage.table.open', { defaultValue: 'Open' }), render: (row) => row.openTickets },
    { key: 'avg', header: t('reportsPage.table.avgResolution', { defaultValue: 'Avg. resolution' }), render: (row) => formatHoursDuration(row.avgResolutionHours, emptyDuration) },
  ];

  return (
    <>
      <div className="space-y-4">
      {report.selfOnly ? (
        <p id="reports-self-only" className="rounded-md bg-[rgb(var(--color-border-100))] px-3 py-2 text-xs text-[rgb(var(--color-text-600))]">
          {t('reportsPage.selfOnly', {
            defaultValue: 'Showing your own work only. Seeing the whole team needs permission to read all timesheets.',
          })}
        </p>
      ) : null}
        <div className="grid gap-3 md:grid-cols-5">
          <MetricCard label={t('reportsPage.metrics.created', { defaultValue: 'Created' })} value={report.summary.createdTickets} />
          <MetricCard label={t('reportsPage.metrics.closed', { defaultValue: 'Closed' })} value={report.summary.closedTickets} />
          <MetricCard label={t('reportsPage.metrics.openAssigned', { defaultValue: 'Open assigned' })} value={report.summary.openAssignedTickets} />
          <MetricCard label={t('reportsPage.metrics.activeAssignees', { defaultValue: 'Active assignees' })} value={report.summary.activeAssignees} />
          <MetricCard label={t('reportsPage.metrics.avgResolutionTime', { defaultValue: 'Avg. resolution time' })} value={formatHoursDuration(report.summary.avgResolutionHours, emptyDuration)} />
        </div>
        <div className="grid gap-4 lg:grid-cols-[2fr_1fr]">
          <div className="rounded-md border border-[rgb(var(--color-border-200))]">
            <div className="border-b border-[rgb(var(--color-border-200))] p-4">
              <h3 className="text-sm font-semibold text-[rgb(var(--color-text-900))]">
                {t('reportsPage.sections.performanceByAssignee', { defaultValue: 'Performance by assignee' })}
              </h3>
            </div>
            <div className="overflow-x-auto">
              <table className="min-w-full divide-y divide-[rgb(var(--color-border-200))] text-sm">
                <thead className="bg-[rgb(var(--color-border-100))]">
                  <tr>
                    <th className="px-4 py-3 text-left font-medium text-[rgb(var(--color-text-600))]">{t('reportsPage.table.assignee', { defaultValue: 'Assignee' })}</th>
                    <th className="px-4 py-3 text-right font-medium text-[rgb(var(--color-text-600))]">{t('reportsPage.table.created', { defaultValue: 'Created' })}</th>
                    <th className="px-4 py-3 text-right font-medium text-[rgb(var(--color-text-600))]">{t('reportsPage.table.closed', { defaultValue: 'Closed' })}</th>
                    <th className="px-4 py-3 text-right font-medium text-[rgb(var(--color-text-600))]">{t('reportsPage.table.open', { defaultValue: 'Open' })}</th>
                    <th className="px-4 py-3 text-right font-medium text-[rgb(var(--color-text-600))]">{t('reportsPage.table.avgResolution', { defaultValue: 'Avg. resolution' })}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[rgb(var(--color-border-200))]">
                  {report.byAssignee.length === 0 ? (
                    <tr>
                      <td className="px-4 py-5 text-[rgb(var(--color-text-500))]" colSpan={5}>
                        {emptyText}
                      </td>
                    </tr>
                  ) : (
                    report.byAssignee.map((assignee) => (
                      <tr key={assignee.userId}>
                        <td className="px-4 py-3 font-medium text-[rgb(var(--color-text-900))]">{assignee.name}</td>
                        <td className="px-4 py-3 text-right text-[rgb(var(--color-text-700))]">{assignee.createdTickets}</td>
                        <td className="px-4 py-3 text-right text-[rgb(var(--color-text-700))]">{assignee.closedTickets}</td>
                        <td className="px-4 py-3 text-right text-[rgb(var(--color-text-700))]">{assignee.openTickets}</td>
                        <td className="px-4 py-3 text-right text-[rgb(var(--color-text-700))]">{formatHoursDuration(assignee.avgResolutionHours, emptyDuration)}</td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
          <div className="space-y-4">
            <BucketList title={t('reportsPage.sections.openByAssignee', { defaultValue: 'Open by assignee' })} buckets={report.openByAssignee} emptyText={emptyText} />
            <BucketList title={t('reportsPage.sections.closedByAssignee', { defaultValue: 'Closed by assignee' })} buckets={report.closedByAssignee} emptyText={emptyText} />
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
        <PrintBarChart title={t('reportsPage.sections.openByAssignee', { defaultValue: 'Open by assignee' })} buckets={report.openByAssignee} emptyText={emptyText} />
        <PrintBarChart title={t('reportsPage.sections.closedByAssignee', { defaultValue: 'Closed by assignee' })} buckets={report.closedByAssignee} emptyText={emptyText} />
      </PrintReportRoot>
    </>
  );
}

/** Summary plus the per-assignee table exactly as the screen orders it. */
export function buildCsv(report: TeamPerformanceReport, t: TranslateFn, formatDay: FormatDayFn): CsvDocument {
  const empty = t('reportsPage.empty.notAvailable', { defaultValue: 'n/a' });
  return {
    filename: csvFilename(['team-performance', rangeSubtitle(report, t, formatDay)]),
    sections: [
      {
        title: t('reportsPage.reportCatalog.teamPerformance.title', { defaultValue: 'Team Performance' }),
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
          row.name,
          row.createdTickets,
          row.closedTickets,
          row.openTickets,
          row.avgResolutionHours ?? empty,
        ]),
      },
    ],
  };
}
