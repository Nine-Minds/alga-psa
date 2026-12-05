'use client';

import { useEffect, useMemo, useState } from 'react';
import { getErrorMessage } from '@alga-psa/ui/lib/errorHandling';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { csvFilename, type CsvDocument } from '@alga-psa/ui/lib/csv';
import { PrintableTable, type PrintableTableColumn } from '@alga-psa/ui/components/PrintableTable';
import {
  formatHours,
  isReportActionError,
  LoadingReport,
  MetricCard,
  PrintHeader,
  PrintReportRoot,
  PrintSummary,
} from '../reportPrimitives';
import { useRegisterReportCsv } from '@alga-psa/ui/lib/reportCsv';
import {
  getEmployeeUtilizationReport,
  type EmployeeUtilizationReport,
  type ReportRangeInput,
} from '@alga-psa/reporting/actions/helpdeskReportActions';
import { rangeSubtitle, useFormatDay, type OnWindowLoaded , type FormatDayFn, type TranslateFn } from './reportShared';

export default function EmployeeUtilizationView({ range, onWindowLoaded }: { range: ReportRangeInput; onWindowLoaded?: OnWindowLoaded }) {
  const { t } = useTranslation('msp/reports');
  const formatDay = useFormatDay();
  const [report, setReport] = useState<EmployeeUtilizationReport | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setReport(null);
    setError(null);
    getEmployeeUtilizationReport(range)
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
        console.error('Failed to load employee utilization report:', err);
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
  const noCapacityText = t('reportsPage.empty.noCapacity', { defaultValue: 'n/a — no capacity set' });
  const printTitle = t('reportsPage.reportCatalog.employeeUtilization.title', { defaultValue: 'Employee Utilization' });
  const printSubtitle = rangeSubtitle(report, t, formatDay);
  const formatPercent = (value: number | null) => (value === null ? noCapacityText : `${value}%`);
  const formatCapacity = (value: number | null) => (value === null ? noCapacityText : formatHours(value));
  // A denominator estimated from the weekly override is worth flagging: it
  // assumes every week in the range looks the same.
  const estimatedText = t('reportsPage.table.capacityEstimated', {
    defaultValue: 'Estimated from weekly capacity; no working hours set.',
  });
  const overallUtilization =
    report.summary.overallUtilizationPercent === null
      ? t('reportsPage.empty.notAvailable', { defaultValue: 'n/a' })
      : `${report.summary.overallUtilizationPercent}%`;

  type ByUserRow = (typeof report.byUser)[number];
  const byUserColumns: PrintableTableColumn<ByUserRow>[] = [
    { key: 'name', header: t('reportsPage.table.user', { defaultValue: 'User' }), render: (row) => row.name },
    { key: 'worked', header: t('reportsPage.table.workedHours', { defaultValue: 'Worked hours' }), render: (row) => formatHours(row.workedHours) },
    {
      key: 'capacity',
      header: t('reportsPage.table.capacityHours', { defaultValue: 'Capacity hours' }),
      render: (row) => (row.capacitySource === 'weekly' ? `${formatCapacity(row.capacityHours)} *` : formatCapacity(row.capacityHours)),
    },
    { key: 'utilization', header: t('reportsPage.table.utilization', { defaultValue: 'Utilization' }), render: (row) => formatPercent(row.utilizationPercent) },
  ];

  return (
    <>
      <div className="space-y-4">
      {report.selfOnly ? (
        <p id="reports-self-only" className="rounded-md bg-[rgb(var(--color-border-100))] px-3 py-2 text-xs text-[rgb(var(--color-text-600))]">
          {t('reportsPage.selfOnly', {
            defaultValue: 'Showing your own work only. Seeing the whole team needs permission to read all timesheets.',
          })}
        </p>
      ) : null}
        <div className="grid gap-3 md:grid-cols-5">
          <MetricCard label={t('reportsPage.metrics.activeUsers', { defaultValue: 'Active users' })} value={report.summary.activeUsers} />
          <MetricCard label={t('reportsPage.metrics.workedHours', { defaultValue: 'Worked hours' })} value={formatHours(report.summary.totalWorkedHours)} />
          <MetricCard label={t('reportsPage.metrics.capacityHours', { defaultValue: 'Capacity hours' })} value={formatHours(report.summary.totalCapacityHours)} />
          <MetricCard label={t('reportsPage.metrics.utilization', { defaultValue: 'Utilization' })} value={overallUtilization} />
          <MetricCard label={t('reportsPage.metrics.usersWithoutCapacity', { defaultValue: 'Missing capacity' })} value={report.summary.usersWithoutCapacity} />
        </div>
        <div className="rounded-md border border-[rgb(var(--color-border-200))]">
          <div className="border-b border-[rgb(var(--color-border-200))] p-4">
            <h3 className="text-sm font-semibold text-[rgb(var(--color-text-900))]">
              {t('reportsPage.sections.utilizationByUser', { defaultValue: 'Utilization by user' })}
            </h3>
          </div>
          <div className="overflow-x-auto">
            <table className="min-w-full divide-y divide-[rgb(var(--color-border-200))] text-sm">
              <thead className="bg-[rgb(var(--color-border-100))]">
                <tr>
                  <th className="px-4 py-3 text-left font-medium text-[rgb(var(--color-text-600))]">{t('reportsPage.table.user', { defaultValue: 'User' })}</th>
                  <th className="px-4 py-3 text-right font-medium text-[rgb(var(--color-text-600))]">{t('reportsPage.table.workedHours', { defaultValue: 'Worked hours' })}</th>
                  <th className="px-4 py-3 text-right font-medium text-[rgb(var(--color-text-600))]">{t('reportsPage.table.capacityHours', { defaultValue: 'Capacity hours' })}</th>
                  <th className="px-4 py-3 text-left font-medium text-[rgb(var(--color-text-600))]">{t('reportsPage.table.utilization', { defaultValue: 'Utilization' })}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[rgb(var(--color-border-200))]">
                {report.byUser.length === 0 ? (
                  <tr>
                    <td className="px-4 py-5 text-[rgb(var(--color-text-500))]" colSpan={4}>
                      {emptyText}
                    </td>
                  </tr>
                ) : (
                  report.byUser.map((row) => (
                    <tr key={row.userId}>
                      <td className="px-4 py-3 font-medium text-[rgb(var(--color-text-900))]">{row.name}</td>
                      <td className="px-4 py-3 text-right text-[rgb(var(--color-text-700))]">{formatHours(row.workedHours)}</td>
                      <td className="px-4 py-3 text-right text-[rgb(var(--color-text-700))]">
                        {formatCapacity(row.capacityHours)}
                        {row.capacitySource === 'weekly' ? (
                          <span className="ml-1 text-[rgb(var(--color-text-500))]" title={estimatedText}>
                            *
                          </span>
                        ) : null}
                      </td>
                      <td className="px-4 py-3">
                        {row.utilizationPercent === null ? (
                          <span className="text-[rgb(var(--color-text-500))]">{noCapacityText}</span>
                        ) : (
                          <div className="flex items-center gap-2">
                            <div className="h-2 flex-1 rounded-full bg-[rgb(var(--color-border-200))]">
                              <div
                                className="h-2 rounded-full bg-[rgb(var(--color-primary-500))]"
                                style={{ width: `${Math.min(100, Math.max(4, row.utilizationPercent))}%` }}
                              />
                            </div>
                            <span className="w-12 text-right font-medium text-[rgb(var(--color-text-900))]">{row.utilizationPercent}%</span>
                          </div>
                        )}
                      </td>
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
        <PrintSummary
          metrics={[
            { label: t('reportsPage.metrics.activeUsers', { defaultValue: 'Active users' }), value: report.summary.activeUsers },
            { label: t('reportsPage.metrics.workedHours', { defaultValue: 'Worked hours' }), value: formatHours(report.summary.totalWorkedHours) },
            { label: t('reportsPage.metrics.capacityHours', { defaultValue: 'Capacity hours' }), value: formatHours(report.summary.totalCapacityHours) },
            { label: t('reportsPage.metrics.utilization', { defaultValue: 'Utilization' }), value: overallUtilization },
            { label: t('reportsPage.metrics.usersWithoutCapacity', { defaultValue: 'Missing capacity' }), value: report.summary.usersWithoutCapacity },
          ]}
        />
        <PrintableTable
          title={t('reportsPage.sections.utilizationByUser', { defaultValue: 'Utilization by user' })}
          rows={report.byUser}
          columns={byUserColumns}
          getRowKey={(row) => row.userId}
          emptyMessage={emptyText}
        />
      </PrintReportRoot>
    </>
  );
}

/** Summary plus hours against capacity per person, with the capacity source kept. */
export function buildCsv(report: EmployeeUtilizationReport, t: TranslateFn, formatDay: FormatDayFn): CsvDocument {
  const empty = t('reportsPage.empty.notAvailable', { defaultValue: 'n/a' });
  return {
    filename: csvFilename(['employee-utilization', rangeSubtitle(report, t, formatDay)]),
    sections: [
      {
        title: t('reportsPage.reportCatalog.employeeUtilization.title', { defaultValue: 'Employee Utilization' }),
        headers: [t('reportsPage.table.metric', { defaultValue: 'Metric' }), t('reportsPage.table.value', { defaultValue: 'Value' })],
        rows: [
          [t('reportsPage.metrics.activeUsers', { defaultValue: 'Active users' }), report.summary.activeUsers],
          [t('reportsPage.metrics.workedHours', { defaultValue: 'Worked hours' }), report.summary.totalWorkedHours],
          [t('reportsPage.metrics.capacityHours', { defaultValue: 'Capacity hours' }), report.summary.totalCapacityHours],
          [
            t('reportsPage.metrics.utilization', { defaultValue: 'Utilization' }),
            report.summary.overallUtilizationPercent ?? empty,
          ],
          [
            t('reportsPage.metrics.usersWithoutCapacity', { defaultValue: 'Users without capacity' }),
            report.summary.usersWithoutCapacity,
          ],
        ],
      },
      {
        title: t('reportsPage.sections.utilizationByUser', { defaultValue: 'Utilization by user' }),
        headers: [
          t('reportsPage.table.user', { defaultValue: 'User' }),
          t('reportsPage.table.workedHours', { defaultValue: 'Worked hours' }),
          t('reportsPage.table.billableHours', { defaultValue: 'Billable hours' }),
          t('reportsPage.table.entries', { defaultValue: 'Entries' }),
          t('reportsPage.table.capacityHours', { defaultValue: 'Capacity hours' }),
          t('reportsPage.table.utilization', { defaultValue: 'Utilization' }),
        ],
        rows: report.byUser.map((row) => [
          row.name,
          row.workedHours,
          row.billableHours,
          row.entries,
          row.capacityHours ?? empty,
          row.utilizationPercent ?? empty,
        ]),
      },
    ],
  };
}
