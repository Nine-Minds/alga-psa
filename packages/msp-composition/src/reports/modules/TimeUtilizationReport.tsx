'use client';

import { reportBucketLabel, reportPersonName } from '@alga-psa/reporting/lib/reportLabels';
import { useEffect, useMemo, useState } from 'react';
import { getErrorMessage } from '@alga-psa/ui/lib/errorHandling';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { csvFilename, type CsvDocument } from '@alga-psa/ui/lib/csv';
import { PrintableTable, type PrintableTableColumn } from '@alga-psa/ui/components/PrintableTable';
import {
  formatHours,
  isReportActionError,
  LoadingReport,
  MetricCard,
  PrintHeader,
  PrintReportRoot,
  PrintSummary,
} from '../reportPrimitives';
import { useRegisterReportCsv } from '@alga-psa/ui/lib/reportCsv';
import {
  getTimeUtilizationReport,
  type ReportRangeInput,
  type TimeUtilizationReport,
} from '@alga-psa/reporting/actions/helpdeskReportActions';
import { BucketList, PrintBarChart, rangeFilenamePart, rangeSubtitle, RosterScopeNote, useFormatDay, type OnWindowLoaded , type TranslateFn } from './reportShared';

export default function TimeUtilizationView({ range, onWindowLoaded }: { range: ReportRangeInput; onWindowLoaded?: OnWindowLoaded }) {
  const { t } = useTranslation('msp/reports');
  const formatDay = useFormatDay();
  const [report, setReport] = useState<TimeUtilizationReport | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setReport(null);
    setError(null);
    getTimeUtilizationReport(range)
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
        console.error('Failed to load time utilization report:', err);
        if (!cancelled) setError(t('reportsPage.errors.loadReport', { defaultValue: 'Failed to load report.' }));
      });
    return () => {
      cancelled = true;
    };
  }, [range, t, onWindowLoaded]);

  // Export exactly the payload on screen, for the window the server echoed back.
  useRegisterReportCsv(useMemo(() => (report ? () => buildCsv(report, t) : null), [report, t]));

  if (error) return <p className="text-sm text-[rgb(var(--color-destructive))]">{error}</p>;
  if (!report) return <LoadingReport />;

  const emptyText = t('reportsPage.empty.noData', { defaultValue: 'No data for this report.' });
  const serviceBuckets = report.byService.map((bucket) => ({
    ...bucket,
    label: `${reportBucketLabel(bucket, t)} (${formatHours(bucket.count)})`,
  }));
  const byWorkType = report.byWorkType.map(bucket => ({ ...bucket, label: reportBucketLabel(bucket, t) }));
  const byService = report.byService.map(bucket => ({ ...bucket, label: reportBucketLabel(bucket, t) }));
  const printTitle = t('reportsPage.reportCatalog.timeUtilization.title', { defaultValue: 'Time utilization' });
  const printSubtitle = rangeSubtitle(report, t, formatDay);

  type ByUserRow = (typeof report.byUser)[number];
  const byUserColumns: PrintableTableColumn<ByUserRow>[] = [
    { key: 'name', header: t('reportsPage.table.user', { defaultValue: 'User' }), render: (row) => reportPersonName(row, t) },
    { key: 'total', header: t('reportsPage.table.totalHours', { defaultValue: 'Total hours' }), render: (row) => formatHours(row.totalHours) },
    { key: 'billable', header: t('reportsPage.table.billableHours', { defaultValue: 'Billable hours' }), render: (row) => formatHours(row.billableHours) },
    { key: 'entries', header: t('reportsPage.table.entries', { defaultValue: 'Entries' }), render: (row) => row.entries },
  ];

  return (
    <>
      <div className="space-y-block">
      <RosterScopeNote scope={report.rosterScope} t={t} />
        <div className="grid gap-block md:grid-cols-5">
          <MetricCard label={t('reportsPage.metrics.totalHours', { defaultValue: 'Total hours' })} value={formatHours(report.summary.totalHours)} />
          <MetricCard label={t('reportsPage.metrics.billableHours', { defaultValue: 'Billable hours' })} value={formatHours(report.summary.billableHours)} />
          <MetricCard label={t('reportsPage.metrics.nonBillableHours', { defaultValue: 'Non-billable hours' })} value={formatHours(report.summary.nonBillableHours)} />
          <MetricCard label={t('reportsPage.metrics.billablePercent', { defaultValue: 'Billable %' })} value={`${report.summary.billablePercent}%`} />
          <MetricCard label={t('reportsPage.metrics.timeEntries', { defaultValue: 'Time entries' })} value={report.summary.entries} />
        </div>
        <div className="grid gap-block lg:grid-cols-[2fr_1fr]">
          <div className="rounded-md border border-[rgb(var(--color-border-200))]">
            <div className="border-b border-[rgb(var(--color-border-200))] p-tile">
              <h3 className="text-sm font-semibold text-[rgb(var(--color-text-900))]">
                {t('reportsPage.sections.timeByUser', { defaultValue: 'Time by user' })}
              </h3>
            </div>
            <div className="divide-y divide-[rgb(var(--color-border-200))]">
              {report.byUser.length === 0 ? (
                <p className="p-card text-sm text-[rgb(var(--color-text-500))]">{emptyText}</p>
              ) : (
                report.byUser.map((user) => (
                  <div key={user.userId} className="grid gap-toolbar p-card text-sm md:grid-cols-[1fr_110px_110px_80px]">
                    <span className="font-medium text-[rgb(var(--color-text-900))]">{reportPersonName(user, t)}</span>
                    <span className="text-[rgb(var(--color-text-700))]">{formatHours(user.totalHours)}</span>
                    <span className="text-[rgb(var(--color-text-700))]">{formatHours(user.billableHours)}</span>
                    <span className="text-[rgb(var(--color-text-500))]">{user.entries}</span>
                  </div>
                ))
              )}
            </div>
          </div>
          <div className="space-y-block">
            <BucketList title={t('reportsPage.sections.billableHoursByService', { defaultValue: 'Billable hours by service' })} buckets={serviceBuckets} emptyText={emptyText} />
            <BucketList
              title={t('reportsPage.sections.entriesByWorkType', { defaultValue: 'Entries by work type' })}
              buckets={byWorkType}
              emptyText={emptyText}
              description={byWorkType.some(bucket => bucket.href) ? t('reportsPage.sections.ticketEntriesDrillDown', {
                defaultValue: 'The Ticket count shows time entries. Open it to see each readable ticket once.',
              }) : undefined}
            />
          </div>
        </div>
      </div>
      <PrintReportRoot>
        <PrintHeader title={printTitle} subtitle={printSubtitle} />
        <PrintSummary
          metrics={[
            { label: t('reportsPage.metrics.totalHours', { defaultValue: 'Total hours' }), value: formatHours(report.summary.totalHours) },
            { label: t('reportsPage.metrics.billableHours', { defaultValue: 'Billable hours' }), value: formatHours(report.summary.billableHours) },
            { label: t('reportsPage.metrics.nonBillableHours', { defaultValue: 'Non-billable hours' }), value: formatHours(report.summary.nonBillableHours) },
            { label: t('reportsPage.metrics.billablePercent', { defaultValue: 'Billable %' }), value: `${report.summary.billablePercent}%` },
            { label: t('reportsPage.metrics.timeEntries', { defaultValue: 'Time entries' }), value: report.summary.entries },
          ]}
        />
        <PrintableTable
          title={t('reportsPage.sections.timeByUser', { defaultValue: 'Time by user' })}
          rows={report.byUser}
          columns={byUserColumns}
          getRowKey={(row) => row.userId}
          emptyMessage={emptyText}
        />
        <PrintBarChart title={t('reportsPage.sections.billableHoursByService', { defaultValue: 'Billable hours by service' })} buckets={byService} valueLabel="h" emptyText={emptyText} />
        <PrintBarChart title={t('reportsPage.sections.entriesByWorkType', { defaultValue: 'Entries by work type' })} buckets={byWorkType} emptyText={emptyText} />
      </PrintReportRoot>
    </>
  );
}

/** Summary, per-person hours, and the service / work-type splits. */
export function buildCsv(report: TimeUtilizationReport, t: TranslateFn): CsvDocument {
  return {
    filename: csvFilename(['time-utilization', rangeFilenamePart(report)]),
    sections: [
      {
        title: t('reportsPage.reportCatalog.timeUtilization.title', { defaultValue: 'Time utilization' }),
        headers: [t('reportsPage.table.metric', { defaultValue: 'Metric' }), t('reportsPage.table.value', { defaultValue: 'Value' })],
        rows: [
          [t('reportsPage.metrics.totalHours', { defaultValue: 'Total hours' }), report.summary.totalHours],
          [t('reportsPage.metrics.billableHours', { defaultValue: 'Billable hours' }), report.summary.billableHours],
          [t('reportsPage.metrics.nonBillableHours', { defaultValue: 'Non-billable hours' }), report.summary.nonBillableHours],
          [t('reportsPage.metrics.billablePercent', { defaultValue: 'Billable %' }), report.summary.billablePercent],
          [t('reportsPage.metrics.timeEntries', { defaultValue: 'Time entries' }), report.summary.entries],
        ],
      },
      {
        title: t('reportsPage.sections.timeByUser', { defaultValue: 'Time by user' }),
        headers: [
          t('reportsPage.table.user', { defaultValue: 'User' }),
          t('reportsPage.table.totalHours', { defaultValue: 'Total hours' }),
          t('reportsPage.table.billableHours', { defaultValue: 'Billable hours' }),
          t('reportsPage.table.entries', { defaultValue: 'Entries' }),
        ],
        rows: report.byUser.map((row) => [reportPersonName(row, t), row.totalHours, row.billableHours, row.entries]),
      },
      {
        title: t('reportsPage.sections.billableHoursByService', { defaultValue: 'Billable hours by service' }),
        headers: [t('reportsPage.table.label', { defaultValue: 'Label' }), t('reportsPage.table.hours', { defaultValue: 'Hours' })],
        rows: report.byService.map((bucket) => [reportBucketLabel(bucket, t), bucket.count]),
      },
      {
        title: t('reportsPage.sections.entriesByWorkType', { defaultValue: 'Entries by work type' }),
        headers: [t('reportsPage.table.label', { defaultValue: 'Label' }), t('reportsPage.table.count', { defaultValue: 'Count' })],
        rows: report.byWorkType.map((bucket) => [reportBucketLabel(bucket, t), bucket.count]),
      },
    ],
  };
}
