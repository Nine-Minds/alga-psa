'use client';

import { useEffect, useMemo, useState } from 'react';
import { getErrorMessage } from '@alga-psa/ui/lib/errorHandling';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { csvFilename, type CsvDocument } from '@alga-psa/ui/lib/csv';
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
  getTicketWorkloadReport,
  type ReportRangeInput,
  type TicketWorkloadReport,
} from '@alga-psa/reporting/actions/helpdeskReportActions';
import type { ReportBucket } from '@alga-psa/reporting/actions/helpdeskReportActions';
import { BucketList, PrintBarChart, rangeSubtitle, useFormatDay, type OnWindowLoaded , type FormatDayFn, type TranslateFn } from './reportShared';

export default function TicketWorkloadView({ range, onWindowLoaded }: { range: ReportRangeInput; onWindowLoaded?: OnWindowLoaded }) {
  const { t } = useTranslation('msp/reports');
  const formatDay = useFormatDay();
  const [report, setReport] = useState<TicketWorkloadReport | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setReport(null);
    setError(null);
    getTicketWorkloadReport(range)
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
        console.error('Failed to load ticket workload report:', err);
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

  const emptyText = t('reportsPage.empty.noData', { defaultValue: 'No data for this report.' });
  const printTitle = t('reportsPage.reportCatalog.ticketWorkload.title', { defaultValue: 'Ticket Workload' });
  const printSubtitle = rangeSubtitle(report, t, formatDay);

  return (
    <>
      <div className="space-y-4">
        <div className="grid gap-3 md:grid-cols-5">
          <MetricCard label={t('reportsPage.metrics.created', { defaultValue: 'Created' })} value={report.summary.created} />
          <MetricCard label={t('reportsPage.metrics.closed', { defaultValue: 'Closed' })} value={report.summary.closed} />
          <MetricCard label={t('reportsPage.metrics.openNow', { defaultValue: 'Open now' })} value={report.summary.open} />
          <MetricCard label={t('reportsPage.metrics.awaitingCustomer', { defaultValue: 'Awaiting customer' })} value={report.summary.awaitingCustomer} />
          <MetricCard label={t('reportsPage.metrics.awaitingInternal', { defaultValue: 'Awaiting internal' })} value={report.summary.awaitingInternal} />
        </div>
        <div className="grid gap-4 lg:grid-cols-3">
          <BucketList title={t('reportsPage.sections.openByStatus', { defaultValue: 'Open by status' })} buckets={report.byStatus} emptyText={emptyText} />
          <BucketList title={t('reportsPage.sections.openByPriority', { defaultValue: 'Open by priority' })} buckets={report.byPriority} emptyText={emptyText} />
          <BucketList title={t('reportsPage.sections.openByAssignee', { defaultValue: 'Open by assignee' })} buckets={report.byAssignee} emptyText={emptyText} />
        </div>
      </div>
      <PrintReportRoot>
        <PrintHeader title={printTitle} subtitle={printSubtitle} />
        <PrintSummary
          metrics={[
            { label: t('reportsPage.metrics.created', { defaultValue: 'Created' }), value: report.summary.created },
            { label: t('reportsPage.metrics.closed', { defaultValue: 'Closed' }), value: report.summary.closed },
            { label: t('reportsPage.metrics.openNow', { defaultValue: 'Open now' }), value: report.summary.open },
            { label: t('reportsPage.metrics.awaitingCustomer', { defaultValue: 'Awaiting customer' }), value: report.summary.awaitingCustomer },
            { label: t('reportsPage.metrics.awaitingInternal', { defaultValue: 'Awaiting internal' }), value: report.summary.awaitingInternal },
          ]}
        />
        <PrintBarChart title={t('reportsPage.sections.openByStatus', { defaultValue: 'Open by status' })} buckets={report.byStatus} emptyText={emptyText} />
        <PrintBarChart title={t('reportsPage.sections.openByPriority', { defaultValue: 'Open by priority' })} buckets={report.byPriority} emptyText={emptyText} />
        <PrintBarChart title={t('reportsPage.sections.openByAssignee', { defaultValue: 'Open by assignee' })} buckets={report.byAssignee} emptyText={emptyText} />
      </PrintReportRoot>
    </>
  );
}

/** Summary plus each open-ticket breakdown, as separate tables in one file. */
export function buildCsv(report: TicketWorkloadReport, t: TranslateFn, formatDay: FormatDayFn): CsvDocument {
  const bucketSection = (titleKey: string, titleDefault: string, buckets: ReportBucket[]) => ({
    title: t(titleKey, { defaultValue: titleDefault }),
    headers: [t('reportsPage.table.label', { defaultValue: 'Label' }), t('reportsPage.table.count', { defaultValue: 'Count' })],
    rows: buckets.map((bucket) => [bucket.label, bucket.count]),
  });

  return {
    filename: csvFilename(['ticket-workload', rangeSubtitle(report, t, formatDay)]),
    sections: [
      {
        title: t('reportsPage.reportCatalog.ticketWorkload.title', { defaultValue: 'Ticket Workload' }),
        headers: [t('reportsPage.table.metric', { defaultValue: 'Metric' }), t('reportsPage.table.value', { defaultValue: 'Value' })],
        rows: [
          [t('reportsPage.metrics.created', { defaultValue: 'Created' }), report.summary.created],
          [t('reportsPage.metrics.closed', { defaultValue: 'Closed' }), report.summary.closed],
          [t('reportsPage.metrics.openNow', { defaultValue: 'Open now' }), report.summary.open],
          [t('reportsPage.metrics.awaitingCustomer', { defaultValue: 'Awaiting customer' }), report.summary.awaitingCustomer],
          [t('reportsPage.metrics.awaitingInternal', { defaultValue: 'Awaiting internal' }), report.summary.awaitingInternal],
        ],
      },
      bucketSection('reportsPage.sections.openByStatus', 'Open by status', report.byStatus),
      bucketSection('reportsPage.sections.openByPriority', 'Open by priority', report.byPriority),
      bucketSection('reportsPage.sections.openByAssignee', 'Open by assignee', report.byAssignee),
    ],
  };
}
