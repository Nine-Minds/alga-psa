'use client';

import { Fragment, useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { ChevronDown, ChevronRight, Download } from 'lucide-react';
import { Button } from '@alga-psa/ui/components/Button';
import { DateRangePicker, formatLocalYMD, type DateRange } from '@alga-psa/ui/components/DateRangePicker';
import { PrintButton } from '@alga-psa/ui/components/PrintButton';
import { PrintableTable, type PrintableTableColumn } from '@alga-psa/ui/components/PrintableTable';
import { Skeleton } from '@alga-psa/ui/components/Skeleton';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  checkReportDateRange,
  REPORT_RANGE_PROBLEMS,
  type ReportRangeInput,
} from '@alga-psa/reporting/actions/reportRange';
import {
  getSlaBreachedTickets,
  getSlaBreachRateReport,
  type SlaBreachDimension,
  type SlaBreachedTickets,
  type SlaBreachOutcome,
  type SlaBreachRateReport as SlaBreachRateReportPayload,
} from '../../actions/slaBreachReportActions';
import { buildSlaBreachCsv, type SlaBreachCsvLabels } from './slaBreachCsv';

/**
 * SLA breach rate by technician and by client.
 *
 * Response and resolution sit in their own columns with the ticket count each
 * was measured over, because a single "breach rate" hides which clock was
 * missed — and that is the only part a manager can do something about.
 */

const isReportActionError = (value: unknown) =>
  isActionMessageError(value) || isActionPermissionError(value);

type Translate = (key: string, options?: Record<string, unknown>) => string;

function RateCell({ outcome, t }: { outcome: SlaBreachOutcome; t: Translate }) {
  if (outcome.breachRate === null) {
    return (
      <span className="text-[rgb(var(--color-text-500))]">
        {t('slaBreach.notMeasured', { defaultValue: 'Not measured' })}
      </span>
    );
  }
  return (
    <span className="tabular-nums">
      {t('slaBreach.ratePercent', { defaultValue: '{{rate}}%', rate: outcome.breachRate.toFixed(1) })}
      <span className="ml-1 text-xs text-[rgb(var(--color-text-500))]">
        {t('slaBreach.ofTickets', {
          defaultValue: '({{breached}} of {{total}})',
          breached: outcome.breached,
          total: outcome.total,
        })}
      </span>
    </span>
  );
}

function BreachDrill({
  dimension,
  dimensionId,
  range,
  t,
}: {
  dimension: SlaBreachDimension;
  dimensionId: string | null;
  range: ReportRangeInput;
  t: Translate;
}) {
  const [result, setResult] = useState<SlaBreachedTickets | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setResult(null);
    setError(null);
    getSlaBreachedTickets({ dimension, dimensionId, range })
      .then((data) => {
        if (isReportActionError(data)) {
          if (!cancelled) setError(getErrorMessage(data));
          return;
        }
        if (!cancelled) setResult(data as SlaBreachedTickets);
      })
      .catch((err) => {
        console.error('Failed to load breached tickets:', err);
        if (!cancelled) setError(t('slaBreach.errors.drill', { defaultValue: 'Failed to load the breached tickets.' }));
      });
    return () => {
      cancelled = true;
    };
  }, [dimension, dimensionId, range, t]);

  if (error) return <p className="px-4 py-3 text-sm text-[rgb(var(--color-destructive))]">{error}</p>;
  if (!result) return <Skeleton className="m-3 h-16" />;
  const rows = result.rows;
  if (rows.length === 0) {
    return (
      <p className="px-4 py-3 text-sm text-[rgb(var(--color-text-500))]">
        {t('slaBreach.empty.noBreachedTickets', { defaultValue: 'No breached tickets in this window.' })}
      </p>
    );
  }

  return (
    <>
    {result.truncated && (
      <p className="px-4 pt-3 text-xs text-[rgb(var(--color-text-500))]" id="sla-breach-drill-truncated">
        {t('slaBreach.detail.truncatedNotice', {
          defaultValue:
            'Showing the {{count}} most recent breaches — the ticket count beside the rate still covers the whole window. Narrow the date range to see them all.',
          count: rows.length,
        })}
      </p>
    )}
    <table className="min-w-full text-sm">
      <thead>
        <tr>
          <th className="px-4 py-2 text-left font-medium text-[rgb(var(--color-text-500))]">
            {t('slaBreach.detail.ticket', { defaultValue: 'Ticket' })}
          </th>
          <th className="px-3 py-2 text-left font-medium text-[rgb(var(--color-text-500))]">
            {t('slaBreach.detail.client', { defaultValue: 'Client' })}
          </th>
          <th className="px-3 py-2 text-left font-medium text-[rgb(var(--color-text-500))]">
            {t('slaBreach.detail.priority', { defaultValue: 'Priority' })}
          </th>
          <th className="px-3 py-2 text-left font-medium text-[rgb(var(--color-text-500))]">
            {t('slaBreach.detail.breached', { defaultValue: 'Breached' })}
          </th>
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => (
          <tr key={row.ticketId}>
            <td className="px-4 py-2">
              <Link
                id={`sla-breach-ticket-${row.ticketId}`}
                href={`/msp/tickets/${row.ticketId}`}
                className="text-[rgb(var(--color-primary-600))] hover:underline"
              >
                {row.ticketNumber || row.ticketId}
              </Link>
              {row.title ? <span className="ml-2 text-[rgb(var(--color-text-600))]">{row.title}</span> : null}
            </td>
            <td className="px-3 py-2 text-[rgb(var(--color-text-700))]">{row.clientName ?? ''}</td>
            <td className="px-3 py-2 text-[rgb(var(--color-text-700))]">{row.priorityName ?? ''}</td>
            <td className="px-3 py-2 text-[rgb(var(--color-text-700))]">
              {[
                row.responseBreached ? t('slaBreach.columns.response', { defaultValue: 'Response' }) : null,
                row.resolutionBreached ? t('slaBreach.columns.resolution', { defaultValue: 'Resolution' }) : null,
              ]
                .filter(Boolean)
                .join(' · ')}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
    </>
  );
}

export default function SlaBreachRateReport() {
  const { t } = useTranslation('msp/reports');
  const [dimension, setDimension] = useState<SlaBreachDimension>('technician');
  const [rangeDays, setRangeDays] = useState<number>(30);
  const [customRange, setCustomRange] = useState<DateRange>({ from: undefined, to: undefined });
  const [today] = useState(() => new Date());
  const [report, setReport] = useState<SlaBreachRateReportPayload | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());

  // Half a span filters nothing, and a span the report cannot cover is shown as
  // a problem rather than quietly swapped for the preset.
  const customPick = useMemo(() => {
    if (!(customRange.from && customRange.to)) return null;
    const picked = { from: formatLocalYMD(customRange.from), to: formatLocalYMD(customRange.to) };
    return { range: picked, problem: checkReportDateRange(picked, formatLocalYMD(today)) };
  }, [customRange, today]);
  const customProblem = customPick?.problem ? REPORT_RANGE_PROBLEMS[customPick.problem] : null;

  const range = useMemo<ReportRangeInput>(
    () => (customPick && !customPick.problem ? customPick.range : rangeDays),
    [customPick, rangeDays],
  );

  useEffect(() => {
    let cancelled = false;
    setReport(null);
    setError(null);
    setExpanded(new Set());
    getSlaBreachRateReport({ dimension, range })
      .then((data) => {
        if (isReportActionError(data)) {
          if (!cancelled) setError(getErrorMessage(data));
          return;
        }
        if (!cancelled) setReport(data as SlaBreachRateReportPayload);
      })
      .catch((err) => {
        console.error('Failed to load SLA breach rate report:', err);
        if (!cancelled) setError(t('slaBreach.errors.load', { defaultValue: 'Failed to load the SLA breach report.' }));
      });
    return () => {
      cancelled = true;
    };
  }, [dimension, range, t]);

  const toggle = useCallback((key: string) => {
    setExpanded((previous) => {
      const next = new Set(previous);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  const unnamedRow = t(
    dimension === 'technician' ? 'slaBreach.unassigned' : 'slaBreach.noClient',
    { defaultValue: dimension === 'technician' ? 'Unassigned' : 'No client' },
  );

  const csvLabels: SlaBreachCsvLabels = useMemo(
    () => ({
      dimension:
        dimension === 'technician'
          ? t('slaBreach.columns.technician', { defaultValue: 'Technician' })
          : t('slaBreach.columns.client', { defaultValue: 'Client' }),
      tickets: t('slaBreach.columns.tickets', { defaultValue: 'Tickets' }),
      responseMeasured: t('slaBreach.csv.responseMeasured', { defaultValue: 'Response measured' }),
      responseBreached: t('slaBreach.csv.responseBreached', { defaultValue: 'Response breached' }),
      responseRate: t('slaBreach.csv.responseRate', { defaultValue: 'Response breach %' }),
      resolutionMeasured: t('slaBreach.csv.resolutionMeasured', { defaultValue: 'Resolution measured' }),
      resolutionBreached: t('slaBreach.csv.resolutionBreached', { defaultValue: 'Resolution breached' }),
      resolutionRate: t('slaBreach.csv.resolutionRate', { defaultValue: 'Resolution breach %' }),
      totalsRow: t('slaBreach.csv.totalsRow', { defaultValue: 'Total' }),
      notMeasured: t('slaBreach.notMeasured', { defaultValue: 'Not measured' }),
      unnamedRow,
    }),
    [dimension, t, unnamedRow],
  );

  const handleCsvDownload = useCallback(() => {
    if (!report) return;
    const csv = buildSlaBreachCsv(report, csvLabels);
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.setAttribute('download', `sla-breach-${report.dimension}.csv`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  }, [csvLabels, report]);

  const printRows = useMemo(() => (report ? report.rows : []), [report]);
  const printColumns: PrintableTableColumn<SlaBreachRateReportPayload['rows'][number]>[] = useMemo(
    () => [
      {
        key: 'dimension',
        header: csvLabels.dimension,
        render: (row) => row.dimensionName || unnamedRow,
      },
      { key: 'tickets', header: csvLabels.tickets, className: 'text-right', render: (row) => row.ticketCount },
      {
        key: 'response',
        header: csvLabels.responseRate,
        className: 'text-right',
        render: (row) =>
          row.response.breachRate === null
            ? csvLabels.notMeasured
            : `${row.response.breachRate.toFixed(1)}% (${row.response.breached}/${row.response.total})`,
      },
      {
        key: 'resolution',
        header: csvLabels.resolutionRate,
        className: 'text-right',
        render: (row) =>
          row.resolution.breachRate === null
            ? csvLabels.notMeasured
            : `${row.resolution.breachRate.toFixed(1)}% (${row.resolution.breached}/${row.resolution.total})`,
      },
    ],
    [csvLabels, unnamedRow],
  );

  const emptyMessage = t('slaBreach.empty.noRows', { defaultValue: 'No SLA outcomes recorded in this window.' });

  return (
    <div className="space-y-4">
      <div className="flex flex-col gap-3 md:flex-row md:items-end md:justify-between">
        <div>
          <h2 className="text-lg font-semibold text-[rgb(var(--color-text-900))]">
            {t('slaBreach.title', { defaultValue: 'SLA breach rate' })}
          </h2>
          <p className="mt-1 text-sm text-[rgb(var(--color-text-500))]">
            {t('slaBreach.description', {
              defaultValue:
                'Response and resolution breach rates per technician and per client, each against the tickets whose clock actually ran.',
            })}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            id="sla-breach-dimension-technician"
            size="sm"
            variant={dimension === 'technician' ? 'default' : 'outline'}
            onClick={() => setDimension('technician')}
          >
            {t('slaBreach.columns.technician', { defaultValue: 'Technician' })}
          </Button>
          <Button
            id="sla-breach-dimension-client"
            size="sm"
            variant={dimension === 'client' ? 'default' : 'outline'}
            onClick={() => setDimension('client')}
          >
            {t('slaBreach.columns.client', { defaultValue: 'Client' })}
          </Button>
          {[7, 30, 90].map((days) => (
            <Button
              key={days}
              id={`sla-breach-range-${days}`}
              size="sm"
              variant={typeof range === 'number' && rangeDays === days ? 'default' : 'outline'}
              onClick={() => {
                setRangeDays(days);
                setCustomRange({ from: undefined, to: undefined });
              }}
            >
              {t('slaBreach.rangeDays', { defaultValue: '{{count}}d', count: days })}
            </Button>
          ))}
          <DateRangePicker
            id="sla-breach-custom-range"
            value={customRange}
            onChange={setCustomRange}
            containerClassName=""
            datePickerClassName="min-w-[150px]"
            constrainOrder
            maxDate={today}
          />
          <Button id="sla-breach-csv" size="sm" variant="outline" onClick={handleCsvDownload} disabled={!report}>
            <Download className="mr-2 h-4 w-4" />
            {t('slaBreach.actions.csv', { defaultValue: 'Download CSV' })}
          </Button>
          <PrintButton id="sla-breach-print" size="sm" variant="outline" />
        </div>
      </div>

      {customProblem ? (
        <p id="sla-breach-custom-range-error" role="alert" className="text-xs text-[rgb(var(--color-destructive))]">
          {t(customProblem.key, { defaultValue: customProblem.template, ...customProblem.params })}
        </p>
      ) : null}

      {error ? (
        <p id="sla-breach-error" className="text-sm text-[rgb(var(--color-destructive))]">
          {error}
        </p>
      ) : !report ? (
        <Skeleton className="h-72" />
      ) : report.rows.length === 0 ? (
        <p className="rounded-md border border-[rgb(var(--color-border-200))] px-4 py-6 text-sm text-[rgb(var(--color-text-500))]">
          {emptyMessage}
        </p>
      ) : (
        <div className="overflow-x-auto rounded-md border border-[rgb(var(--color-border-200))]">
          <table id="sla-breach-table" className="min-w-full divide-y divide-[rgb(var(--color-border-200))] text-sm">
            <thead className="bg-[rgb(var(--color-border-100))]">
              <tr>
                <th className="px-4 py-3 text-left font-medium text-[rgb(var(--color-text-600))]">
                  {csvLabels.dimension}
                </th>
                <th className="px-3 py-3 text-right font-medium text-[rgb(var(--color-text-600))]">
                  {csvLabels.tickets}
                </th>
                <th className="px-3 py-3 text-right font-medium text-[rgb(var(--color-text-600))]">
                  {t('slaBreach.columns.responseBreachRate', { defaultValue: 'Response breach rate' })}
                </th>
                <th className="px-3 py-3 text-right font-medium text-[rgb(var(--color-text-600))]">
                  {t('slaBreach.columns.resolutionBreachRate', { defaultValue: 'Resolution breach rate' })}
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[rgb(var(--color-border-200))]">
              {report.rows.map((row) => {
                const key = row.dimensionId ?? 'none';
                const isExpanded = expanded.has(key);
                return (
                  <Fragment key={key}>
                    <tr className="hover:bg-[rgb(var(--color-border-50))]">
                      <td className="px-4 py-3">
                        <button
                          type="button"
                          id={`sla-breach-row-${key}`}
                          className="flex items-center gap-2 text-left"
                          aria-expanded={isExpanded}
                          onClick={() => toggle(key)}
                        >
                          {isExpanded ? (
                            <ChevronDown className="h-4 w-4 shrink-0 text-[rgb(var(--color-text-500))]" />
                          ) : (
                            <ChevronRight className="h-4 w-4 shrink-0 text-[rgb(var(--color-text-500))]" />
                          )}
                          <span className="font-medium text-[rgb(var(--color-text-900))]">
                            {row.dimensionName || unnamedRow}
                          </span>
                        </button>
                      </td>
                      <td className="px-3 py-3 text-right tabular-nums text-[rgb(var(--color-text-700))]">
                        {row.ticketCount}
                      </td>
                      <td className="px-3 py-3 text-right text-[rgb(var(--color-text-700))]">
                        <RateCell outcome={row.response} t={t} />
                      </td>
                      <td className="px-3 py-3 text-right text-[rgb(var(--color-text-700))]">
                        <RateCell outcome={row.resolution} t={t} />
                      </td>
                    </tr>
                    {isExpanded ? (
                      <tr>
                        <td colSpan={4} className="border-t border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-border-50))] p-0">
                          <BreachDrill dimension={dimension} dimensionId={row.dimensionId} range={range} t={t} />
                        </td>
                      </tr>
                    ) : null}
                  </Fragment>
                );
              })}
              <tr className="bg-[rgb(var(--color-border-100))]">
                <td className="px-4 py-3 font-semibold text-[rgb(var(--color-text-900))]">{csvLabels.totalsRow}</td>
                <td className="px-3 py-3 text-right font-medium tabular-nums text-[rgb(var(--color-text-900))]">
                  {report.totals.ticketCount}
                </td>
                <td className="px-3 py-3 text-right font-medium text-[rgb(var(--color-text-900))]">
                  <RateCell outcome={report.totals.response} t={t} />
                </td>
                <td className="px-3 py-3 text-right font-medium text-[rgb(var(--color-text-900))]">
                  <RateCell outcome={report.totals.resolution} t={t} />
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      )}

      <div className="app-print-root app-print-only">
        <header className="app-print-detail-header">
          <h1>{t('slaBreach.title', { defaultValue: 'SLA breach rate' })}</h1>
          <p className="app-print-detail-subtitle">{csvLabels.dimension}</p>
        </header>
        {report ? (
          <PrintableTable
            title={t('slaBreach.printTable', { defaultValue: 'Breach rate by {{dimension}}', dimension: csvLabels.dimension })}
            rows={printRows}
            columns={printColumns}
            getRowKey={(row) => row.dimensionId ?? 'none'}
            emptyMessage={emptyMessage}
          />
        ) : null}
      </div>
    </div>
  );
}
