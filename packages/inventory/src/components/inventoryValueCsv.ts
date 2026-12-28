import { minorUnitsToPlainDecimalText } from '@alga-psa/core/formatters';
import { csvFilename, type CsvDocument } from '@alga-psa/ui/lib/csv';
import type { InventoryValueDetailReport } from '../actions/inventoryReportingActions';
import { UNASSIGNED_LOCATION_ID } from '../lib/stockLocationDisplay';

/**
 * The inventory value report as CSV: one row per product × location, then one
 * totals row per currency.
 *
 * Pure, and built on the shared report CSV document, whose escaper stops a
 * product name beginning with `=`, `+`, `-` or `@` from executing when the
 * export is opened in a spreadsheet.
 */

export interface InventoryValueCsvLabels {
  product: string;
  sku: string;
  location: string;
  serialized: string;
  quantity: string;
  unitCost: string;
  value: string;
  currency: string;
  totalsRow: string;
  yes: string;
  no: string;
  /** Shown for a serialized row, whose units each carry their own cost. */
  perUnit: string;
  /**
   * Label for stock filed at no location. The row's `location_name` is the
   * internal `unassigned` token there, which is not a word the reader of an
   * export should ever be shown.
   */
  unassignedLocation: string;
}

const amount = (value: number, currency: string) => minorUnitsToPlainDecimalText(value, 'en-US', currency);

export function buildInventoryValueCsv(
  report: InventoryValueDetailReport,
  labels: InventoryValueCsvLabels,
): CsvDocument {
  return {
    filename: csvFilename(['inventory-value']),
    sections: [
      {
        headers: [
          labels.product,
          labels.sku,
          labels.location,
          labels.serialized,
          labels.quantity,
          labels.unitCost,
          labels.value,
          labels.currency,
        ],
        numericColumns: [6],
        rows: [
          ...report.rows.map((row) => [
            row.service_name ?? row.service_id,
            row.sku ?? '',
            row.location_id === UNASSIGNED_LOCATION_ID ? labels.unassignedLocation : row.location_name,
            row.is_serialized ? labels.yes : labels.no,
            row.quantity,
            row.unit_cost === null ? labels.perUnit : amount(row.unit_cost, row.currency_code),
            amount(row.value_cents, row.currency_code),
            row.currency_code,
          ]),
          // One totals row per currency, never one total across them.
          ...report.totals.map((total) => [
            labels.totalsRow,
            '',
            '',
            '',
            total.quantity,
            '',
            amount(total.value_cents, total.currency_code),
            total.currency_code,
          ]),
        ],
      },
    ],
  };
}
