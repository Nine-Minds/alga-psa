'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { Download, ShieldCheck } from 'lucide-react';
import type { WarrantyAgingBucket } from '@alga-psa/types';
import { Button } from '@alga-psa/ui/components/Button';
import { Card, CardContent } from '@alga-psa/ui/components/Card';
import { PrintButton } from '@alga-psa/ui/components/PrintButton';
import { PrintableTable, type PrintableTableColumn } from '@alga-psa/ui/components/PrintableTable';
import { Skeleton } from '@alga-psa/ui/components/Skeleton';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  getClientWarrantyReport,
  type ClientWarrantyReportData,
  type ClientWarrantyReportRow,
} from '@alga-psa/client-portal/actions';
import { useSetClientPortalHeader } from '../layout/ClientPortalPageContext';
import {
  PortalReportMetrics,
  PortalReportPrintHeader,
  PortalReportPrintMetrics,
  PortalReportPrintRoot,
} from './reportChrome';
import { csvCell, downloadCsv } from './reportCsv';

const isReturnedActionError = (
  value: unknown,
): value is { readonly actionError: string } | { readonly permissionError: string } =>
  isActionMessageError(value) || isActionPermissionError(value);

/** Labels for the shared bucket spec, in its own order. */
const BUCKET_KEYS: Record<WarrantyAgingBucket, { key: string; defaultValue: string }> = {
  expired: { key: 'reports.warranty.buckets.expired', defaultValue: 'Expired' },
  d30: { key: 'reports.warranty.buckets.d30', defaultValue: 'Within 30 days' },
  d60: { key: 'reports.warranty.buckets.d60', defaultValue: 'Within 60 days' },
  d90: { key: 'reports.warranty.buckets.d90', defaultValue: 'Within 90 days' },
  y1: { key: 'reports.warranty.buckets.y1', defaultValue: 'Within 1 year' },
  m18: { key: 'reports.warranty.buckets.m18', defaultValue: 'Within 18 months' },
  later: { key: 'reports.warranty.buckets.later', defaultValue: 'Later' },
};

const TYPE_KEYS: Record<string, { key: string; defaultValue: string }> = {
  workstation: { key: 'devices.types.workstation', defaultValue: 'Workstations' },
  server: { key: 'devices.types.server', defaultValue: 'Servers' },
  mobile_device: { key: 'devices.types.mobile', defaultValue: 'Mobile' },
  printer: { key: 'devices.types.printer', defaultValue: 'Printers' },
  network_device: { key: 'devices.types.network', defaultValue: 'Network' },
};

/**
 * The client's own devices, grouped by how much warranty cover they have left.
 *
 * Every number comes from the server action, which resolves the client from the
 * signed-in contact — there is no client to choose here, and no way to ask
 * about another one.
 */
export function ClientWarrantyReport({ id = 'client-warranty-report' }: { id?: string }) {
  const { t } = useTranslation('client-portal');
  const { formatCalendarDate } = useFormatters();
  const [report, setReport] = useState<ClientWarrantyReportData | null>(null);
  const [error, setError] = useState<string | null>(null);

  useSetClientPortalHeader({
    title: t('reports.warranty.title', { defaultValue: 'Warranty expiry' }),
  });

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const result = await getClientWarrantyReport();
        if (cancelled) return;
        if (isReturnedActionError(result)) {
          setError(getErrorMessage(result));
          return;
        }
        setReport(result);
      } catch {
        if (!cancelled) {
          setError(t('reports.errors.load', { defaultValue: 'This report could not be loaded. Please try again.' }));
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [t]);

  const bucketLabel = useCallback(
    (bucket: WarrantyAgingBucket) => t(BUCKET_KEYS[bucket].key, { defaultValue: BUCKET_KEYS[bucket].defaultValue }),
    [t],
  );

  const typeLabel = useCallback(
    (slug: string | null) => {
      if (!slug) return '—';
      const entry = TYPE_KEYS[slug];
      return entry ? t(entry.key, { defaultValue: entry.defaultValue }) : slug.replace(/[_-]+/g, ' ');
    },
    [t],
  );

  const columns = useMemo<PrintableTableColumn<ClientWarrantyReportRow>[]>(
    () => [
      {
        key: 'device',
        header: t('reports.warranty.columns.device', { defaultValue: 'Device' }),
        render: (row) => row.name || row.asset_id,
      },
      {
        key: 'type',
        header: t('devices.columns.type', { defaultValue: 'Type' }),
        render: (row) => typeLabel(row.asset_type),
      },
      {
        key: 'serial',
        header: t('reports.warranty.columns.serial', { defaultValue: 'Serial / tag' }),
        render: (row) => [row.serial_number, row.asset_tag].filter(Boolean).join(' / ') || '—',
      },
      {
        key: 'location',
        header: t('devices.columns.location', { defaultValue: 'Location' }),
        render: (row) => row.location || '—',
      },
      {
        key: 'expiry',
        header: t('reports.warranty.columns.expiry', { defaultValue: 'Warranty ends' }),
        render: (row) => formatCalendarDate(row.warranty_end_date),
      },
    ],
    [t, typeLabel, formatCalendarDate],
  );

  const metrics = useMemo(() => {
    if (!report) return [];
    const count = (bucket: WarrantyAgingBucket) =>
      report.buckets.find((entry) => entry.bucket === bucket)?.count ?? 0;
    return [
      { label: t('reports.warranty.metrics.total', { defaultValue: 'Devices with a warranty' }), value: report.total },
      { label: bucketLabel('expired'), value: count('expired') },
      {
        label: t('reports.warranty.metrics.within90', { defaultValue: 'Within 90 days' }),
        value: count('d30') + count('d60') + count('d90'),
      },
      {
        label: t('reports.warranty.metrics.withoutWarranty', { defaultValue: 'No warranty date on file' }),
        value: report.without_warranty,
      },
    ];
  }, [report, t, bucketLabel]);

  const exportCsv = useCallback(() => {
    if (!report) return;
    const header = [
      t('reports.warranty.columns.timeRemaining', { defaultValue: 'Time remaining' }),
      t('reports.warranty.columns.device', { defaultValue: 'Device' }),
      t('devices.columns.type', { defaultValue: 'Type' }),
      t('reports.warranty.columns.serial', { defaultValue: 'Serial / tag' }),
      t('devices.columns.location', { defaultValue: 'Location' }),
      t('reports.warranty.columns.expiry', { defaultValue: 'Warranty ends' }),
    ];
    const rows = report.buckets.flatMap((bucket) =>
      bucket.rows.map((row) => [
        csvCell(bucketLabel(bucket.bucket)),
        csvCell(row.name),
        csvCell(typeLabel(row.asset_type)),
        csvCell([row.serial_number, row.asset_tag].filter(Boolean).join(' / ')),
        csvCell(row.location),
        csvCell(formatCalendarDate(row.warranty_end_date)),
      ]),
    );
    // The filename keeps the sortable ISO day on purpose.
    downloadCsv(`warranty-expiry-${report.as_of}.csv`, header, rows);
  }, [report, t, bucketLabel, typeLabel, formatCalendarDate]);

  if (error) {
    return (
      <div id={`${id}-error`} role="alert" className="rounded-md border border-[rgb(var(--color-border-200))] p-6">
        <p className="text-sm text-[rgb(var(--color-text-700))]">{error}</p>
      </div>
    );
  }

  if (!report) {
    return (
      <div id={`${id}-loading`} className="space-y-4">
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <Skeleton className="h-20" />
          <Skeleton className="h-20" />
          <Skeleton className="h-20" />
          <Skeleton className="h-20" />
        </div>
        <Skeleton className="h-64" />
      </div>
    );
  }

  const title = t('reports.warranty.title', { defaultValue: 'Warranty expiry' });
  const subtitle = t('reports.warranty.asOf', {
    defaultValue: 'Warranty cover remaining as of {{date}}',
    date: formatCalendarDate(report.as_of),
  });
  const emptyText = t('reports.warranty.empty', {
    defaultValue: 'None of your devices has a warranty date on file yet.',
  });
  // The groups list a capped number of devices while the counts cover the whole
  // fleet, so say which is which rather than let a reader add up the rows.
  const truncatedNote = report.truncated
    ? t('reports.warranty.truncated', {
        defaultValue: 'Showing the {{count}} devices closest to expiry; the counts above cover every device.',
        count: report.buckets.reduce((sum, bucket) => sum + bucket.rows.length, 0),
      })
    : null;

  return (
    <div id={id} className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm text-[rgb(var(--color-text-500))]">{subtitle}</p>
        <div className="flex flex-wrap items-center gap-2">
          <Button id={`${id}-export-button`} variant="outline" size="sm" onClick={exportCsv}>
            <Download className="mr-1 h-4 w-4" />
            {t('reports.actions.exportCsv', { defaultValue: 'Export CSV' })}
          </Button>
          <PrintButton id={`${id}-print-button`} size="sm" variant="outline" />
        </div>
      </div>

      <PortalReportMetrics metrics={metrics} />

      {truncatedNote ? (
        <p id={`${id}-truncated`} className="text-xs text-[rgb(var(--color-text-500))]">
          {truncatedNote}
        </p>
      ) : null}

      {report.total === 0 ? (
        <Card>
          <CardContent className="flex flex-col items-center gap-2 py-10 text-center">
            <ShieldCheck className="h-8 w-8 text-[rgb(var(--color-text-400))]" />
            <p className="text-sm text-[rgb(var(--color-text-600))]">{emptyText}</p>
          </CardContent>
        </Card>
      ) : (
        report.buckets
          // An empty group is not news on screen; the print version keeps the
          // whole scale so a reader can see what was asked.
          .filter((bucket) => bucket.count > 0)
          .map((bucket) => (
            <div
              key={bucket.bucket}
              id={`${id}-bucket-${bucket.bucket}`}
              className="rounded-md border border-[rgb(var(--color-border-200))]"
            >
              <div className="flex items-center justify-between gap-3 border-b border-[rgb(var(--color-border-200))] p-4">
                <h2
                  className={`text-sm font-semibold ${
                    bucket.bucket === 'expired'
                      ? 'text-[rgb(var(--color-accent-700))]'
                      : 'text-[rgb(var(--color-text-900))]'
                  }`}
                >
                  {bucketLabel(bucket.bucket)}
                </h2>
                <span className="text-sm font-medium text-[rgb(var(--color-text-700))]">{bucket.count}</span>
              </div>
              <div className="overflow-x-auto">
                <table className="min-w-full divide-y divide-[rgb(var(--color-border-200))] text-sm">
                  <thead className="bg-[rgb(var(--color-border-100))]">
                    <tr>
                      {columns.map((column) => (
                        <th
                          key={column.key}
                          className="px-4 py-3 text-left font-medium text-[rgb(var(--color-text-600))]"
                        >
                          {column.header}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[rgb(var(--color-border-200))]">
                    {bucket.rows.map((row) => (
                      <tr key={row.asset_id}>
                        {columns.map((column) => (
                          <td key={column.key} className="px-4 py-3 text-[rgb(var(--color-text-700))]">
                            {column.render(row)}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          ))
      )}

      <PortalReportPrintRoot>
        <PortalReportPrintHeader title={title} subtitle={subtitle} />
        <PortalReportPrintMetrics metrics={metrics} />
        {truncatedNote ? <p>{truncatedNote}</p> : null}
        {report.buckets.map((bucket) => (
          <PrintableTable
            key={bucket.bucket}
            title={`${bucketLabel(bucket.bucket)} (${bucket.count})`}
            rows={bucket.rows}
            columns={columns}
            getRowKey={(row) => row.asset_id}
            emptyMessage={t('reports.warranty.bucketEmpty', { defaultValue: 'No devices in this group.' })}
          />
        ))}
      </PortalReportPrintRoot>
    </div>
  );
}

export default ClientWarrantyReport;
