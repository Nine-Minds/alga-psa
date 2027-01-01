'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import type { WarrantyAgingBucket } from '@alga-psa/types';
import { PrintableTable, type PrintableTableColumn } from '@alga-psa/ui/components/PrintableTable';
import { csvFilename, type CsvDocument } from '@alga-psa/ui/lib/csv';
import { getErrorMessage } from '@alga-psa/ui/lib/errorHandling';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { useRegisterReportCsv } from '@alga-psa/ui/lib/reportCsv';
import {
  getWarrantyAgingReport,
  type WarrantyAgingAssetRow,
  type WarrantyAgingReport,
} from '@alga-psa/reporting/actions/assetReportActions';
import {
  isReportActionError,
  LoadingReport,
  MetricCard,
  PrintHeader,
  PrintReportRoot,
  PrintSummary,
} from '../reportPrimitives';
import type { FormatDayFn, TranslateFn } from './reportShared';

/** Bucket labels, in the order the shared spec declares them. */
const BUCKET_LABELS: Record<WarrantyAgingBucket, { key: string; defaultValue: string }> = {
  expired: { key: 'reportsPage.warrantyAging.buckets.expired', defaultValue: 'Expired' },
  d30: { key: 'reportsPage.warrantyAging.buckets.d30', defaultValue: 'Within 30 days' },
  d60: { key: 'reportsPage.warrantyAging.buckets.d60', defaultValue: 'Within 60 days' },
  d90: { key: 'reportsPage.warrantyAging.buckets.d90', defaultValue: 'Within 90 days' },
  y1: { key: 'reportsPage.warrantyAging.buckets.y1', defaultValue: 'Within 1 year' },
  m18: { key: 'reportsPage.warrantyAging.buckets.m18', defaultValue: 'Within 18 months' },
  later: { key: 'reportsPage.warrantyAging.buckets.later', defaultValue: 'Later' },
};

/** A slug with no translation still has to read as words rather than as a token. */
function humanizeSlug(slug: string): string {
  return slug.replace(/[_-]+/g, ' ').replace(/^\w/, (c) => c.toUpperCase());
}

function bucketLabelFor(bucket: WarrantyAgingBucket, t: TranslateFn): string {
  return t(BUCKET_LABELS[bucket].key, { defaultValue: BUCKET_LABELS[bucket].defaultValue });
}

function assetTypeLabelFor(slug: string | null, t: TranslateFn): string {
  if (!slug) return '\u2014';
  return t(`reportsPage.warrantyAging.assetTypes.${slug}`, { defaultValue: humanizeSlug(slug) });
}

export default function WarrantyAgingView() {
  const { t } = useTranslation('msp/reports');
  // Warranty dates are calendar days: read them in the viewer's own language
  // and date-format preference, as the portal copy of this report does.
  const { formatCalendarDate } = useFormatters();
  const [report, setReport] = useState<WarrantyAgingReport | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setReport(null);
    setError(null);
    getWarrantyAgingReport()
      .then((data) => {
        if (isReportActionError(data)) {
          if (!cancelled) setError(getErrorMessage(data));
          return;
        }
        if (!cancelled) setReport(data as WarrantyAgingReport);
      })
      .catch((err) => {
        console.error('Failed to load warranty aging report:', err);
        if (!cancelled) setError(t('reportsPage.errors.loadReport', { defaultValue: 'Failed to load report.' }));
      });
    return () => {
      cancelled = true;
    };
  }, [t]);

  const bucketLabel = useCallback((bucket: WarrantyAgingBucket) => bucketLabelFor(bucket, t), [t]);

  /** Builtin asset types read as words; a tenant's own slug is humanized. */
  const assetTypeLabel = useCallback((slug: string | null) => assetTypeLabelFor(slug, t), [t]);

  const deviceColumns = useMemo<PrintableTableColumn<WarrantyAgingAssetRow>[]>(
    () => [
      { key: 'client', header: t('reportsPage.table.client', { defaultValue: 'Client' }), render: (row) => row.clientName || '—' },
      { key: 'device', header: t('reportsPage.warrantyAging.table.device', { defaultValue: 'Device' }), render: (row) => row.name || row.assetId },
      { key: 'type', header: t('reportsPage.warrantyAging.table.type', { defaultValue: 'Type' }), render: (row) => assetTypeLabel(row.assetType) },
      {
        key: 'serial',
        header: t('reportsPage.warrantyAging.table.serial', { defaultValue: 'Serial / tag' }),
        render: (row) => [row.serialNumber, row.assetTag].filter(Boolean).join(' / ') || '—',
      },
      { key: 'location', header: t('reportsPage.warrantyAging.table.location', { defaultValue: 'Location' }), render: (row) => row.location || '—' },
      { key: 'expiry', header: t('reportsPage.warrantyAging.table.expiry', { defaultValue: 'Warranty ends' }), render: (row) => formatCalendarDate(row.warrantyEndDate) },
      { key: 'bucket', header: t('reportsPage.warrantyAging.table.bucket', { defaultValue: 'Time remaining' }), render: (row) => bucketLabel(row.bucket) },
    ],
    [t, bucketLabel, assetTypeLabel, formatCalendarDate],
  );

  const summaryMetrics = useMemo(() => {
    if (!report) return [];
    return [
      { label: t('reportsPage.warrantyAging.metrics.withWarranty', { defaultValue: 'Devices with a warranty' }), value: report.summary.withWarranty },
      { label: t('reportsPage.warrantyAging.metrics.expired', { defaultValue: 'Expired' }), value: report.summary.expired },
      { label: t('reportsPage.warrantyAging.metrics.within90Days', { defaultValue: 'Expired or within 90 days' }), value: report.summary.within90Days },
      { label: t('reportsPage.warrantyAging.metrics.clients', { defaultValue: 'Clients covered' }), value: report.summary.clients },
    ];
  }, [report, t]);

  // The hub's Export CSV button exports exactly the devices and counts on screen.
  useRegisterReportCsv(
    useMemo(
      () => (report ? () => buildCsv(report, t, formatCalendarDate) : null),
      [report, t, formatCalendarDate],
    ),
  );

  if (error) return <p className="text-sm text-[rgb(var(--color-destructive))]">{error}</p>;
  if (!report) return <LoadingReport />;

  const emptyText = t('reportsPage.empty.noData', { defaultValue: 'No data for this report.' });
  const printTitle = t('reportsPage.reportCatalog.warrantyAging.title', { defaultValue: 'Warranty aging' });
  const printSubtitle = t('reportsPage.warrantyAging.asOf', {
    defaultValue: 'Warranty cover remaining as of {{date}}',
    date: formatCalendarDate(report.asOf),
  });
  const maxBucketCount = Math.max(...report.buckets.map((bucket) => bucket.count), 1);

  return (
    <>
      <div className="space-y-block">
        {/* The day the buckets were measured from, which the hub's fixed-window sentence
            ("measured from today") names but does not date. */}
        <p id="warranty-aging-as-of" className="text-sm text-[rgb(var(--color-text-500))]">
          {printSubtitle}
        </p>

        <div className="grid gap-block md:grid-cols-2 xl:grid-cols-4">
          {summaryMetrics.map((metric) => (
            <MetricCard key={metric.label} label={metric.label} value={metric.value} />
          ))}
        </div>

        <div className="rounded-md border border-[rgb(var(--color-border-200))] p-tile">
          <h3 className="text-sm font-semibold text-[rgb(var(--color-text-900))]">
            {t('reportsPage.warrantyAging.sections.buckets', { defaultValue: 'Devices by time remaining' })}
          </h3>
          <div className="mt-head space-y-block">
            {report.buckets.map((bucket) => (
              <div key={bucket.bucket} data-bucket={bucket.bucket}>
                <div className="mb-fact flex items-center justify-between gap-block text-sm">
                  <span className="truncate text-[rgb(var(--color-text-700))]">{bucketLabel(bucket.bucket)}</span>
                  <span className="font-medium text-[rgb(var(--color-text-900))]">{bucket.count}</span>
                </div>
                <div className="h-2 rounded-full bg-[rgb(var(--color-border-200))]">
                  <div
                    className={`h-2 rounded-full ${bucket.bucket === 'expired' ? 'bg-[rgb(var(--color-destructive))]' : 'bg-[rgb(var(--color-primary-500))]'}`}
                    style={{ width: `${Math.max(2, (bucket.count / maxBucketCount) * 100)}%` }}
                  />
                </div>
              </div>
            ))}
          </div>
        </div>

        <div className="rounded-md border border-[rgb(var(--color-border-200))]">
          <div className="flex flex-wrap items-center justify-between gap-toolbar border-b border-[rgb(var(--color-border-200))] p-tile">
            <h3 className="text-sm font-semibold text-[rgb(var(--color-text-900))]">
              {t('reportsPage.warrantyAging.sections.devices', { defaultValue: 'Devices by warranty end date' })}
            </h3>
            {report.truncated ? (
              <p className="text-xs text-[rgb(var(--color-text-500))]">
                {t('reportsPage.warrantyAging.truncated', {
                  defaultValue: 'Showing the {{count}} soonest to expire; the counts above cover every device.',
                  count: report.rows.length,
                })}
              </p>
            ) : null}
          </div>
          <div className="overflow-x-auto">
            <table className="min-w-full divide-y divide-[rgb(var(--color-border-200))] text-sm">
              <thead className="bg-[rgb(var(--color-border-100))]">
                <tr>
                  {deviceColumns.map((column) => (
                    <th key={column.key} className="px-tile-x py-list-row text-left font-medium text-[rgb(var(--color-text-600))]">
                      {column.header}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-[rgb(var(--color-border-200))]">
                {report.rows.length === 0 ? (
                  <tr>
                    <td className="px-tile-x py-list-row text-[rgb(var(--color-text-500))]" colSpan={deviceColumns.length}>
                      {emptyText}
                    </td>
                  </tr>
                ) : (
                  report.rows.map((row) => (
                    <tr key={row.assetId}>
                      {deviceColumns.map((column) => (
                        <td
                          key={column.key}
                          className={
                            column.key === 'expiry' && row.bucket === 'expired'
                              ? 'px-tile-x py-list-row font-medium text-[rgb(var(--color-destructive))]'
                              : 'px-tile-x py-list-row text-[rgb(var(--color-text-700))]'
                          }
                        >
                          {column.render(row)}
                        </td>
                      ))}
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      </div>
      <PrintReportRoot>
        <PrintHeader title={printTitle} subtitle={printSubtitle} />
        <PrintSummary metrics={summaryMetrics} />
        <PrintableTable
          title={t('reportsPage.warrantyAging.sections.buckets', { defaultValue: 'Devices by time remaining' })}
          rows={report.buckets}
          columns={[
            {
              key: 'bucket',
              header: t('reportsPage.warrantyAging.table.bucket', { defaultValue: 'Time remaining' }),
              render: (row) => bucketLabel(row.bucket),
            },
            {
              key: 'count',
              header: t('reportsPage.warrantyAging.table.devices', { defaultValue: 'Devices' }),
              render: (row) => row.count,
            },
          ]}
          getRowKey={(row) => row.bucket}
          emptyMessage={emptyText}
        />
        <PrintableTable
          title={t('reportsPage.warrantyAging.sections.devices', { defaultValue: 'Devices by warranty end date' })}
          rows={report.rows}
          columns={deviceColumns}
          getRowKey={(row) => row.assetId}
          emptyMessage={emptyText}
        />
      </PrintReportRoot>
    </>
  );
}

/** The bucket counts and the devices behind them, as the two tables the screen shows. */
export function buildCsv(
  report: WarrantyAgingReport,
  t: TranslateFn,
  formatDay: FormatDayFn,
): CsvDocument {
  return {
    // The filename keeps the sortable ISO day on purpose, so a folder of exports sorts by the day
    // each one measured from rather than by the reader's date format.
    filename: csvFilename(['warranty-aging', report.asOf]),
    sections: [
      {
        title: t('reportsPage.warrantyAging.sections.buckets', { defaultValue: 'Devices by time remaining' }),
        headers: [
          t('reportsPage.warrantyAging.table.bucket', { defaultValue: 'Time remaining' }),
          t('reportsPage.warrantyAging.table.devices', { defaultValue: 'Devices' }),
        ],
        rows: report.buckets.map((bucket) => [bucketLabelFor(bucket.bucket, t), bucket.count]),
      },
      {
        title: t('reportsPage.warrantyAging.sections.devices', { defaultValue: 'Devices by warranty end date' }),
        headers: [
          t('reportsPage.table.client', { defaultValue: 'Client' }),
          t('reportsPage.warrantyAging.table.device', { defaultValue: 'Device' }),
          t('reportsPage.warrantyAging.table.type', { defaultValue: 'Type' }),
          t('reportsPage.warrantyAging.table.serial', { defaultValue: 'Serial / tag' }),
          t('reportsPage.warrantyAging.table.location', { defaultValue: 'Location' }),
          t('reportsPage.warrantyAging.table.expiry', { defaultValue: 'Warranty ends' }),
          t('reportsPage.warrantyAging.table.daysRemaining', { defaultValue: 'Days remaining' }),
          t('reportsPage.warrantyAging.table.bucket', { defaultValue: 'Time remaining' }),
        ],
        rows: report.rows.map((row) => [
          row.clientName,
          row.name,
          assetTypeLabelFor(row.assetType, t),
          [row.serialNumber, row.assetTag].filter(Boolean).join(' / '),
          row.location,
          // The day as the reader sees it on screen, not the raw ISO value.
          formatDay(row.warrantyEndDate),
          row.daysRemaining,
          bucketLabelFor(row.bucket, t),
        ]),
      },
    ],
  };
}
