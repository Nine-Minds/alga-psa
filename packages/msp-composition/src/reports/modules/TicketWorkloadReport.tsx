'use client';

import { reportBucketLabel } from '@alga-psa/reporting/lib/reportLabels';
import { useEffect, useMemo, useState } from 'react';
import { getErrorMessage, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { csvFilename, type CsvDocument } from '@alga-psa/ui/lib/csv';
import {
  isReportActionError,
  LoadingReport,
  MetricCard,
  PrintHeader,
  PrintReportRoot,
  PrintSummary,
  ReportNoAccess,
} from '../reportPrimitives';
import { useRegisterReportCsv } from '@alga-psa/ui/lib/reportCsv';
import {
  getTicketWorkloadReport,
  type ReportRangeInput,
  type TicketWorkloadReport,
} from '@alga-psa/reporting/actions/helpdeskReportActions';
import type { ReportBucket } from '@alga-psa/reporting/actions/helpdeskReportActions';
import { BucketList, PrintBarChart, rangeFilenamePart, rangeSubtitle, useFormatDay, type OnWindowLoaded , type TranslateFn } from './reportShared';

export default function TicketWorkloadView({ range, onWindowLoaded }: { range: ReportRangeInput; onWindowLoaded?: OnWindowLoaded }) {
  const { t } = useTranslation('msp/reports');
  const formatDay = useFormatDay();
  const [report, setReport] = useState<TicketWorkloadReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [noAccess, setNoAccess] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setReport(null);
    setError(null);
    setNoAccess(null);
    getTicketWorkloadReport(range)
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
        console.error('Failed to load ticket workload report:', err);
        if (!cancelled) setError(t('reportsPage.errors.loadReport', { defaultValue: 'Failed to load report.' }));
      });
    return () => {
      cancelled = true;
    };
  }, [range, t, onWindowLoaded]);

  // Export exactly the payload on screen, for the window the server echoed back.
  useRegisterReportCsv(useMemo(() => (report ? () => buildCsv(report, t) : null), [report, t]));

  if (noAccess) return <ReportNoAccess id="ticket-workload-no-access" message={noAccess} />;
  if (error) return <p className="text-sm text-[rgb(var(--color-destructive))]">{error}</p>;
  if (!report) return <LoadingReport />;

  const emptyText = t('reportsPage.empty.noData', { defaultValue: 'No data for this report.' });
  const byStatus = report.byStatus.map(bucket => ({ ...bucket, label: reportBucketLabel(bucket, t) }));
  const byPriority = report.byPriority.map(bucket => ({ ...bucket, label: reportBucketLabel(bucket, t) }));
  const byAssignee = report.byAssignee.map(bucket => ({ ...bucket, label: reportBucketLabel(bucket, t) }));
  const printTitle = t('reportsPage.reportCatalog.ticketWorkload.title', { defaultValue: 'Ticket workload' });
  const printSubtitle = rangeSubtitle(report, t, formatDay);

  return (
    <>
      <div className="space-y-block">
        <div className="grid gap-block md:grid-cols-5">
          <MetricCard label={t('reportsPage.metrics.created', { defaultValue: 'Created' })} value={report.summary.created} href={report.summaryLinks?.created} />
          <MetricCard label={t('reportsPage.metrics.closed', { defaultValue: 'Closed' })} value={report.summary.closed} href={report.summaryLinks?.closed} />
          <MetricCard label={t('reportsPage.metrics.openNow', { defaultValue: 'Open now' })} value={report.summary.open} href={report.summaryLinks?.open} />
          <MetricCard label={t('reportsPage.metrics.awaitingCustomer', { defaultValue: 'Awaiting customer' })} value={report.summary.awaitingCustomer} href={report.summaryLinks?.awaitingCustomer} />
          <MetricCard label={t('reportsPage.metrics.awaitingInternal', { defaultValue: 'Awaiting internal' })} value={report.summary.awaitingInternal} href={report.summaryLinks?.awaitingInternal} />
        </div>
        <div className="grid gap-block lg:grid-cols-3">
          <BucketList title={t('reportsPage.sections.openByStatus', { defaultValue: 'Open by status' })} buckets={byStatus} emptyText={emptyText} />
          <BucketList title={t('reportsPage.sections.openByPriority', { defaultValue: 'Open by priority' })} buckets={byPriority} emptyText={emptyText} />
          <BucketList title={t('reportsPage.sections.openByAssignee', { defaultValue: 'Open by assignee' })} buckets={byAssignee} emptyText={emptyText} />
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
        <PrintBarChart title={t('reportsPage.sections.openByStatus', { defaultValue: 'Open by status' })} buckets={byStatus} emptyText={emptyText} />
        <PrintBarChart title={t('reportsPage.sections.openByPriority', { defaultValue: 'Open by priority' })} buckets={byPriority} emptyText={emptyText} />
        <PrintBarChart title={t('reportsPage.sections.openByAssignee', { defaultValue: 'Open by assignee' })} buckets={byAssignee} emptyText={emptyText} />
      </PrintReportRoot>
    </>
  );
}

/** Summary plus each open-ticket breakdown, as separate tables in one file. */
export function buildCsv(report: TicketWorkloadReport, t: TranslateFn): CsvDocument {
  const bucketSection = (titleKey: string, titleDefault: string, buckets: ReportBucket[]) => ({
    title: t(titleKey, { defaultValue: titleDefault }),
    headers: [t('reportsPage.table.label', { defaultValue: 'Label' }), t('reportsPage.table.count', { defaultValue: 'Count' })],
    rows: buckets.map((bucket) => [reportBucketLabel(bucket, t), bucket.count]),
  });

  return {
    filename: csvFilename(['ticket-workload', rangeFilenamePart(report)]),
    sections: [
      {
        title: t('reportsPage.reportCatalog.ticketWorkload.title', { defaultValue: 'Ticket workload' }),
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
