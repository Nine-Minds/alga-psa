'use client';

import { useCallback } from 'react';
import { useFormatters } from '@alga-psa/ui/lib/i18n/client';
import { formatLocalYMD } from '@alga-psa/ui/components/DateRangePicker';
import { resolveReportRange } from '@alga-psa/reporting/actions/reportRange';
import { formatHours, ReportTicketLink } from '../reportPrimitives';
import type { ReportBucket, ReportRangeEcho } from '@alga-psa/reporting/actions/helpdeskReportActions';
import type { ReportRangeInput } from '@alga-psa/reporting/actions/reportRange';
import type { ReportRosterScope } from '@alga-psa/reporting/catalog';

/**
 * The pieces every hub report module shares: the window subtitle, the bar-chart primitives, and the
 * registration hook that hands the hub a CSV of what is on screen.
 */

export type TranslateFn = (key: string, options?: Record<string, unknown>) => string;
export type FormatDayFn = (day: string) => string;


/**
 * Label a window: a rolling preset, or a custom span with its bounds formatted
 * for the viewer's locale. Pass the window the server echoed whenever there is
 * one, because that is the window the numbers were filtered by.
 */
export function rangeSubtitle(window: ReportRangeEcho, t: TranslateFn, formatDay: FormatDayFn): string {
  return window.range
    ? t('reportsPage.dateRange.customRange', {
        defaultValue: '{{start}} to {{end}}',
        start: formatDay(window.range.from),
        end: formatDay(window.range.to),
      })
    : t('reportsPage.dateRange.lastDays', { defaultValue: 'Last {{count}} days', count: window.rangeDays });
}

/**
 * The same window as a filename part, in calendar days rather than prose.
 *
 * A downloaded file is named once and read anywhere — in a folder, in an email, by someone whose
 * language is not the exporter's — so the window goes in as the dates themselves, not as the sentence
 * the header shows. Slugging the translated label instead gave `…-ltimos-30-d-as.csv`.
 */
export function rangeFilenamePart(window: ReportRangeEcho): string {
  return window.range ? `${window.range.from}-to-${window.range.to}` : `last-${window.rangeDays}d`;
}

/** Locale-formatted YYYY-MM-DD calendar days, which never shift by the viewer's timezone. */
export function useFormatDay(): FormatDayFn {
  const { formatCalendarDate } = useFormatters();
  return useCallback((day: string) => formatCalendarDate(day), [formatCalendarDate]);
}

/** A `YYYY-MM` month named in the viewer's language ("November 2026"), for a month-scoped report. */
export function useFormatMonth(): (month: string) => string {
  const { formatCalendarDate } = useFormatters();
  return useCallback(
    (month: string) =>
      /^\d{4}-\d{2}$/.test(month)
        ? formatCalendarDate(`${month}-01`, { year: 'numeric', month: 'long' })
        : month,
    [formatCalendarDate],
  );
}

/**
 * The hub's window as the calendar days a report's own filters speak in.
 *
 * The reports that also have a screen of their own take `from`/`to` strings, not the hub's preset-or-span
 * union, so the preset is resolved here — once — into the window it stands for: the last N days ending
 * today, inclusive.
 */
export function hostedWindow(
  range: ReportRangeInput | undefined,
  today: Date = new Date(),
): { from: string; to: string } {
  const window = resolveReportRange(range);
  if (window.range) return window.range;
  const end = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  const start = new Date(end);
  start.setDate(start.getDate() - (window.rangeDays - 1));
  return { from: formatLocalYMD(start), to: formatLocalYMD(end) };
}

/** Tells the page which window a report really covered once it has loaded. */
export type OnWindowLoaded = (window: ReportRangeEcho) => void;

/**
 * Whose work a `roster-or-self` report covered, said out loud whenever that is not everyone.
 *
 * The summary above this line is computed over exactly the rows the viewer was allowed to read, so an
 * unmarked pane would present one manager's team throughput — or one technician's own hours — as the
 * whole company's. The sentence names the rule, not a permission the reader cannot grant themselves:
 * seeing someone else's time is what `time_sheet:approve` governs, and the same approver is limited to
 * the people they manage until `time_sheet:read_all` widens it.
 */
export function RosterScopeNote({ scope, t }: { scope: ReportRosterScope; t: TranslateFn }) {
  if (scope === 'all') return null;
  return (
    <p
      id="reports-roster-scope"
      className="rounded-md bg-[rgb(var(--color-border-100))] px-3 py-2 text-xs text-[rgb(var(--color-text-600))]"
    >
      {scope === 'self'
        ? t('reportsPage.rosterScope.self', {
            defaultValue:
              "Showing your own work only. Seeing other people's hours needs timesheet approval permission.",
          })
        : t('msp/reports:reportsPage.rosterScope.managed', {
            defaultValue: 'Showing your own work and the people you manage, not everyone.',
          })}
    </p>
  );
}

export function formatDurationMinutes(value: number | null, emptyText: string): string {
  if (value === null) return emptyText;
  if (value < 1) return '<1m';
  if (value < 60) return `${Math.round(value)}m`;
  const hours = Math.floor(value / 60);
  const minutes = Math.round(value % 60);
  return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
}

export function BucketList({ title, buckets, emptyText }: { title: string; buckets: ReportBucket[]; emptyText: string }) {
  const max = Math.max(...buckets.map((bucket) => bucket.count), 1);

  return (
    <div className="rounded-md border border-[rgb(var(--color-border-200))] p-4">
      <h3 className="text-sm font-semibold text-[rgb(var(--color-text-900))]">{title}</h3>
      <div className="mt-3 space-y-3">
        {buckets.length === 0 ? (
          <p className="text-sm text-[rgb(var(--color-text-500))]">{emptyText}</p>
        ) : (
          buckets.map((bucket, index) => (
            <div key={bucket.href ?? `${bucket.label}-${index}`}>
              {bucket.href && bucket.count > 0 ? (
                <ReportTicketLink href={bucket.href} className="mb-1 flex items-center justify-between gap-3 text-sm">
                  <span className="truncate">{bucket.label}</span>
                  <span className="font-medium">{bucket.count}</span>
                </ReportTicketLink>
              ) : (
                <div className="mb-1 flex items-center justify-between gap-3 text-sm">
                  <span className="truncate text-[rgb(var(--color-text-700))]">{bucket.label}</span>
                  <span className="font-medium text-[rgb(var(--color-text-900))]">{bucket.count}</span>
                </div>
              )}
              <div className="h-2 rounded-full bg-[rgb(var(--color-border-200))]">
                <div
                  className="h-2 rounded-full bg-[rgb(var(--color-primary-500))]"
                  style={{ width: `${bucket.count > 0 ? Math.max(6, (bucket.count / max) * 100) : 0}%` }}
                />
              </div>
            </div>
          ))
        )}
      </div>
    </div>
  );
}

export function PrintBarChart({
  title,
  buckets,
  valueLabel,
  emptyText,
}: {
  title: string;
  buckets: ReportBucket[];
  valueLabel?: string;
  emptyText: string;
}) {
  const max = Math.max(...buckets.map((bucket) => bucket.count), 1);
  return (
    <section className="app-print-table-section" style={{ marginTop: '10pt' }}>
      <header className="app-print-table-header">
        <h2>{title}</h2>
      </header>
      <table className="app-print-table" style={{ tableLayout: 'fixed' }}>
        <tbody>
          {buckets.length === 0 ? (
            <tr>
              <td colSpan={3} className="app-print-table-empty">
                {emptyText}
              </td>
            </tr>
          ) : (
            buckets.map((bucket) => {
              const pct = Math.max(2, (bucket.count / max) * 100);
              return (
                <tr key={bucket.label}>
                  <td style={{ width: '32%' }}>{bucket.label}</td>
                  <td style={{ width: '52%' }}>
                    <svg
                      width="100%"
                      height="10"
                      viewBox="0 0 100 10"
                      preserveAspectRatio="none"
                      style={{ display: 'block' }}
                    >
                      <rect x="0" y="0" width="100" height="10" fill="#e5e7eb" />
                      <rect x="0" y="0" width={pct} height="10" fill="#2563eb" />
                    </svg>
                  </td>
                  <td style={{ width: '16%', textAlign: 'right', whiteSpace: 'nowrap' }}>
                    {valueLabel ? `${bucket.count} ${valueLabel}` : bucket.count}
                  </td>
                </tr>
              );
            })
          )}
        </tbody>
      </table>
    </section>
  );
}
export function formatHoursDuration(value: number | null, emptyText: string): string {
  if (value === null) return emptyText;
  return formatHours(Math.round(value * 10) / 10);
}
