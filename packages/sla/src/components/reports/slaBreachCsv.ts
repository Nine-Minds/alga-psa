import { unparseCSV } from '@alga-psa/core';
import type { SlaBreachRateReport } from '../../actions/slaBreachReportActions';

/**
 * The breach-rate table as CSV: one row per technician or client plus a totals
 * row, response and resolution kept in their own columns with the ticket count
 * each rate was computed over.
 *
 * Pure, and built on `unparseCSV` so a technician or client name starting with
 * `=`, `+`, `-` or `@` cannot execute when the export is opened in a
 * spreadsheet.
 */

export interface SlaBreachCsvLabels {
  dimension: string;
  tickets: string;
  responseMeasured: string;
  responseBreached: string;
  responseRate: string;
  resolutionMeasured: string;
  resolutionBreached: string;
  resolutionRate: string;
  totalsRow: string;
  /** Shown instead of a rate when nothing was measured. */
  notMeasured: string;
  /**
   * Label for the row that has no technician or no client ("Unassigned" / "No
   * client"). The same label the screen shows: using the column heading here
   * instead made the export look as though it carried a second header row.
   */
  unnamedRow: string;
}

const FIELDS = [
  'dimension',
  'tickets',
  'responseMeasured',
  'responseBreached',
  'responseRate',
  'resolutionMeasured',
  'resolutionBreached',
  'resolutionRate',
] as const;

export function buildSlaBreachCsv(report: SlaBreachRateReport, labels: SlaBreachCsvLabels): string {
  const rate = (value: number | null): string => (value === null ? labels.notMeasured : value.toFixed(1));

  const rows: Array<Record<string, string>> = report.rows.map((row) => ({
    dimension: row.dimensionName || labels.unnamedRow,
    tickets: String(row.ticketCount),
    responseMeasured: String(row.response.total),
    responseBreached: String(row.response.breached),
    responseRate: rate(row.response.breachRate),
    resolutionMeasured: String(row.resolution.total),
    resolutionBreached: String(row.resolution.breached),
    resolutionRate: rate(row.resolution.breachRate),
  }));

  rows.push({
    dimension: labels.totalsRow,
    tickets: String(report.totals.ticketCount),
    responseMeasured: String(report.totals.response.total),
    responseBreached: String(report.totals.response.breached),
    responseRate: rate(report.totals.response.breachRate),
    resolutionMeasured: String(report.totals.resolution.total),
    resolutionBreached: String(report.totals.resolution.breached),
    resolutionRate: rate(report.totals.resolution.breachRate),
  });

  // The translated header goes through the escaper as a data row; `unparseCSV`
  // joins its own field names raw and a localized column name may hold a comma.
  const header: Record<string, string> = {};
  for (const field of FIELDS) header[field] = labels[field];
  const csv = unparseCSV([header, ...rows], [...FIELDS]);
  return csv.slice(csv.indexOf('\n') + 1);
}
