import { unparseCSV } from '@alga-psa/core/csvParser';

/** Preserve signed decimals in the accounting format's declared numeric columns. */
export function serializeAccountingCsv(rows: object[], fields: string[], numericFields: string[]): string {
  return unparseCSV(rows, fields, numericFields);
}
