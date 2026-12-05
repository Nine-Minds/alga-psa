import { unparseCSV } from '@alga-psa/core';
import type { ArAgingCurrencySection } from '@alga-psa/shared/billingClients/billingProfileAr';

/**
 * The AR aging report as CSV: one row per client × currency plus a totals row
 * per currency, in the order the screen shows them.
 *
 * Pure, and built on `unparseCSV`, which is also what neutralises a client name
 * beginning with `=`, `+`, `-` or `@` — a receivables export is opened in a
 * spreadsheet by definition, and a client-supplied name is the one cell in it
 * an attacker controls.
 */

export interface ArAgingCsvLabels {
  client: string;
  currency: string;
  current: string;
  d1To30: string;
  d31To60: string;
  d61To90: string;
  d90Plus: string;
  total: string;
  invoices: string;
  totalsRow: string;
}

const FIELDS = [
  'client',
  'currency',
  'current',
  'd1To30',
  'd31To60',
  'd61To90',
  'd90Plus',
  'total',
  'invoices',
] as const;

/** Cents as a plain decimal string: a spreadsheet reads 1234.56, not "$1,234.56". */
function amount(cents: number): string {
  return (cents / 100).toFixed(2);
}

export function buildArAgingCsv(
  sections: readonly ArAgingCurrencySection[],
  labels: ArAgingCsvLabels,
): string {
  const rows: Array<Record<string, string>> = [];

  for (const section of sections) {
    for (const client of section.clients) {
      rows.push({
        client: client.clientName,
        currency: section.currencyCode,
        current: amount(client.buckets.current),
        d1To30: amount(client.buckets.d1To30),
        d31To60: amount(client.buckets.d31To60),
        d61To90: amount(client.buckets.d61To90),
        d90Plus: amount(client.buckets.d90Plus),
        total: amount(client.total),
        invoices: String(client.invoiceCount),
      });
    }
    rows.push({
      client: labels.totalsRow,
      currency: section.currencyCode,
      current: amount(section.totals.current),
      d1To30: amount(section.totals.d1To30),
      d31To60: amount(section.totals.d31To60),
      d61To90: amount(section.totals.d61To90),
      d90Plus: amount(section.totals.d90Plus),
      total: amount(section.total),
      invoices: String(section.invoiceCount),
    });
  }

  // The translated header goes through the escaper as a data row — `unparseCSV`
  // joins its own field names raw, and a localized column name may hold a comma.
  const header: Record<string, string> = {};
  for (const field of FIELDS) header[field] = labels[field];
  const csv = unparseCSV([header, ...rows], [...FIELDS]);
  return csv.slice(csv.indexOf('\n') + 1);
}
