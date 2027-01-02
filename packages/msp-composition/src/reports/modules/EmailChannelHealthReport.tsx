'use client';

import { useEffect, useMemo, useState } from 'react';
import { getErrorMessage } from '@alga-psa/ui/lib/errorHandling';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { csvFilename, type CsvDocument } from '@alga-psa/ui/lib/csv';
import { Badge } from '@alga-psa/ui/components/Badge';
import { PrintableTable, type PrintableTableColumn } from '@alga-psa/ui/components/PrintableTable';
import {
  isReportActionError,
  LoadingReport,
  MetricCard,
  PrintHeader,
  PrintReportRoot,
  PrintSummary,
  ReportTicketLink,
} from '../reportPrimitives';
import { useRegisterReportCsv } from '@alga-psa/ui/lib/reportCsv';
import {
  getEmailChannelHealthReport,
  type EmailChannelHealthReport,
  type ReportRangeInput,
} from '@alga-psa/reporting/actions/helpdeskReportActions';
import { BucketList, formatDurationMinutes, PrintBarChart, rangeFilenamePart, rangeSubtitle, useFormatDay, type OnWindowLoaded , type TranslateFn } from './reportShared';

export default function EmailChannelHealthView({ range, onWindowLoaded }: { range: ReportRangeInput; onWindowLoaded?: OnWindowLoaded }) {
  const { t } = useTranslation('msp/reports');
  const formatDay = useFormatDay();
  const [report, setReport] = useState<EmailChannelHealthReport | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setReport(null);
    setError(null);
    getEmailChannelHealthReport(range)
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
        console.error('Failed to load email channel health report:', err);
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

  const unavailable = t('reportsPage.empty.notAvailable', { defaultValue: 'n/a' });
  const emptyText = t('reportsPage.empty.noData', { defaultValue: 'No data for this report.' });
  const processingStatusBuckets = report.byStatus.map((bucket) => ({
    ...bucket,
    label: t(`reportsPage.statusValues.${bucket.label}`, { defaultValue: bucket.label }),
  }));
  const printTitle = t('reportsPage.reportCatalog.emailChannelHealth.title', { defaultValue: 'Email channel health' });
  const printSubtitle = rangeSubtitle(report, t, formatDay);

  type ChannelRow = (typeof report.channels)[number];
  const channelColumns: PrintableTableColumn<ChannelRow>[] = [
    {
      key: 'channel',
      header: t('reportsPage.table.channel', { defaultValue: 'Channel' }),
      render: (row) => (
        <>
          <div style={{ fontWeight: 600 }}>{row.providerName}</div>
          <div style={{ fontSize: '8pt', color: 'rgb(var(--color-text-500))' }}>{row.mailbox || row.providerType}</div>
        </>
      ),
    },
    {
      key: 'status',
      header: t('reportsPage.table.status', { defaultValue: 'Status' }),
      render: (row) => t(`reportsPage.statusValues.${row.status}`, { defaultValue: row.status }),
    },
    {
      key: 'processed',
      header: t('reportsPage.table.processed', { defaultValue: 'Processed' }),
      render: (row) => row.processedEmails,
    },
    {
      key: 'tickets',
      header: t('reportsPage.table.tickets', { defaultValue: 'Tickets' }),
      render: (row) => row.ticketsCreated ?? unavailable,
    },
    {
      key: 'failed',
      header: t('reportsPage.table.failed', { defaultValue: 'Failed' }),
      render: (row) => row.failedEmails,
    },
    {
      key: 'avg',
      header: t('reportsPage.table.avgEmailToTicket', { defaultValue: 'Avg. email to ticket' }),
      render: (row) => formatDurationMinutes(row.avgTicketCreationMinutes, unavailable),
    },
  ];

  return (
    <>
    <div className="space-y-block">
      <div className="grid gap-block md:grid-cols-3 xl:grid-cols-6">
        <MetricCard label={t('reportsPage.metrics.activeChannels', { defaultValue: 'Active channels' })} value={`${report.summary.activeChannels}/${report.summary.totalChannels}`} />
        <MetricCard label={t('reportsPage.metrics.healthyChannels', { defaultValue: 'Healthy channels' })} value={report.summary.healthyChannels} />
        <MetricCard label={t('reportsPage.metrics.problemChannels', { defaultValue: 'Problem channels' })} value={report.summary.problemChannels} />
        <MetricCard label={t('reportsPage.metrics.emailsProcessed', { defaultValue: 'Emails processed' })} value={report.summary.processedEmails} />
        <MetricCard label={t('reportsPage.metrics.ticketsFromEmail', { defaultValue: 'Tickets from email' })} value={report.summary.ticketsCreated ?? unavailable} href={report.ticketsHref} />
        <MetricCard label={t('reportsPage.metrics.failedEmails', { defaultValue: 'Failed emails' })} value={report.summary.failedEmails} />
      </div>
      <div className="grid gap-block lg:grid-cols-[1fr_2fr]">
        <div className="space-y-block">
          <div className="grid gap-block sm:grid-cols-2 lg:grid-cols-1">
            <MetricCard label={t('reportsPage.metrics.avgProcessingTime', { defaultValue: 'Avg. processing time' })} value={formatDurationMinutes(report.summary.avgProcessingMinutes, unavailable)} />
            <MetricCard label={t('reportsPage.metrics.avgTicketCreationTime', { defaultValue: 'Avg. email-to-ticket time' })} value={formatDurationMinutes(report.summary.avgTicketCreationMinutes, unavailable)} href={report.avgTicketCreationHref} />
          </div>
          <BucketList title={t('reportsPage.sections.emailProcessingStatus', { defaultValue: 'Processing status' })} buckets={processingStatusBuckets} emptyText={t('reportsPage.empty.noData', { defaultValue: 'No data for this report.' })} />
        </div>
        <div className="rounded-md border border-[rgb(var(--color-border-200))]">
          <div className="border-b border-[rgb(var(--color-border-200))] p-tile">
            <h3 className="text-sm font-semibold text-[rgb(var(--color-text-900))]">
              {t('reportsPage.sections.emailChannels', { defaultValue: 'Email channels' })}
            </h3>
          </div>
          <div className="overflow-x-auto">
            <table className="min-w-full divide-y divide-[rgb(var(--color-border-200))] text-sm">
              <thead className="bg-[rgb(var(--color-border-100))]">
                <tr>
                  <th className="px-tile-x py-list-row text-left font-medium text-[rgb(var(--color-text-600))]">{t('reportsPage.table.channel', { defaultValue: 'Channel' })}</th>
                  <th className="px-tile-x py-list-row text-left font-medium text-[rgb(var(--color-text-600))]">{t('reportsPage.table.status', { defaultValue: 'Status' })}</th>
                  <th className="px-tile-x py-list-row text-right font-medium text-[rgb(var(--color-text-600))]">{t('reportsPage.table.processed', { defaultValue: 'Processed' })}</th>
                  <th className="px-tile-x py-list-row text-right font-medium text-[rgb(var(--color-text-600))]">{t('reportsPage.table.tickets', { defaultValue: 'Tickets' })}</th>
                  <th className="px-tile-x py-list-row text-right font-medium text-[rgb(var(--color-text-600))]">{t('reportsPage.table.failed', { defaultValue: 'Failed' })}</th>
                  <th className="px-tile-x py-list-row text-right font-medium text-[rgb(var(--color-text-600))]">{t('reportsPage.table.avgEmailToTicket', { defaultValue: 'Avg. email to ticket' })}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[rgb(var(--color-border-200))]">
                {report.channels.length === 0 ? (
                  <tr>
                    <td className="px-tile-x py-list-row text-[rgb(var(--color-text-500))]" colSpan={6}>
                      {t('reportsPage.empty.noEmailChannels', { defaultValue: 'No email channels are configured.' })}
                    </td>
                  </tr>
                ) : (
                  report.channels.map((channel) => (
                    <tr key={channel.providerId}>
                      <td className="px-tile-x py-list-row">
                        <div className="font-medium text-[rgb(var(--color-text-900))]">{channel.providerName}</div>
                        <div className="text-xs text-[rgb(var(--color-text-500))]">{channel.mailbox || channel.providerType}</div>
                      </td>
                      <td className="px-tile-x py-list-row">
                        <Badge variant={channel.isActive && channel.status === 'connected' ? 'success' : channel.isActive ? 'warning' : 'default-muted'}>
                          {t(`reportsPage.statusValues.${channel.status}`, { defaultValue: channel.status })}
                        </Badge>
                      </td>
                      <td className="px-tile-x py-list-row text-right text-[rgb(var(--color-text-700))]">{channel.processedEmails}</td>
                      <td className="px-tile-x py-list-row text-right text-[rgb(var(--color-text-700))]"><ReportTicketLink href={channel.ticketsHref}>{channel.ticketsCreated ?? unavailable}</ReportTicketLink></td>
                      <td className="px-tile-x py-list-row text-right text-[rgb(var(--color-text-700))]">{channel.failedEmails}</td>
                      <td className="px-tile-x py-list-row text-right text-[rgb(var(--color-text-700))]">
                        <ReportTicketLink href={channel.avgTicketCreationHref}>
                          {formatDurationMinutes(channel.avgTicketCreationMinutes, unavailable)}
                        </ReportTicketLink>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </div>
    <PrintReportRoot>
      <PrintHeader title={printTitle} subtitle={printSubtitle} />
      <PrintSummary
        metrics={[
          { label: t('reportsPage.metrics.activeChannels', { defaultValue: 'Active channels' }), value: `${report.summary.activeChannels}/${report.summary.totalChannels}` },
          { label: t('reportsPage.metrics.healthyChannels', { defaultValue: 'Healthy channels' }), value: report.summary.healthyChannels },
          { label: t('reportsPage.metrics.problemChannels', { defaultValue: 'Problem channels' }), value: report.summary.problemChannels },
          { label: t('reportsPage.metrics.emailsProcessed', { defaultValue: 'Emails processed' }), value: report.summary.processedEmails },
          { label: t('reportsPage.metrics.ticketsFromEmail', { defaultValue: 'Tickets from email' }), value: report.summary.ticketsCreated ?? unavailable },
          { label: t('reportsPage.metrics.failedEmails', { defaultValue: 'Failed emails' }), value: report.summary.failedEmails },
        ]}
      />
      <PrintSummary
        metrics={[
          { label: t('reportsPage.metrics.avgProcessingTime', { defaultValue: 'Avg. processing time' }), value: formatDurationMinutes(report.summary.avgProcessingMinutes, unavailable) },
          { label: t('reportsPage.metrics.avgTicketCreationTime', { defaultValue: 'Avg. email-to-ticket time' }), value: formatDurationMinutes(report.summary.avgTicketCreationMinutes, unavailable) },
        ]}
      />
      <PrintBarChart
        title={t('reportsPage.sections.emailProcessingStatus', { defaultValue: 'Processing status' })}
        buckets={processingStatusBuckets}
        emptyText={emptyText}
      />
      <PrintableTable
        title={t('reportsPage.sections.emailChannels', { defaultValue: 'Email channels' })}
        rows={report.channels}
        columns={channelColumns}
        getRowKey={(row) => row.providerId}
        emptyMessage={t('reportsPage.empty.noEmailChannels', { defaultValue: 'No email channels are configured.' })}
      />
    </PrintReportRoot>
    </>
  );
}

/** Summary, the status split, and the per-mailbox table. */
export function buildCsv(report: EmailChannelHealthReport, t: TranslateFn): CsvDocument {
  const empty = t('reportsPage.empty.notAvailable', { defaultValue: 'n/a' });
  return {
    filename: csvFilename(['email-channel-health', rangeFilenamePart(report)]),
    sections: [
      {
        title: t('reportsPage.reportCatalog.emailChannelHealth.title', { defaultValue: 'Email channel health' }),
        headers: [t('reportsPage.table.metric', { defaultValue: 'Metric' }), t('reportsPage.table.value', { defaultValue: 'Value' })],
        rows: [
          [t('reportsPage.metrics.activeChannels', { defaultValue: 'Active channels' }), report.summary.activeChannels],
          [t('reportsPage.metrics.healthyChannels', { defaultValue: 'Healthy channels' }), report.summary.healthyChannels],
          [t('reportsPage.metrics.problemChannels', { defaultValue: 'Problem channels' }), report.summary.problemChannels],
          [t('reportsPage.metrics.emailsProcessed', { defaultValue: 'Emails processed' }), report.summary.processedEmails],
          [t('reportsPage.metrics.ticketsFromEmail', { defaultValue: 'Tickets from email' }), report.summary.ticketsCreated ?? empty],
          [t('reportsPage.metrics.failedEmails', { defaultValue: 'Failed emails' }), report.summary.failedEmails],
          [
            t('reportsPage.metrics.avgProcessingTime', { defaultValue: 'Avg. processing time' }),
            report.summary.avgProcessingMinutes ?? empty,
          ],
          [
            t('msp/reports:reportsPage.metrics.avgTicketCreationTime', { defaultValue: 'Avg. email-to-ticket time' }),
            report.summary.avgTicketCreationMinutes ?? empty,
          ],
        ],
      },
      {
        title: t('msp/reports:reportsPage.sections.emailProcessingStatus', { defaultValue: 'Processing status' }),
        headers: [t('reportsPage.table.label', { defaultValue: 'Label' }), t('reportsPage.table.count', { defaultValue: 'Count' })],
        rows: report.byStatus.map((bucket) => [t(`reportsPage.statusValues.${bucket.label}`, { defaultValue: bucket.label }), bucket.count]),
      },
      {
        title: t('reportsPage.sections.emailChannels', { defaultValue: 'Email channels' }),
        headers: [
          t('reportsPage.table.channel', { defaultValue: 'Channel' }),
          t('reportsPage.table.provider', { defaultValue: 'Provider' }),
          t('reportsPage.table.status', { defaultValue: 'Status' }),
          t('reportsPage.table.processed', { defaultValue: 'Processed' }),
          t('reportsPage.table.ticketsCreated', { defaultValue: 'Tickets created' }),
          t('reportsPage.table.failed', { defaultValue: 'Failed' }),
          t('reportsPage.table.avgEmailToTicket', { defaultValue: 'Avg. email to ticket' }),
          t('reportsPage.table.lastSync', { defaultValue: 'Last sync' }),
        ],
        rows: report.channels.map((channel) => [
          channel.mailbox,
          channel.providerName,
          t(`reportsPage.statusValues.${channel.status}`, { defaultValue: channel.status }),
          channel.processedEmails,
          channel.ticketsCreated ?? empty,
          channel.failedEmails,
          channel.avgTicketCreationMinutes ?? empty,
          channel.lastSyncAt,
        ]),
      },
    ],
  };
}
