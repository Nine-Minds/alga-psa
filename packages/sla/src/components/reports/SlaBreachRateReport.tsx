'use client';

import { Fragment, useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { SlaReportTicketLink } from '../SlaReportTicketLink';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { PrintableTable, type PrintableTableColumn } from '@alga-psa/ui/components/PrintableTable';
import { Skeleton } from '@alga-psa/ui/components/Skeleton';
import ViewSwitcher from '@alga-psa/ui/components/ViewSwitcher';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { useRegisterReportCsv } from '@alga-psa/ui/lib/reportCsv';
import type { HostedReportProps } from '@alga-psa/ui/lib/reportHost';
import { type ReportRangeInput } from '@alga-psa/reporting/actions/reportRange';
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

/** The window when the host passes none — the same default the hub's header opens on. */
const DEFAULT_RANGE_DAYS = 30;

type Translate = (key: string, options?: Record<string, unknown>) => string;

function RateCell({ outcome, t, interactive = false }: { outcome: SlaBreachOutcome; t: Translate; interactive?: boolean }) {
  const { formatNumber } = useFormatters();
  if (outcome.breachRate === null && !(interactive && outcome.links)) {
    return (
      <span className="text-[rgb(var(--color-text-500))]">
        {t('slaBreach.notMeasured', { defaultValue: 'Not measured' })}
      </span>
    );
  }
  const rate = outcome.breachRate === null ? t('slaBreach.notMeasured', { defaultValue: 'Not measured' }) : t('slaBreach.ratePercent', {
    defaultValue: '{{rate}}%',
    rate: formatNumber(outcome.breachRate, { minimumFractionDigits: 1, maximumFractionDigits: 1 }),
  });
  return (
    <span className="tabular-nums">
      {interactive && outcome.links && outcome.breachRate !== null
        ? <SlaReportTicketLink href={outcome.links.measured}>{rate}</SlaReportTicketLink>
        : rate}
      <span className="ml-toolbar text-xs text-[rgb(var(--color-text-500))]">
        {interactive && outcome.links ? (
          <>
            <SlaReportTicketLink href={outcome.links.breached}>
              {t('slaBreach.breachedTickets', { defaultValue: '{{count}} breached', count: outcome.breached })}
            </SlaReportTicketLink>
            {' / '}
            <SlaReportTicketLink href={outcome.links.measured}>
              {t('slaBreach.measuredTickets', { defaultValue: '{{count}} measured', count: outcome.total })}
            </SlaReportTicketLink>
          </>
        ) : t('slaBreach.ofTickets', {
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

  if (error) return <p className="p-tile text-sm text-[rgb(var(--color-destructive))]">{error}</p>;
  if (!result) return <Skeleton className="mx-tile-x my-tile-y h-16" />;
  const rows = result.rows;
  if (rows.length === 0) {
    return (
      <p className="p-tile text-sm text-[rgb(var(--color-text-500))]">
        {t('slaBreach.empty.noBreachedTickets', { defaultValue: 'No breached tickets in this window.' })}
      </p>
    );
  }

  return (
    <>
    {result.truncated && (
      <p className="px-tile-x pt-tile-y text-xs text-[rgb(var(--color-text-500))]" id="sla-breach-drill-truncated">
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
          <th className="px-tile-x py-list-row text-left font-medium text-[rgb(var(--color-text-500))]">
            {t('slaBreach.detail.ticket', { defaultValue: 'Ticket' })}
          </th>
          <th className="px-cell-x py-list-row text-left font-medium text-[rgb(var(--color-text-500))]">
            {t('slaBreach.detail.client', { defaultValue: 'Client' })}
          </th>
          <th className="px-cell-x py-list-row text-left font-medium text-[rgb(var(--color-text-500))]">
            {t('slaBreach.detail.priority', { defaultValue: 'Priority' })}
          </th>
          <th className="px-cell-x py-list-row text-left font-medium text-[rgb(var(--color-text-500))]">
            {t('slaBreach.detail.breached', { defaultValue: 'Breached' })}
          </th>
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => (
          <tr key={row.ticketId}>
            <td className="px-tile-x py-list-row">
              <Link
                id={`sla-breach-ticket-${row.ticketId}`}
                href={`/msp/tickets/${row.ticketId}`}
                className="text-[rgb(var(--color-primary-600))] hover:underline"
              >
                {row.ticketNumber || row.ticketId}
              </Link>
              {row.title ? <span className="ml-toolbar text-[rgb(var(--color-text-600))]">{row.title}</span> : null}
            </td>
            <td className="px-cell-x py-list-row text-[rgb(var(--color-text-700))]">{row.clientName ?? ''}</td>
            <td className="px-cell-x py-list-row text-[rgb(var(--color-text-700))]">{row.priorityName ?? ''}</td>
            <td className="px-cell-x py-list-row text-[rgb(var(--color-text-700))]">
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

export default function SlaBreachRateReport({ hostedRange }: HostedReportProps = {}) {
  const { t } = useTranslation('msp/reports');
  const { formatCalendarDate } = useFormatters();
  const [dimension, setDimension] = useState<SlaBreachDimension>('technician');
  const [report, setReport] = useState<SlaBreachRateReportPayload | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [noAccess, setNoAccess] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());

  // The window is the hub's, which also carries the title, Print and Export CSV — so this report draws
  // none of those and no second range control. The bounds are read off as strings so a host handing over
  // a fresh object each render cannot start a refetch loop; with none, the action's own default window
  // applies.
  const hostedFrom = hostedRange?.from;
  const hostedTo = hostedRange?.to;
  const range = useMemo<ReportRangeInput>(
    () => (hostedFrom && hostedTo ? { from: hostedFrom, to: hostedTo } : DEFAULT_RANGE_DAYS),
    [hostedFrom, hostedTo],
  );

  useEffect(() => {
    let cancelled = false;
    setReport(null);
    setError(null);
    setNoAccess(null);
    setExpanded(new Set());
    getSlaBreachRateReport({ dimension, range })
      .then((data) => {
        if (isReportActionError(data)) {
          if (!cancelled) (isActionPermissionError(data) ? setNoAccess : setError)(getErrorMessage(data));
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

  // Hosted, the hub's Export CSV button builds from whatever loaded; standalone there is no button to
  // feed and the hook is a no-op, so the same memo serves both mounts.
  useRegisterReportCsv(
    useMemo(() => (report ? () => buildSlaBreachCsv(report, csvLabels) : null), [csvLabels, report]),
  );

  const printRows = useMemo(() => report?.rows.length ? [
    ...report.rows,
    { ...report.totals, dimensionId: 'total', dimensionName: csvLabels.totalsRow },
  ] : [], [report, csvLabels.totalsRow]);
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
        render: (row) => <RateCell outcome={row.response} t={t} />,
      },
      {
        key: 'resolution',
        header: csvLabels.resolutionRate,
        className: 'text-right',
        render: (row) => <RateCell outcome={row.resolution} t={t} />,
      },
    ],
    [csvLabels, unnamedRow, t],
  );

  const emptyMessage = t('slaBreach.empty.noRows', { defaultValue: 'No SLA outcomes recorded in this window.' });

  // A reader the access rules refuse gets a sentence, not the styling of a fault.
  if (noAccess) {
    return (
      <p id="sla-breach-no-access" className="text-sm text-[rgb(var(--color-text-600))]">
        {noAccess}
      </p>
    );
  }

  return (
    <div className="space-y-block">
      <div className="flex flex-col gap-toolbar md:flex-row md:items-end md:justify-between">
        <p className="max-w-3xl text-sm text-[rgb(var(--color-text-500))]">
          {t('slaBreach.description', {
            defaultValue:
              'Response and resolution breach rates per technician and per client, each against the tickets whose clock actually ran.',
          })}
        </p>
        {/* Which roster the rates are cut by: the report's own control, not a window, so it sits in the
            pane rather than competing with the hub's header. */}
        <ViewSwitcher
          currentView={dimension}
          onChange={setDimension}
          options={[
            {
              value: 'technician',
              label: t('slaBreach.columns.technician', { defaultValue: 'Technician' }),
              id: 'sla-breach-dimension-technician',
            },
            {
              value: 'client',
              label: t('slaBreach.columns.client', { defaultValue: 'Client' }),
              id: 'sla-breach-dimension-client',
            },
          ]}
        />
      </div>

      {error ? (
        <p id="sla-breach-error" className="text-sm text-[rgb(var(--color-destructive))]">
          {error}
        </p>
      ) : !report ? (
        <Skeleton className="h-72" />
      ) : (
        <div className="overflow-x-auto rounded-md border border-[rgb(var(--color-border-200))]">
          <table id="sla-breach-table" className="min-w-full divide-y divide-[rgb(var(--color-border-200))] text-sm">
            <thead className="bg-[rgb(var(--color-border-100))]">
              <tr>
                <th className="px-tile-x py-list-row text-left font-medium text-[rgb(var(--color-text-600))]">
                  {csvLabels.dimension}
                </th>
                <th className="px-cell-x py-list-row text-right font-medium text-[rgb(var(--color-text-600))]">
                  {csvLabels.tickets}
                </th>
                <th className="px-cell-x py-list-row text-right font-medium text-[rgb(var(--color-text-600))]">
                  {t('slaBreach.columns.responseBreachRate', { defaultValue: 'Response breach rate' })}
                </th>
                <th className="px-cell-x py-list-row text-right font-medium text-[rgb(var(--color-text-600))]">
                  {t('slaBreach.columns.resolutionBreachRate', { defaultValue: 'Resolution breach rate' })}
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[rgb(var(--color-border-200))]">
              {report.rows.length === 0 && (
                <tr>
                  <td colSpan={4} className="px-tile-x py-tile-y text-sm text-[rgb(var(--color-text-500))]">{emptyMessage}</td>
                </tr>
              )}
              {report.rows.map((row) => {
                const key = row.dimensionId ?? 'none';
                const isExpanded = expanded.has(key);
                return (
                  <Fragment key={key}>
                    <tr className="hover:bg-[rgb(var(--color-border-50))]">
                      <td className="px-tile-x py-list-row">
                        <button
                          type="button"
                          id={`sla-breach-row-${key}`}
                          className="flex items-center gap-toolbar text-left"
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
                      <td className="px-cell-x py-list-row text-right tabular-nums text-[rgb(var(--color-text-700))]">
                        <SlaReportTicketLink href={row.href}>{row.ticketCount}</SlaReportTicketLink>
                      </td>
                      <td className="px-cell-x py-list-row text-right text-[rgb(var(--color-text-700))]">
                        <RateCell outcome={row.response} t={t} interactive />
                      </td>
                      <td className="px-cell-x py-list-row text-right text-[rgb(var(--color-text-700))]">
                        <RateCell outcome={row.resolution} t={t} interactive />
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
                <td className="px-tile-x py-list-row font-semibold text-[rgb(var(--color-text-900))]">{csvLabels.totalsRow}</td>
                <td className="px-cell-x py-list-row text-right font-medium tabular-nums text-[rgb(var(--color-text-900))]">
                  <SlaReportTicketLink href={report.totals.href}>{report.totals.ticketCount}</SlaReportTicketLink>
                </td>
                <td className="px-cell-x py-list-row text-right font-medium text-[rgb(var(--color-text-900))]">
                  <RateCell outcome={report.totals.response} t={t} interactive />
                </td>
                <td className="px-cell-x py-list-row text-right font-medium text-[rgb(var(--color-text-900))]">
                  <RateCell outcome={report.totals.resolution} t={t} interactive />
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      )}

      {report ? (
        <div className="app-print-root app-print-only">
          <header className="app-print-detail-header">
            <h1>{t('slaBreach.title', { defaultValue: 'SLA breach rate' })}</h1>
            <p className="app-print-detail-subtitle">
              {report.range
                ? t('reportsPage.dateRange.customRange', {
                    defaultValue: '{{start}} to {{end}}',
                    start: formatCalendarDate(report.range.from),
                    end: formatCalendarDate(report.range.to),
                  })
                : t('reportsPage.dateRange.lastDays', { defaultValue: 'Last {{count}} days', count: report.rangeDays })}
            </p>
          </header>
          <PrintableTable
            title={t('slaBreach.printTable', { defaultValue: 'Breach rate by {{dimension}}', dimension: csvLabels.dimension })}
            rows={printRows}
            columns={printColumns}
            getRowKey={(row) => row.dimensionId ?? 'none'}
            emptyMessage={emptyMessage}
          />
        </div>
      ) : null}
    </div>
  );
}
