'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { ShieldCheck } from 'lucide-react';
import type { ColumnDefinition, WarrantyAgingBucket } from '@alga-psa/types';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { PrintableTable, type PrintableTableColumn } from '@alga-psa/ui/components/PrintableTable';
import { csvFilename, type CsvDocument } from '@alga-psa/ui/lib/csv';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { useRegisterReportCsv } from '@alga-psa/ui/lib/reportCsv';
import {
  getClientWarrantyReport,
  type ClientWarrantyReportData,
  type ClientWarrantyReportRow,
} from '@alga-psa/client-portal/actions';
import {
  PortalReportLoading,
  PortalReportMetrics,
  PortalReportPrintHeader,
  PortalReportPrintMetrics,
  PortalReportPrintRoot,
} from './reportChrome';

const isReturnedActionError = (
  value: unknown,
): value is { readonly actionError: string } | { readonly permissionError: string } =>
  isActionMessageError(value) || isActionPermissionError(value);

type TranslateFn = (key: string, options?: Record<string, unknown>) => string;
type FormatDayFn = (day: string) => string;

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

function bucketLabelFor(bucket: WarrantyAgingBucket, t: TranslateFn): string {
  return t(BUCKET_KEYS[bucket].key, { defaultValue: BUCKET_KEYS[bucket].defaultValue });
}

function typeLabelFor(slug: string | null, t: TranslateFn): string {
  if (!slug) return '—';
  const entry = TYPE_KEYS[slug];
  return entry ? t(entry.key, { defaultValue: entry.defaultValue }) : slug.replace(/[_-]+/g, ' ');
}

function serialOf(row: ClientWarrantyReportRow): string {
  return [row.serial_number, row.asset_tag].filter(Boolean).join(' / ');
}

/** One row per device, in the order the server sent them: soonest to expire first. */
interface WarrantyDeviceRow extends ClientWarrantyReportRow {
  bucket: WarrantyAgingBucket;
}

const PAGE_SIZE = 25;

/**
 * The client's own devices, grouped by how much warranty cover they have left.
 *
 * Every number comes from the server action, which resolves the client from the
 * signed-in contact — there is no client to choose here, and no way to ask
 * about another one. Laid out like the MSP's Warranty Aging report: the same
 * four counts, the same breakdown by time remaining, and one table of devices.
 */
export function ClientWarrantyReport({ id = 'client-warranty-report' }: { id?: string }) {
  const { t } = useTranslation('client-portal');
  const { formatCalendarDate } = useFormatters();
  const [report, setReport] = useState<ClientWarrantyReportData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [page, setPage] = useState(1);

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

  const bucketLabel = useCallback((bucket: WarrantyAgingBucket) => bucketLabelFor(bucket, t), [t]);
  const typeLabel = useCallback((slug: string | null) => typeLabelFor(slug, t), [t]);

  // The shell's Export CSV button exports exactly the devices and counts on screen.
  useRegisterReportCsv(
    useMemo(
      () => (report ? () => buildWarrantyCsv(report, t, formatCalendarDate) : null),
      [report, t, formatCalendarDate],
    ),
  );

  /** The groups flattened back into one list, each device carrying its group. */
  const deviceRows = useMemo<WarrantyDeviceRow[]>(
    () =>
      (report?.buckets ?? []).flatMap((bucket) =>
        bucket.rows.map((row) => ({ ...row, bucket: bucket.bucket })),
      ),
    [report],
  );

  const printColumns = useMemo<PrintableTableColumn<WarrantyDeviceRow>[]>(
    () => [
      {
        key: 'device',
        header: t('reports.warranty.columns.device', { defaultValue: 'Device' }),
        render: (row) => row.name || row.asset_id,
      },
      { key: 'type', header: t('devices.columns.type', { defaultValue: 'Type' }), render: (row) => typeLabel(row.asset_type) },
      {
        key: 'serial',
        header: t('reports.warranty.columns.serial', { defaultValue: 'Serial / tag' }),
        render: (row) => serialOf(row) || '—',
      },
      { key: 'location', header: t('devices.columns.location', { defaultValue: 'Location' }), render: (row) => row.location || '—' },
      {
        key: 'expiry',
        header: t('reports.warranty.columns.expiry', { defaultValue: 'Warranty ends' }),
        render: (row) => formatCalendarDate(row.warranty_end_date),
      },
      {
        key: 'bucket',
        header: t('reports.warranty.columns.timeRemaining', { defaultValue: 'Time remaining' }),
        render: (row) => bucketLabel(row.bucket),
      },
    ],
    [t, typeLabel, bucketLabel, formatCalendarDate],
  );

  const columns = useMemo<ColumnDefinition<WarrantyDeviceRow>[]>(
    () => [
      {
        title: t('reports.warranty.columns.device', { defaultValue: 'Device' }),
        dataIndex: 'name',
        kind: 'name',
        render: (_value: string, row: WarrantyDeviceRow) => (
          <span className="font-medium text-[rgb(var(--color-text-900))]">{row.name || row.asset_id}</span>
        ),
      },
      {
        title: t('devices.columns.type', { defaultValue: 'Type' }),
        dataIndex: 'asset_type',
        kind: 'text',
        keep: 4,
        render: (value: string | null) => typeLabelFor(value, t),
      },
      {
        title: t('reports.warranty.columns.serial', { defaultValue: 'Serial / tag' }),
        dataIndex: 'serial_number',
        kind: 'identifier',
        keep: 3,
        render: (_value: string | null, row: WarrantyDeviceRow) => serialOf(row) || '—',
      },
      {
        title: t('devices.columns.location', { defaultValue: 'Location' }),
        dataIndex: 'location',
        kind: 'text',
        keep: 5,
        render: (value: string | null) => value || '—',
      },
      {
        title: t('reports.warranty.columns.expiry', { defaultValue: 'Warranty ends' }),
        dataIndex: 'warranty_end_date',
        kind: 'date',
        keep: 1,
        render: (value: string, row: WarrantyDeviceRow) => (
          <span
            className={
              row.bucket === 'expired' ? 'font-medium text-[rgb(var(--color-accent-700))]' : undefined
            }
          >
            {formatCalendarDate(value)}
          </span>
        ),
      },
      {
        title: t('reports.warranty.columns.timeRemaining', { defaultValue: 'Time remaining' }),
        dataIndex: 'bucket',
        kind: 'text',
        keep: 2,
        // Not sortable: the stored value is a slug, so sorting it would order the groups
        // `d30, d60, d90, expired, later…`. The expiry column sorts the same devices correctly.
        sortable: false,
        render: (value: WarrantyAgingBucket) => bucketLabelFor(value, t),
      },
    ],
    [t, formatCalendarDate],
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

  if (error) {
    return (
      <div id={`${id}-error`} role="alert" className="rounded-md border border-[rgb(var(--color-border-200))] p-card">
        <p className="text-sm text-[rgb(var(--color-text-700))]">{error}</p>
      </div>
    );
  }

  if (!report) return <PortalReportLoading id={`${id}-loading`} />;

  const title = t('reports.warranty.title', { defaultValue: 'Warranty expiry' });
  const subtitle = t('reports.warranty.asOf', {
    defaultValue: 'Warranty cover remaining as of {{date}}',
    date: formatCalendarDate(report.as_of),
  });
  const emptyText = t('reports.warranty.empty', {
    defaultValue: 'None of your devices has a warranty date on file yet.',
  });
  // The table lists a capped number of devices while the counts cover the whole
  // fleet, so say which is which rather than let a reader add up the rows.
  const truncatedNote = report.truncated
    ? t('reports.warranty.truncated', {
        defaultValue: 'Showing the {{count}} devices closest to expiry; the counts above cover every device.',
        count: deviceRows.length,
      })
    : null;
  const maxBucketCount = Math.max(...report.buckets.map((bucket) => bucket.count), 1);

  return (
    <div id={id} className="space-y-block">
      <p id={`${id}-as-of`} className="text-sm text-[rgb(var(--color-text-500))]">
        {subtitle}
      </p>

      <PortalReportMetrics metrics={metrics} />

      {report.total === 0 ? (
        <div
          id={`${id}-empty`}
          className="flex flex-col items-center gap-toolbar rounded-md border border-[rgb(var(--color-border-200))] p-card text-center"
        >
          <ShieldCheck className="h-8 w-8 text-[rgb(var(--color-text-400))]" />
          <p className="text-sm text-[rgb(var(--color-text-600))]">{emptyText}</p>
        </div>
      ) : (
        <>
          <div className="rounded-md border border-[rgb(var(--color-border-200))] p-card">
            <h3 className="text-sm font-semibold text-[rgb(var(--color-text-900))]">
              {t('reports.warranty.sections.buckets', { defaultValue: 'Devices by time remaining' })}
            </h3>
            <div className="mt-head space-y-head">
              {report.buckets.map((bucket) => (
                <div key={bucket.bucket} data-bucket={bucket.bucket} id={`${id}-bucket-${bucket.bucket}`}>
                  <div className="mb-label flex items-center justify-between gap-block text-sm">
                    <span className="truncate text-[rgb(var(--color-text-700))]">{bucketLabel(bucket.bucket)}</span>
                    <span className="font-medium text-[rgb(var(--color-text-900))]">{bucket.count}</span>
                  </div>
                  <div className="h-2 rounded-full bg-[rgb(var(--color-border-200))]">
                    <div
                      className={`h-2 rounded-full ${
                        bucket.bucket === 'expired'
                          ? 'bg-[rgb(var(--color-accent-500))]'
                          : 'bg-[rgb(var(--color-primary-500))]'
                      }`}
                      style={{ width: `${Math.max(2, (bucket.count / maxBucketCount) * 100)}%` }}
                    />
                  </div>
                </div>
              ))}
            </div>
          </div>

          {truncatedNote ? (
            <p id={`${id}-truncated`} className="text-xs text-[rgb(var(--color-text-500))]">
              {truncatedNote}
            </p>
          ) : null}

          {/* Every device the server sent is already in hand, so the table pages over them
              client-side — the same table the devices list and the MSP audit screens use. */}
          <DataTable
            id={`${id}-table`}
            data={deviceRows}
            columns={columns}
            pagination
            currentPage={page}
            pageSize={PAGE_SIZE}
            onPageChange={setPage}
          />
        </>
      )}

      <PortalReportPrintRoot>
        <PortalReportPrintHeader title={title} subtitle={subtitle} />
        <PortalReportPrintMetrics metrics={metrics} />
        {truncatedNote ? <p>{truncatedNote}</p> : null}
        <PrintableTable
          title={t('reports.warranty.sections.buckets', { defaultValue: 'Devices by time remaining' })}
          rows={report.buckets}
          columns={[
            {
              key: 'bucket',
              header: t('reports.warranty.columns.timeRemaining', { defaultValue: 'Time remaining' }),
              render: (row) => bucketLabel(row.bucket),
            },
            {
              key: 'count',
              header: t('reports.warranty.columns.devices', { defaultValue: 'Devices' }),
              render: (row) => row.count,
            },
          ]}
          getRowKey={(row) => row.bucket}
          emptyMessage={emptyText}
        />
        <PrintableTable
          title={t('reports.warranty.sections.devices', { defaultValue: 'Devices by warranty end date' })}
          rows={deviceRows}
          columns={printColumns}
          getRowKey={(row) => row.asset_id}
          emptyMessage={emptyText}
        />
      </PortalReportPrintRoot>
    </div>
  );
}

/** The bucket counts and the devices behind them, as the two tables the screen shows. */
export function buildWarrantyCsv(
  report: ClientWarrantyReportData,
  t: TranslateFn,
  formatDay: FormatDayFn,
): CsvDocument {
  return {
    // The filename keeps the sortable ISO day on purpose, so a folder of exports sorts by the day
    // each one measured from rather than by the reader's date format.
    filename: csvFilename(['warranty-expiry', report.as_of]),
    sections: [
      {
        title: t('reports.warranty.sections.buckets', { defaultValue: 'Devices by time remaining' }),
        headers: [
          t('reports.warranty.columns.timeRemaining', { defaultValue: 'Time remaining' }),
          t('reports.warranty.columns.devices', { defaultValue: 'Devices' }),
        ],
        rows: report.buckets.map((bucket) => [bucketLabelFor(bucket.bucket, t), bucket.count]),
      },
      {
        title: t('reports.warranty.sections.devices', { defaultValue: 'Devices by warranty end date' }),
        headers: [
          t('reports.warranty.columns.timeRemaining', { defaultValue: 'Time remaining' }),
          t('reports.warranty.columns.device', { defaultValue: 'Device' }),
          t('devices.columns.type', { defaultValue: 'Type' }),
          t('reports.warranty.columns.serial', { defaultValue: 'Serial / tag' }),
          t('devices.columns.location', { defaultValue: 'Location' }),
          t('reports.warranty.columns.expiry', { defaultValue: 'Warranty ends' }),
        ],
        rows: report.buckets.flatMap((bucket) =>
          bucket.rows.map((row) => [
            bucketLabelFor(bucket.bucket, t),
            row.name,
            typeLabelFor(row.asset_type, t),
            serialOf(row),
            row.location,
            // The day as the reader sees it on screen, not the raw ISO value.
            formatDay(row.warranty_end_date),
          ]),
        ),
      },
    ],
  };
}

export default ClientWarrantyReport;
