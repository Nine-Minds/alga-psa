'use client';

import Link from 'next/link';
import { useEffect, useMemo, useState } from 'react';
import { getErrorMessage, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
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
  ReportNoAccess,
} from '../reportPrimitives';
import { useRegisterReportCsv } from '@alga-psa/ui/lib/reportCsv';
import {
  getTicketAgingReport,
  type ReportRangeInput,
  type TicketAgingReport,
} from '@alga-psa/reporting/actions/helpdeskReportActions';
import { BucketList, PrintBarChart, rangeFilenamePart, rangeSubtitle, useFormatDay, type OnWindowLoaded , type TranslateFn } from './reportShared';

export default function TicketAgingView({ range, onWindowLoaded }: { range: ReportRangeInput; onWindowLoaded?: OnWindowLoaded }) {
  const { t } = useTranslation('msp/reports');
  const formatDay = useFormatDay();
  const [report, setReport] = useState<TicketAgingReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [noAccess, setNoAccess] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setReport(null);
    setError(null);
    setNoAccess(null);
    getTicketAgingReport(range)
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
        console.error('Failed to load ticket aging report:', err);
        if (!cancelled) setError(t('reportsPage.errors.loadReport', { defaultValue: 'Failed to load report.' }));
      });
    return () => {
      cancelled = true;
    };
  }, [range, t, onWindowLoaded]);

  // Export exactly the payload on screen, for the window the server echoed back.
  useRegisterReportCsv(useMemo(() => (report ? () => buildCsv(report, t) : null), [report, t]));

  if (noAccess) return <ReportNoAccess id="ticket-aging-no-access" message={noAccess} />;
  if (error) return <p className="text-sm text-[rgb(var(--color-destructive))]">{error}</p>;
  if (!report) return <LoadingReport />;

  const emptyText = t('reportsPage.empty.noData', { defaultValue: 'No data for this report.' });
  const printTitle = t('reportsPage.reportCatalog.ticketAging.title', { defaultValue: 'Ticket aging' });
  const printSubtitle = rangeSubtitle(report, t, formatDay);

  type OldestTicket = (typeof report.oldestOpenTickets)[number];
  const oldestColumns: PrintableTableColumn<OldestTicket>[] = [
    {
      key: 'ticket',
      header: t('reportsPage.table.ticket', { defaultValue: 'Ticket' }),
      render: (row) => (
        <>
          <div style={{ fontWeight: 600 }}>{[row.ticketNumber, row.title].filter(Boolean).join(': ')}</div>
          <div style={{ fontSize: '8pt', color: 'rgb(var(--color-text-500))' }}>{row.clientName}</div>
        </>
      ),
    },
    {
      key: 'entered',
      header: t('reportsPage.table.entered', { defaultValue: 'Entered' }),
      render: (row) => row.enteredAt ? new Date(row.enteredAt).toLocaleDateString() : t('reportsPage.empty.noDate', { defaultValue: 'No date' }),
    },
    {
      key: 'age',
      header: t('reportsPage.table.age', { defaultValue: 'Age' }),
      render: (row) => row.ageDays === undefined ? '' : t('reportsPage.units.daysWithCount', { defaultValue: '{{count}} days', count: row.ageDays }),
    },
  ];

  return (
    <>
      <div className="space-y-block">
        <div className="grid gap-block md:grid-cols-5">
          <MetricCard label={t('reportsPage.metrics.openNow', { defaultValue: 'Open now' })} value={report.summary.open} href={report.summaryLinks?.open} />
          <MetricCard label={t('reportsPage.metrics.under2Days', { defaultValue: 'Under 2 days' })} value={report.summary.under2Days} href={report.summaryLinks?.under2Days} />
          <MetricCard label={t('reportsPage.metrics.days2To7', { defaultValue: '2 to 7 days' })} value={report.summary.days2To7} href={report.summaryLinks?.days2To7} />
          <MetricCard label={t('reportsPage.metrics.days8To30', { defaultValue: '8 to 30 days' })} value={report.summary.days8To30} href={report.summaryLinks?.days8To30} />
          <MetricCard label={t('reportsPage.metrics.over30Days', { defaultValue: 'Over 30 days' })} value={report.summary.over30Days} href={report.summaryLinks?.over30Days} />
        </div>
        {/* The counts and buckets are a snapshot of what is open now; only the
            oldest-tickets list below is narrowed by the date range. */}
        <p id="reports-ticket-aging-snapshot-note" className="text-xs text-[rgb(var(--color-text-500))]">
          {t('reportsPage.dateRange.agingSnapshotNote', {
            defaultValue: 'Counts and age groups show tickets open right now. The date range only filters the oldest open tickets list.',
          })}
        </p>
        <div className="grid gap-block lg:grid-cols-2">
          <BucketList title={t('reportsPage.sections.ageDistribution', { defaultValue: 'Age distribution' })} buckets={report.byAge} emptyText={emptyText} />
          <BucketList title={t('reportsPage.sections.responseOwnership', { defaultValue: 'Response ownership' })} buckets={report.byResponseState} emptyText={emptyText} />
        </div>
        <div className="rounded-md border border-[rgb(var(--color-border-200))]">
          <div className="border-b border-[rgb(var(--color-border-200))] p-tile">
            <h3 className="text-sm font-semibold text-[rgb(var(--color-text-900))]">
              {t('reportsPage.sections.oldestOpenTickets', { defaultValue: 'Oldest open tickets' })}
            </h3>
          </div>
          <div className="divide-y divide-[rgb(var(--color-border-200))]">
            {report.oldestOpenTickets.length === 0 ? (
              <p className="p-card text-sm text-[rgb(var(--color-text-500))]">
                {t('reportsPage.empty.noOpenTicketsInRange', { defaultValue: 'No open tickets in this range.' })}
              </p>
            ) : (
              report.oldestOpenTickets.map((ticket) => (
                <div key={ticket.ticketId} className="grid gap-toolbar p-card text-sm md:grid-cols-[1fr_160px_90px]">
                  <div>
                    <Link className="font-medium text-[rgb(var(--color-primary-600))] hover:underline" href={`/msp/tickets/${ticket.ticketId}`}>
                      {[ticket.ticketNumber, ticket.title].filter(Boolean).join(': ')}
                    </Link>
                    <p className="mt-fact text-[rgb(var(--color-text-500))]">{ticket.clientName}</p>
                  </div>
                  <span className="text-[rgb(var(--color-text-600))]">
                    {ticket.enteredAt ? new Date(ticket.enteredAt).toLocaleDateString() : t('reportsPage.empty.noDate', { defaultValue: 'No date' })}
                  </span>
                  <span className="font-medium text-[rgb(var(--color-text-900))]">
                    {ticket.ageDays !== undefined && t('reportsPage.units.daysWithCount', { defaultValue: '{{count}} days', count: ticket.ageDays })}
                  </span>
                </div>
              ))
            )}
          </div>
        </div>
      </div>
      <PrintReportRoot>
        <PrintHeader title={printTitle} subtitle={printSubtitle} />
        <PrintSummary
          metrics={[
            { label: t('reportsPage.metrics.openNow', { defaultValue: 'Open now' }), value: report.summary.open },
            { label: t('reportsPage.metrics.under2Days', { defaultValue: 'Under 2 days' }), value: report.summary.under2Days },
            { label: t('reportsPage.metrics.days2To7', { defaultValue: '2 to 7 days' }), value: report.summary.days2To7 },
            { label: t('reportsPage.metrics.days8To30', { defaultValue: '8 to 30 days' }), value: report.summary.days8To30 },
            { label: t('reportsPage.metrics.over30Days', { defaultValue: 'Over 30 days' }), value: report.summary.over30Days },
          ]}
        />
        <PrintBarChart title={t('reportsPage.sections.ageDistribution', { defaultValue: 'Age distribution' })} buckets={report.byAge} emptyText={emptyText} />
        <PrintBarChart title={t('reportsPage.sections.responseOwnership', { defaultValue: 'Response ownership' })} buckets={report.byResponseState} emptyText={emptyText} />
        <PrintableTable
          title={t('reportsPage.sections.oldestOpenTickets', { defaultValue: 'Oldest open tickets' })}
          rows={report.oldestOpenTickets}
          columns={oldestColumns}
          getRowKey={(row) => row.ticketId}
          emptyMessage={t('reportsPage.empty.noOpenTicketsInRange', { defaultValue: 'No open tickets in this range.' })}
        />
      </PrintReportRoot>
    </>
  );
}

/** Age buckets, response ownership and the oldest open tickets as listed. */
export function buildCsv(report: TicketAgingReport, t: TranslateFn): CsvDocument {
  return {
    filename: csvFilename(['ticket-aging', rangeFilenamePart(report)]),
    sections: [
      {
        title: t('reportsPage.reportCatalog.ticketAging.title', { defaultValue: 'Ticket aging' }),
        headers: [t('reportsPage.table.metric', { defaultValue: 'Metric' }), t('reportsPage.table.value', { defaultValue: 'Value' })],
        rows: [
          [t('reportsPage.metrics.openNow', { defaultValue: 'Open now' }), report.summary.open],
          [t('reportsPage.metrics.under2Days', { defaultValue: 'Under 2 days' }), report.summary.under2Days],
          [t('reportsPage.metrics.days2To7', { defaultValue: '2 to 7 days' }), report.summary.days2To7],
          [t('reportsPage.metrics.days8To30', { defaultValue: '8 to 30 days' }), report.summary.days8To30],
          [t('reportsPage.metrics.over30Days', { defaultValue: 'Over 30 days' }), report.summary.over30Days],
        ],
      },
      {
        title: t('reportsPage.sections.ageDistribution', { defaultValue: 'Age distribution' }),
        headers: [t('reportsPage.table.label', { defaultValue: 'Label' }), t('reportsPage.table.count', { defaultValue: 'Count' })],
        rows: report.byAge.map((bucket) => [bucket.label, bucket.count]),
      },
      {
        title: t('reportsPage.sections.responseOwnership', { defaultValue: 'Response ownership' }),
        headers: [t('reportsPage.table.label', { defaultValue: 'Label' }), t('reportsPage.table.count', { defaultValue: 'Count' })],
        rows: report.byResponseState.map((bucket) => [bucket.label, bucket.count]),
      },
      {
        title: t('reportsPage.sections.oldestOpenTickets', { defaultValue: 'Oldest open tickets' }),
        headers: [
          t('reportsPage.table.ticket', { defaultValue: 'Ticket' }),
          t('reportsPage.table.title', { defaultValue: 'Title' }),
          t('reportsPage.table.client', { defaultValue: 'Client' }),
          t('reportsPage.table.entered', { defaultValue: 'Entered' }),
          t('reportsPage.table.age', { defaultValue: 'Age' }),
        ],
        rows: report.oldestOpenTickets.map((row) => [
          row.ticketNumber,
          row.title,
          row.clientName,
          row.enteredAt,
          row.ageDays,
        ]),
      },
    ],
  };
}
