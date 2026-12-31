'use client';

import React, { useCallback, useMemo, useState } from 'react';
import { Button } from '@alga-psa/ui/components/Button';
import { DatePicker } from '@alga-psa/ui/components/DatePicker';
import { dateFromString, dateToString } from '@alga-psa/ui/lib/dateInput';
import { Card, CardHeader, CardTitle, CardContent } from '@alga-psa/ui/components/Card';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { PrintButton } from '@alga-psa/ui/components/PrintButton';
import { PrintableDetailHeader } from '@alga-psa/ui/components/PrintableDetailHeader';
import { PrintableTable, type PrintableTableColumn } from '@alga-psa/ui/components/PrintableTable';
import { BarChart, Clock, Download } from 'lucide-react';
import { ColumnDefinition } from '@alga-psa/types';
import type { ClientUsageMetricResult } from '@alga-psa/client-portal/actions';
import { Skeleton } from '@alga-psa/ui/components/Skeleton';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import BucketUsageHistoryChart from './BucketUsageHistoryChart';
import { unnamedPoolLabel } from './bucketUsageMeter';
import {
  csvFilename,
  downloadCsv,
  historyInChartOrder,
  usageMetricsCsv,
  type BucketUsageHistoryService
} from './usageExportCsv';

interface UsageMetricsTabProps {
  usageMetrics: ClientUsageMetricResult[];
  isUsageMetricsLoading: boolean;
  bucketUsageHistory?: BucketUsageHistoryService[];
  isBucketHistoryLoading?: boolean;
  dateRange: {
    startDate: string;
    endDate: string;
  };
  handleDateRangeChange: (e: React.ChangeEvent<HTMLInputElement>, field: 'startDate' | 'endDate') => void;
  clientName?: string;
  /** The portal's date presentation, as the segments tab takes it. */
  formatDate?: (value: string) => string;
}

/** One bucket-history period flattened for the printed table. */
interface BucketHistoryPrintRow {
  key: string;
  serviceName: string;
  periodStart: string;
  periodEnd: string;
  hoursUsed: number;
  hoursTotal: number;
  percentageUsed: number;
}

const UsageMetricsTab: React.FC<UsageMetricsTabProps> = React.memo(({
  usageMetrics: usageMetricsResult,
  isUsageMetricsLoading,
  bucketUsageHistory: bucketUsageHistoryResult,
  isBucketHistoryLoading = false,
  dateRange,
  handleDateRangeChange,
  clientName,
  formatDate
}) => {
  const { t } = useTranslation('client-portal');
  const { t: billingT } = useTranslation('features/billing');
  // Keep action/permission errors out of screen, CSV and print row consumers.
  const usageMetrics = useMemo(() => Array.isArray(usageMetricsResult) ? usageMetricsResult : [], [usageMetricsResult]);
  // Named once here so the chart, the printed table and the CSV agree.
  const bucketUsageHistory = useMemo(
    () => (Array.isArray(bucketUsageHistoryResult) ? bucketUsageHistoryResult : []).map((pool) => ({
      ...pool,
      service_name: pool.service_name || unnamedPoolLabel(pool, billingT)
    })),
    [bucketUsageHistoryResult, billingT]
  );
  // State for pagination
  const [currentPage, setCurrentPage] = useState(1);
  const pageSize = 10;

  const printDate = useCallback(
    (value: string) => (formatDate ? formatDate(value) : value),
    [formatDate]
  );

  // A printed page is read, not parsed: the header carries the dates the way
  // the rest of the portal writes them. The CSV keeps ISO for the spreadsheet.
  const rangeLabel = t('billing.export.rangeValue', {
    start: printDate(dateRange.startDate),
    end: printDate(dateRange.endDate),
    defaultValue: '{{start}} to {{end}}'
  });

  // While a fetch is in flight the rows in memory still belong to the previous
  // range (or the history section has not arrived yet) and the tables are
  // skeletons, but the filename and the printed header already state the live
  // range as fact. So export waits for the figures that range describes. The
  // print region is only ever revealed through the PrintButton — print.css
  // keeps `.app-print-only` hidden until the print hook marks the DOM — so
  // disabling the button closes that surface too.
  const isExportBlocked = isUsageMetricsLoading || isBucketHistoryLoading;

  const handleExportCsv = useCallback(() => {
    downloadCsv(
      csvFilename('usage-metrics', dateRange.startDate, dateRange.endDate),
      usageMetricsCsv({ usageMetrics, bucketUsageHistory }, t)
    );
  }, [usageMetrics, bucketUsageHistory, dateRange, t]);

  // Memoize columns to prevent unnecessary re-creation
  const usageMetricsColumns: ColumnDefinition<ClientUsageMetricResult>[] = useMemo(() => [
    {
      title: t('billing.columns.service', { defaultValue: 'Service' }),
      dataIndex: 'service_name',
      kind: 'name',
    },
    {
      title: t('billing.usageMetrics.columns.unitOfMeasure', { defaultValue: 'Unit of measure' }),
      dataIndex: 'unit_of_measure',
      kind: 'text',
      keep: 2,
      render: (value: string | null) => value || t('billing.columns.notAvailable', { defaultValue: 'N/A' })
    },
    {
      title: t('billing.usageMetrics.columns.quantity', { defaultValue: 'Quantity' }),
      dataIndex: 'total_quantity',
      kind: 'number',
      keep: 1,
      render: (value: number) => value.toFixed(2)
    }
  ], [t]);

  const usageMetricsPrintColumns: PrintableTableColumn<ClientUsageMetricResult>[] = useMemo(() => [
    {
      key: 'service_name',
      header: t('billing.columns.service', { defaultValue: 'Service' }),
      render: (row) => row.service_name
    },
    {
      key: 'unit_of_measure',
      header: t('billing.usageMetrics.columns.unitOfMeasure', { defaultValue: 'Unit of measure' }),
      render: (row) => row.unit_of_measure || t('billing.columns.notAvailable', { defaultValue: 'N/A' })
    },
    {
      key: 'total_quantity',
      header: t('billing.usageMetrics.columns.quantity', { defaultValue: 'Quantity' }),
      render: (row) => row.total_quantity.toFixed(2)
    }
  ], [t]);

  // Oldest-first, so a printed row sits under the bar it came from.
  const bucketHistoryPrintRows: BucketHistoryPrintRow[] = useMemo(
    () =>
      bucketUsageHistory.flatMap((service) =>
        historyInChartOrder(service.history).map((period) => ({
          key: `${service.service_id}-${period.period_start}-${period.period_end}`,
          serviceName: service.service_name,
          periodStart: period.period_start,
          periodEnd: period.period_end,
          hoursUsed: period.hours_used,
          hoursTotal: period.hours_total,
          percentageUsed: period.percentage_used
        }))
      ),
    [bucketUsageHistory]
  );

  const bucketHistoryPrintColumns: PrintableTableColumn<BucketHistoryPrintRow>[] = useMemo(() => [
    {
      key: 'serviceName',
      header: t('billing.columns.service', { defaultValue: 'Service' }),
      render: (row) => row.serviceName
    },
    {
      key: 'periodStart',
      header: t('billing.usageMetrics.history.columns.periodStart', { defaultValue: 'Period start' }),
      render: (row) => printDate(row.periodStart)
    },
    {
      key: 'periodEnd',
      header: t('billing.usageMetrics.history.columns.periodEnd', { defaultValue: 'Period end' }),
      render: (row) => printDate(row.periodEnd)
    },
    {
      key: 'hoursUsed',
      header: t('billing.usageMetrics.history.columns.hoursUsed', { defaultValue: 'Hours used' }),
      render: (row) => row.hoursUsed.toFixed(2)
    },
    {
      key: 'hoursTotal',
      header: t('billing.usageMetrics.history.columns.hoursTotal', { defaultValue: 'Hours total' }),
      render: (row) => row.hoursTotal.toFixed(2)
    },
    {
      key: 'percentageUsed',
      header: t('billing.usageMetrics.history.columns.percentUsed', { defaultValue: '% used' }),
      render: (row) => String(Math.round(row.percentageUsed))
    }
  ], [printDate, t]);

  // Memoize the date filter card to prevent unnecessary re-renders
  const dateFilterCard = useMemo(() => (
    <Card id="usage-date-filter-card" className="mb-block">
      <CardHeader>
        <CardTitle className="text-lg font-medium">{t('billing.filters.dateRange', { defaultValue: 'Date range' })}</CardTitle>
      </CardHeader>
      <CardContent>
        <div className="flex flex-wrap gap-field">
          <div className="flex flex-col">
            <label htmlFor="usage-start-date" className="text-sm font-medium text-gray-500 mb-label">
              {t('billing.filters.startDate', { defaultValue: 'Start date' })}
            </label>
            <DatePicker
              id="usage-start-date"
              label={t('billing.filters.startDate', { defaultValue: 'Start date' })}
              placeholder={t('billing.filters.startDate', { defaultValue: 'Start date' })}
              clearable
              className="w-full"
              value={dateFromString(dateRange.startDate)}
              onChange={(date) =>
                handleDateRangeChange(
                  { target: { value: dateToString(date) } } as React.ChangeEvent<HTMLInputElement>,
                  'startDate'
                )
              }
            />
          </div>
          <div className="flex flex-col">
            <label htmlFor="usage-end-date" className="text-sm font-medium text-gray-500 mb-label">
              {t('billing.filters.endDate', { defaultValue: 'End date' })}
            </label>
            <DatePicker
              id="usage-end-date"
              label={t('billing.filters.endDate', { defaultValue: 'End date' })}
              placeholder={t('billing.filters.endDate', { defaultValue: 'End date' })}
              clearable
              className="w-full"
              value={dateFromString(dateRange.endDate)}
              onChange={(date) =>
                handleDateRangeChange(
                  { target: { value: dateToString(date) } } as React.ChangeEvent<HTMLInputElement>,
                  'endDate'
                )
              }
            />
          </div>
          <div className="flex items-end gap-toolbar">
            <Button
              id="apply-usage-filter-button"
              variant="outline"
              className="mb-0"
            >
              {t('billing.filters.apply', { defaultValue: 'Apply filter' })}
            </Button>
            <Button
              id="export-usage-metrics-csv-button"
              variant="outline"
              className="mb-0"
              disabled={
                isExportBlocked ||
                (usageMetrics.length === 0 && bucketHistoryPrintRows.length === 0)
              }
              onClick={handleExportCsv}
            >
              <Download className="h-4 w-4 mr-toolbar" />
              {t('billing.export.csv', { defaultValue: 'Export CSV' })}
            </Button>
            <PrintButton
              id="print-usage-metrics-button"
              variant="outline"
              className="mb-0"
              disabled={isExportBlocked}
            />
          </div>
        </div>
      </CardContent>
    </Card>
  ), [
    bucketHistoryPrintRows.length,
    dateRange,
    handleDateRangeChange,
    handleExportCsv,
    isExportBlocked,
    t,
    usageMetrics.length
  ]);

  return (
    <div id="usage-metrics-content" className="space-y-block">
      {/* Bucket Usage History Section */}
      {bucketUsageHistory.length > 0 && (
        <div>
          <div className="flex items-center mb-head">
            <Clock className="h-5 w-5 text-blue-600 mr-toolbar" />
            <h3 className="text-lg font-medium">{t('billing.usageMetrics.bucketHistoryTitle', { defaultValue: 'Bucket hours usage history' })}</h3>
          </div>
          {isBucketHistoryLoading ? (
            <div className="grid gap-block md:grid-cols-2">
              {[...Array(2)].map((_, i) => (
                <Skeleton key={i} className="h-64 w-full" />
              ))}
            </div>
          ) : (
            <div className="grid gap-block md:grid-cols-2">
              {bucketUsageHistory.map((service) => (
                <BucketUsageHistoryChart
                  key={service.service_id}
                  serviceName={service.service_name}
                  historyData={service.history}
                />
              ))}
            </div>
          )}
        </div>
      )}

      {/* Usage Metrics Table Section */}
      <div>
        <div className="flex items-center mb-head">
          <BarChart className="h-5 w-5 text-blue-600 mr-toolbar" />
          <h3 className="text-lg font-medium">{t('billing.usageMetrics.title', { defaultValue: 'Usage metrics' })}</h3>
        </div>
        {dateFilterCard}

        {isUsageMetricsLoading ? (
          <div id="usage-metrics-loading-skeleton" className="space-y-block">
            <Skeleton className="h-control w-full" />
            {[...Array(5)].map((_, i) => (
              <Skeleton key={i} className="h-16 w-full" />
            ))}
          </div>
        ) : usageMetrics.length === 0 ? (
          <Card id="usage-metrics-empty-state" className="p-card">
            <div className="flex items-center justify-center py-empty">
              <div className="text-center">
                <BarChart className="mx-auto h-12 w-12 text-gray-400" />
                <h3 className="mt-2 text-lg font-medium text-gray-900">{t('billing.usageMetrics.empty.title', { defaultValue: 'No usage metrics available' })}</h3>
                <p className="mt-title text-sm text-gray-500">
                  {t('billing.usageMetrics.empty.description', { defaultValue: 'There are no usage metrics recorded for the selected date range.' })}
                </p>
              </div>
            </div>
          </Card>
        ) : (
          <div id="usage-metrics-table-container">
            <DataTable
              id="client-portal-usage-metrics-table"
              data={usageMetrics}
              columns={usageMetricsColumns}
              pagination={true}
              pageSize={pageSize}
              currentPage={currentPage}
              onPageChange={setCurrentPage}
            />
          </div>
        )}
      </div>

      {/* Print view: both tables as text, with the bars flattened into rows a
          printer can actually reproduce. */}
      <div className="app-print-root app-print-only">
        <PrintableDetailHeader
          title={t('billing.usageMetrics.title', { defaultValue: 'Usage metrics' })}
          fields={[
            { label: t('billing.export.client', { defaultValue: 'Client' }), value: clientName },
            { label: t('billing.export.dateRange', { defaultValue: 'Date range' }), value: rangeLabel }
          ]}
        />
        <PrintableTable
          title={t('billing.usageMetrics.title', { defaultValue: 'Usage metrics' })}
          rows={usageMetrics}
          columns={usageMetricsPrintColumns}
          getRowKey={(row) => row.service_id}
          emptyMessage={t('billing.usageMetrics.empty.title', { defaultValue: 'No usage metrics available' })}
        />
        {bucketHistoryPrintRows.length > 0 && (
          <PrintableTable
            title={t('billing.usageMetrics.bucketHistoryTitle', { defaultValue: 'Bucket hours usage history' })}
            rows={bucketHistoryPrintRows}
            columns={bucketHistoryPrintColumns}
            getRowKey={(row) => row.key}
          />
        )}
      </div>
    </div>
  );
});

// Add display name for debugging
UsageMetricsTab.displayName = 'UsageMetricsTab';

export default UsageMetricsTab;
