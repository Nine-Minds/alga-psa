'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { Download } from 'lucide-react';
import type { WarrantyAgingBucket } from '@alga-psa/types';
import { Button } from '@alga-psa/ui/components/Button';
import { PrintableTable, type PrintableTableColumn } from '@alga-psa/ui/components/PrintableTable';
import { getErrorMessage } from '@alga-psa/ui/lib/errorHandling';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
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
} from './reportPrimitives';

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

/** One CSV cell: quoted, with embedded quotes doubled. */
function csvCell(value: string | number | null | undefined): string {
  const text = value == null ? '' : String(value);
  return `"${text.replace(/"/g, '""')}"`;
}

function downloadCsv(filename: string, header: string[], rows: string[][]): void {
  const csv = [header.map(csvCell).join(','), ...rows.map((row) => row.join(','))].join('\r\n');
  const url = URL.createObjectURL(new Blob([`\ufeff${csv}`], { type: 'text/csv;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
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

  const bucketLabel = useCallback(
    (bucket: WarrantyAgingBucket) => t(BUCKET_LABELS[bucket].key, { defaultValue: BUCKET_LABELS[bucket].defaultValue }),
    [t],
  );

  /** Builtin asset types read as words; a tenant's own slug is humanized. */
  const assetTypeLabel = useCallback(
    (slug: string | null) => {
      if (!slug) return '—';
      return t(`reportsPage.warrantyAging.assetTypes.${slug}`, { defaultValue: humanizeSlug(slug) });
    },
    [t],
  );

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

  const exportCsv = useCallback(() => {
    if (!report) return;
    const header = [
      t('reportsPage.table.client', { defaultValue: 'Client' }),
      t('reportsPage.warrantyAging.table.device', { defaultValue: 'Device' }),
      t('reportsPage.warrantyAging.table.type', { defaultValue: 'Type' }),
      t('reportsPage.warrantyAging.table.serial', { defaultValue: 'Serial / tag' }),
      t('reportsPage.warrantyAging.table.location', { defaultValue: 'Location' }),
      t('reportsPage.warrantyAging.table.expiry', { defaultValue: 'Warranty ends' }),
      t('reportsPage.warrantyAging.table.daysRemaining', { defaultValue: 'Days remaining' }),
      t('reportsPage.warrantyAging.table.bucket', { defaultValue: 'Time remaining' }),
    ];
    const rows = report.rows.map((row) => [
      csvCell(row.clientName),
      csvCell(row.name),
      csvCell(assetTypeLabel(row.assetType)),
      csvCell([row.serialNumber, row.assetTag].filter(Boolean).join(' / ')),
      csvCell(row.location),
      csvCell(formatCalendarDate(row.warrantyEndDate)),
      csvCell(row.daysRemaining),
      csvCell(bucketLabel(row.bucket)),
    ]);
    // The filename keeps the sortable ISO day on purpose.
    downloadCsv(`warranty-aging-${report.asOf}.csv`, header, rows);
  }, [report, t, bucketLabel, assetTypeLabel, formatCalendarDate]);

  if (error) return <p className="text-sm text-[rgb(var(--color-destructive))]">{error}</p>;
  if (!report) return <LoadingReport />;

  const emptyText = t('reportsPage.empty.noData', { defaultValue: 'No data for this report.' });
  const printTitle = t('reportsPage.reportCatalog.warrantyAging.title', { defaultValue: 'Warranty Aging' });
  const printSubtitle = t('reportsPage.warrantyAging.asOf', {
    defaultValue: 'Warranty cover remaining as of {{date}}',
    date: formatCalendarDate(report.asOf),
  });
  const maxBucketCount = Math.max(...report.buckets.map((bucket) => bucket.count), 1);

  return (
    <>
      <div className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-sm text-[rgb(var(--color-text-500))]">{printSubtitle}</p>
          <Button id="warranty-aging-export-button" variant="outline" size="sm" onClick={exportCsv}>
            <Download className="mr-1 h-4 w-4" />
            {t('reportsPage.actions.exportCsv', { defaultValue: 'Export CSV' })}
          </Button>
        </div>

        <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-4">
          {summaryMetrics.map((metric) => (
            <MetricCard key={metric.label} label={metric.label} value={metric.value} />
          ))}
        </div>

        <div className="rounded-md border border-[rgb(var(--color-border-200))] p-4">
          <h3 className="text-sm font-semibold text-[rgb(var(--color-text-900))]">
            {t('reportsPage.warrantyAging.sections.buckets', { defaultValue: 'Devices by time remaining' })}
          </h3>
          <div className="mt-3 space-y-3">
            {report.buckets.map((bucket) => (
              <div key={bucket.bucket} data-bucket={bucket.bucket}>
                <div className="mb-1 flex items-center justify-between gap-3 text-sm">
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
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[rgb(var(--color-border-200))] p-4">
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
                    <th key={column.key} className="px-4 py-3 text-left font-medium text-[rgb(var(--color-text-600))]">
                      {column.header}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-[rgb(var(--color-border-200))]">
                {report.rows.length === 0 ? (
                  <tr>
                    <td className="px-4 py-5 text-[rgb(var(--color-text-500))]" colSpan={deviceColumns.length}>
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
                              ? 'px-4 py-3 font-medium text-[rgb(var(--color-destructive))]'
                              : 'px-4 py-3 text-[rgb(var(--color-text-700))]'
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
