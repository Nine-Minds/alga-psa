import { unparseCSV } from '@alga-psa/core';
import type { InventoryValueDetailReport } from '../actions/inventoryReportingActions';
import { UNASSIGNED_LOCATION_ID } from '../lib/stockLocationDisplay';

/**
 * The inventory value report as CSV: one row per product × location, then one
 * totals row per currency.
 *
 * Pure, and built on `unparseCSV` so a product name beginning with `=`, `+`,
 * `-` or `@` cannot execute when the export is opened in a spreadsheet.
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

const FIELDS = [
  'product',
  'sku',
  'location',
  'serialized',
  'quantity',
  'unitCost',
  'value',
  'currency',
] as const;

const amount = (cents: number): string => (cents / 100).toFixed(2);

export function buildInventoryValueCsv(
  report: InventoryValueDetailReport,
  labels: InventoryValueCsvLabels,
): string {
  const rows: Array<Record<string, string>> = report.rows.map((row) => ({
    product: row.service_name ?? row.service_id,
    sku: row.sku ?? '',
    location: row.location_id === UNASSIGNED_LOCATION_ID ? labels.unassignedLocation : row.location_name,
    serialized: row.is_serialized ? labels.yes : labels.no,
    quantity: String(row.quantity),
    unitCost: row.unit_cost === null ? labels.perUnit : amount(row.unit_cost),
    value: amount(row.value_cents),
    currency: row.currency_code,
  }));

  for (const total of report.totals) {
    rows.push({
      product: labels.totalsRow,
      sku: '',
      location: '',
      serialized: '',
      quantity: String(total.quantity),
      unitCost: '',
      value: amount(total.value_cents),
      currency: total.currency_code,
    });
  }

  // The translated header goes through the escaper as a data row; `unparseCSV`
  // joins its own field names raw and a localized column name may hold a comma.
  const header: Record<string, string> = {};
  for (const field of FIELDS) header[field] = labels[field];
  const csv = unparseCSV([header, ...rows], [...FIELDS]);
  return csv.slice(csv.indexOf('\n') + 1);
}
