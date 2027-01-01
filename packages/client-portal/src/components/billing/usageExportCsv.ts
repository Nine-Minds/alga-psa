// LEVERAGE: pattern csv-export — third copy of the quote/escape + blob/anchor CSV shape after DeferredRevenueReport.tsx and SpendByBillingProfileReport.tsx; a shared @alga-psa/ui csv helper would retire all three.

/**
 * CSV export for the client-portal usage tabs.
 *
 * Each builder takes exactly the rows the tab is rendering — already filtered
 * by the date range and the segment selector — so the file and the screen can
 * never disagree. Nothing here reaches for data the tab did not already show.
 *
 * Numbers are written as plain dot-decimal strings rather than the locale
 * currency the screen renders: a spreadsheet parses `1234.50` as a number and
 * `$1,234.50` as text, and the client's next step with this file is arithmetic.
 * Money goes through core's shared minor-unit helper rather than a local `/100`,
 * so a currency with its own exponent — JPY has none, BHD has three — is not
 * quietly moved by two decimal places on its way into the file.
 */

import { minorUnitsToPlainDecimalText } from '@alga-psa/core/formatters';
import { formatPortalCalendarDate } from './formatPortalCalendarDate';
import type {
  ClientHoursByServiceResult,
  ClientUsageMetricResult,
} from '../../actions/client-portal-actions/client-billing-metrics';
import type {
  PortalSegmentChargeRow,
  PortalSegmentSpendRow,
} from '../../actions/client-portal-actions/client-billing-segments';

type CsvCell = string | number | null | undefined;

export type CsvTranslate = (
  key: string,
  options?: { defaultValue?: string } & Record<string, unknown>,
) => string;

/** One bucket-hours service as the usage tab receives it. */
export interface BucketUsageHistoryService {
  service_id: string;
  /** Empty for a pool with no name and no member service; the tab names it. */
  service_name: string;
  contract_line_name?: string;
  covers_all_services?: boolean;
  history: Array<{
    period_start: string;
    period_end: string;
    percentage_used: number;
    hours_used: number;
    hours_total: number;
  }>;
}

/** A complete decimal literal — the shape every number this module writes takes. */
const PLAIN_DECIMAL = /^-?\d+(?:\.\d+)?$/;

/**
 * Stop a spreadsheet evaluating a cell instead of showing it. Excel and Sheets
 * read a leading `=`, `+`, `@`, tab or CR as the start of a formula, so a
 * service named `=HYPERLINK(...)` would become live content in the client's
 * workbook. The repo-wide answer — core's `unparseCSV`, the ticket and
 * project-task exports, `accountingCsv` — is an apostrophe prefix.
 *
 * A leading `-` is only dangerous as the start of an expression: `-12.50` is a
 * negative number, and prefixing it would turn every credit in this file into
 * text, which is the one thing these exports exist to avoid. So a complete
 * decimal passes through, the same carve-out `accountingCsv` makes for its
 * declared numeric columns.
 */
function neutralizeFormula(text: string): string {
  if (!/^[=+\-@\t\r]/.test(text) || PLAIN_DECIMAL.test(text)) {
    return text;
  }
  return `'${text}`;
}

export function csvField(value: CsvCell): string {
  const text = neutralizeFormula(value === null || value === undefined ? '' : String(value));
  if (/[",\n\r]/.test(text)) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

export function buildCsv(lines: CsvCell[][]): string {
  return lines.map((line) => line.map(csvField).join(',')).join('\n');
}

/**
 * `<tab>-<start>-to-<end>.csv`. The slug stays an ASCII constant rather than a
 * translated label: a filename travels into mail attachments and shared
 * folders, where a pseudo-locale or an accented label is a nuisance.
 */
export function csvFilename(tabSlug: string, startDate?: string, endDate?: string): string {
  const range = startDate && endDate ? `-${startDate}-to-${endDate}` : '';
  return `${tabSlug}${range}.csv`;
}

export function downloadCsv(filename: string, content: string): void {
  const blob = new Blob(['\uFEFF', content], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.setAttribute('download', filename);
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

/**
 * The periods oldest-first, the order `BucketUsageHistoryChart` puts its bars
 * in. The action hands them over newest-first, so without this the exported
 * rows run backwards against the chart they were taken from and the reader
 * cannot line row three up with bar three. Dates are `yyyy-MM-dd`, so a string
 * compare is the same ordering the chart's date compare produces.
 */
export function historyInChartOrder<T extends { period_start: string }>(history: readonly T[]): T[] {
  return [...history].sort((a, b) => a.period_start.localeCompare(b.period_start));
}

export function hoursByServiceCsv(rows: ClientHoursByServiceResult[], t: CsvTranslate): string {
  const notAvailable = t('billing.columns.notAvailable', { defaultValue: 'N/A' });
  return buildCsv([
    [
      t('billing.columns.service', { defaultValue: 'Service' }),
      t('billing.hoursByService.columns.serviceType', { defaultValue: 'Service type' }),
      t('billing.hoursByService.columns.hours', { defaultValue: 'Hours' }),
    ],
    ...rows.map((row) => [
      row.service_name,
      row.service_type_name || notAvailable,
      (row.total_duration / 60).toFixed(2),
    ]),
  ]);
}

export interface UsageMetricsCsvInput {
  usageMetrics: ClientUsageMetricResult[];
  /**
   * The bucket history the tab charts. It is not narrowed by the date filter on
   * screen — the chart always shows the service's own periods — so the export
   * does not narrow it either.
   */
  bucketUsageHistory?: BucketUsageHistoryService[];
}

export function usageMetricsCsv(
  { usageMetrics, bucketUsageHistory = [] }: UsageMetricsCsvInput,
  t: CsvTranslate,
): string {
  const notAvailable = t('billing.columns.notAvailable', { defaultValue: 'N/A' });
  const lines: CsvCell[][] = [
    [t('billing.usageMetrics.title', { defaultValue: 'Usage metrics' })],
    [
      t('billing.columns.service', { defaultValue: 'Service' }),
      t('billing.usageMetrics.columns.unitOfMeasure', { defaultValue: 'Unit of measure' }),
      t('billing.usageMetrics.columns.quantity', { defaultValue: 'Quantity' }),
    ],
    ...usageMetrics.map((row) => [
      row.service_name,
      row.unit_of_measure || notAvailable,
      row.total_quantity.toFixed(2),
    ]),
  ];

  // Period columns stay ISO: this is the machine-readable half of the feature,
  // and a spreadsheet reads `2026-01-31` as a date where a prose month does not.
  const historyRows = bucketUsageHistory.flatMap((service) =>
    historyInChartOrder(service.history).map((period) => [
      service.service_name,
      period.period_start,
      period.period_end,
      period.hours_used.toFixed(2),
      period.hours_total.toFixed(2),
      String(Math.round(period.percentage_used)),
    ]),
  );

  if (historyRows.length > 0) {
    lines.push([]);
    lines.push([t('billing.usageMetrics.bucketHistoryTitle', { defaultValue: 'Bucket hours usage history' })]);
    lines.push([
      t('billing.columns.service', { defaultValue: 'Service' }),
      t('billing.usageMetrics.history.columns.periodStart', { defaultValue: 'Period start' }),
      t('billing.usageMetrics.history.columns.periodEnd', { defaultValue: 'Period end' }),
      t('billing.usageMetrics.history.columns.hoursUsed', { defaultValue: 'Hours used' }),
      t('billing.usageMetrics.history.columns.hoursTotal', { defaultValue: 'Hours total' }),
      t('billing.usageMetrics.history.columns.percentUsed', { defaultValue: '% used' }),
    ]);
    lines.push(...historyRows);
  }

  return buildCsv(lines);
}

export interface SegmentsCsvInput {
  /** The rows the list is showing — one per segment, or one when a segment is selected. */
  rows: PortalSegmentSpendRow[];
  organizationTotal: number;
  /** The currency the screen formatted these amounts in — never a guess. */
  currencyCode: string;
  /** Charges behind the open drill-down; absent when no segment is selected. */
  charges?: PortalSegmentChargeRow[];
}

export function segmentsCsv(
  { rows, organizationTotal, currencyCode, charges = [] }: SegmentsCsvInput,
  t: CsvTranslate,
): string {
  // The amounts arrive in minor units, the same figures the screen hands to
  // `formatCurrency`; this writes them as the currency's own major-unit decimal.
  const amount = (minorUnits: number) => minorUnitsToPlainDecimalText(minorUnits, 'en-US', currencyCode);

  const lines: CsvCell[][] = [
    [
      t('billing.segments.columns.segment', { defaultValue: 'Segment' }),
      t('billing.segments.columns.total', { defaultValue: 'Total' }),
      t('billing.segments.columns.share', { defaultValue: 'Share %' }),
      t('billing.segments.columns.currency', { defaultValue: 'Currency' }),
    ],
    ...rows.map((row) => [
      row.name,
      amount(row.total),
      organizationTotal > 0 ? String(Math.round((row.total / organizationTotal) * 100)) : '',
      currencyCode,
    ]),
  ];

  if (charges.length > 0) {
    lines.push([]);
    lines.push([t('billing.segments.chargesTitle', { defaultValue: 'Charges in this segment' })]);
    lines.push([
      t('billing.segments.columns.description', { defaultValue: 'Description' }),
      t('billing.segments.columns.invoiceNumber', { defaultValue: 'Invoice number' }),
      t('billing.segments.columns.invoiceDate', { defaultValue: 'Invoice date' }),
      t('billing.segments.columns.amount', { defaultValue: 'Amount' }),
    ]);
    lines.push(
      ...charges.map((charge) => [
        charge.description ?? '',
        charge.invoiceNumber ?? '',
        charge.invoiceDate ? formatPortalCalendarDate(charge.invoiceDate, 'iso') : '',
        amount(charge.netAmount),
      ]),
    );
  }

  return buildCsv(lines);
}
