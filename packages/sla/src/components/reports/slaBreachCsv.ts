import { csvFilename, type CsvDocument } from '@alga-psa/ui/lib/csv';
import type { SlaBreachRateReport } from '../../actions/slaBreachReportActions';

/**
 * The breach-rate table as CSV: one row per technician or client plus a totals
 * row, response and resolution kept in their own columns with the ticket count
 * each rate was computed over.
 *
 * Pure, and built on the shared report CSV document, whose escaper stops a
 * technician or client name starting with `=`, `+`, `-` or `@` from executing
 * when the export is opened in a spreadsheet.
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

export function buildSlaBreachCsv(report: SlaBreachRateReport, labels: SlaBreachCsvLabels): CsvDocument {
  const rate = (value: number | null): string => (value === null ? labels.notMeasured : value.toFixed(1));
  const row = (name: string, counts: SlaBreachRateReport['totals']) => [
    name,
    counts.ticketCount,
    counts.response.total,
    counts.response.breached,
    rate(counts.response.breachRate),
    counts.resolution.total,
    counts.resolution.breached,
    rate(counts.resolution.breachRate),
  ];

  return {
    // The window is named by the hub in the file it saves; the dimension is what distinguishes one
    // export of this report from another.
    filename: csvFilename(['sla-breach', report.dimension]),
    sections: [
      {
        headers: [
          labels.dimension,
          labels.tickets,
          labels.responseMeasured,
          labels.responseBreached,
          labels.responseRate,
          labels.resolutionMeasured,
          labels.resolutionBreached,
          labels.resolutionRate,
        ],
        rows: [
          ...report.rows.map((entry) => row(entry.dimensionName || labels.unnamedRow, entry)),
          row(labels.totalsRow, report.totals),
        ],
      },
    ],
  };
}
