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
import { Clock, Download } from 'lucide-react';
import { ColumnDefinition } from '@alga-psa/types';
import type { ClientHoursByServiceResult } from '@alga-psa/client-portal/actions';
import { Skeleton } from '@alga-psa/ui/components/Skeleton';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { csvFilename, downloadCsv, hoursByServiceCsv } from './usageExportCsv';

interface HoursByServiceTabProps {
  hoursByService: ClientHoursByServiceResult[];
  isHoursLoading: boolean;
  dateRange: {
    startDate: string;
    endDate: string;
  };
  handleDateRangeChange: (e: React.ChangeEvent<HTMLInputElement>, field: 'startDate' | 'endDate') => void;
  clientName?: string;
  /** The portal's date presentation, as the segments tab takes it. */
  formatDate?: (value: string) => string;
}

const HoursByServiceTab: React.FC<HoursByServiceTabProps> = React.memo(({
  hoursByService: hoursByServiceResult,
  isHoursLoading,
  dateRange,
  handleDateRangeChange,
  clientName,
  formatDate
}) => {
  const { t } = useTranslation('client-portal');
  // Actions can return error objects, including when a date filter is cleared.
  const hoursByService = useMemo(() => Array.isArray(hoursByServiceResult) ? hoursByServiceResult : [], [hoursByServiceResult]);
  // State for pagination
  const [currentPage, setCurrentPage] = useState(1);
  const pageSize = 10;

  const printTitle = t('billing.hoursByService.title', { defaultValue: 'Hours by service' });
  // A printed page is read, not parsed: the header carries the dates the way
  // the rest of the portal writes them. The CSV keeps ISO for the spreadsheet.
  const rangeLabel = t('billing.export.rangeValue', {
    start: formatDate ? formatDate(dateRange.startDate) : dateRange.startDate,
    end: formatDate ? formatDate(dateRange.endDate) : dateRange.endDate,
    defaultValue: '{{start}} to {{end}}'
  });

  // While a new range is in flight the rows in memory still belong to the old
  // one, and the table is a skeleton. The filename and the printed header both
  // state the live range as fact, so export has to wait for the rows that range
  // actually describes. The print region is only ever revealed through the
  // PrintButton — print.css keeps `.app-print-only` hidden until the print hook
  // marks the DOM — so disabling it closes that surface too.
  const isExportBlocked = isHoursLoading;

  // Export every filtered row, not just the page on screen: the pagination is a
  // reading aid, the filter is the selection.
  const handleExportCsv = useCallback(() => {
    downloadCsv(
      csvFilename('hours-by-service', dateRange.startDate, dateRange.endDate),
      hoursByServiceCsv(hoursByService, t)
    );
  }, [hoursByService, dateRange, t]);

  // Memoize columns to prevent unnecessary re-creation
  const hoursColumns: ColumnDefinition<ClientHoursByServiceResult>[] = useMemo(() => [
    {
      title: t('billing.columns.service', { defaultValue: 'Service' }),
      dataIndex: 'service_name',
      kind: 'name',
    },
    {
      title: t('billing.hoursByService.columns.serviceType', { defaultValue: 'Service type' }),
      dataIndex: 'service_type_name',
      kind: 'text',
      keep: 2,
      render: (value: string | null) => value || t('billing.columns.notAvailable', { defaultValue: 'N/A' })
    },
    {
      title: t('billing.hoursByService.columns.hours', { defaultValue: 'Hours' }),
      dataIndex: 'total_duration',
      kind: 'number',
      keep: 1,
      render: (value: number) => (value / 60).toFixed(2)
    }
  ], [t]);

  const printColumns: PrintableTableColumn<ClientHoursByServiceResult>[] = useMemo(() => [
    {
      key: 'service_name',
      header: t('billing.columns.service', { defaultValue: 'Service' }),
      render: (row) => row.service_name
    },
    {
      key: 'service_type_name',
      header: t('billing.hoursByService.columns.serviceType', { defaultValue: 'Service type' }),
      render: (row) => row.service_type_name || t('billing.columns.notAvailable', { defaultValue: 'N/A' })
    },
    {
      key: 'total_duration',
      header: t('billing.hoursByService.columns.hours', { defaultValue: 'Hours' }),
      render: (row) => (row.total_duration / 60).toFixed(2)
    }
  ], [t]);

  // Memoize the date filter card to prevent unnecessary re-renders
  const dateFilterCard = useMemo(() => (
    <Card id="hours-date-filter-card" className="mb-block">
      <CardHeader>
        <CardTitle className="text-lg font-medium">{t('billing.filters.dateRange', { defaultValue: 'Date range' })}</CardTitle>
      </CardHeader>
      <CardContent>
        <div className="flex flex-wrap gap-field">
          <div className="flex flex-col">
            <label htmlFor="hours-start-date" className="text-sm font-medium text-gray-500 mb-label">
              {t('billing.filters.startDate', { defaultValue: 'Start date' })}
            </label>
            <DatePicker
              id="hours-start-date"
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
            <label htmlFor="hours-end-date" className="text-sm font-medium text-gray-500 mb-label">
              {t('billing.filters.endDate', { defaultValue: 'End date' })}
            </label>
            <DatePicker
              id="hours-end-date"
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
              id="apply-date-filter-button"
              variant="outline"
              className="mb-0"
            >
              {t('billing.filters.apply', { defaultValue: 'Apply filter' })}
            </Button>
            <Button
              id="export-hours-csv-button"
              variant="outline"
              className="mb-0"
              disabled={isExportBlocked || hoursByService.length === 0}
              onClick={handleExportCsv}
            >
              <Download className="h-4 w-4 mr-2" />
              {t('billing.export.csv', { defaultValue: 'Export CSV' })}
            </Button>
            <PrintButton
              id="print-hours-button"
              variant="outline"
              className="mb-0"
              disabled={isExportBlocked}
            />
          </div>
        </div>
      </CardContent>
    </Card>
  ), [dateRange, handleDateRangeChange, handleExportCsv, hoursByService.length, isExportBlocked, t]);

  return (
    <div id="hours-service-content" className="py-4">
      {dateFilterCard}
      
      {isHoursLoading ? (
        <div id="hours-loading-skeleton" className="space-y-block">
          <Skeleton className="h-control w-full" />
          {[...Array(5)].map((_, i) => (
            <Skeleton key={i} className="h-16 w-full" />
          ))}
        </div>
      ) : hoursByService.length === 0 ? (
        <Card id="hours-empty-state" className="p-card">
          <div className="flex items-center justify-center py-empty">
            <div className="text-center">
              <Clock className="mx-auto h-12 w-12 text-gray-400" />
              <h3 className="mt-2 text-lg font-medium text-gray-900">{t('billing.hoursByService.empty.title', { defaultValue: 'No hours data available' })}</h3>
              <p className="mt-title text-sm text-gray-500">
                {t('billing.hoursByService.empty.description', { defaultValue: 'There are no billable hours recorded for the selected date range.' })}
              </p>
            </div>
          </div>
        </Card>
      ) : (
        <div id="hours-table-container">
          <DataTable
            id="client-portal-hours-by-service-table"
            data={hoursByService}
            columns={hoursColumns}
            pagination={true}
            pageSize={pageSize}
            currentPage={currentPage}
            onPageChange={setCurrentPage}
          />
        </div>
      )}

      {/* Print view: the whole filtered set with a header the page itself has
          no room for, and none of the portal chrome. */}
      <div className="app-print-root app-print-only">
        <PrintableDetailHeader
          title={printTitle}
          fields={[
            { label: t('billing.export.client', { defaultValue: 'Client' }), value: clientName },
            { label: t('billing.export.dateRange', { defaultValue: 'Date range' }), value: rangeLabel }
          ]}
        />
        <PrintableTable
          rows={hoursByService}
          columns={printColumns}
          getRowKey={(row) => row.service_id}
          emptyMessage={t('billing.hoursByService.empty.title', { defaultValue: 'No hours data available' })}
        />
      </div>
    </div>
  );
});

// Add display name for debugging
HoursByServiceTab.displayName = 'HoursByServiceTab';

export default HoursByServiceTab;
