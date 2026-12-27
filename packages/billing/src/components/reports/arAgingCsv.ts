import { minorUnitsToPlainDecimalText } from '@alga-psa/core/formatters';
import { csvFilename, type CsvDocument } from '@alga-psa/ui/lib/csv';
import type { ArAgingCurrencySection } from '@alga-psa/shared/billingClients/arAgingReport';

/**
 * The AR aging report as CSV: a section per currency, each one a row per client
 * then that currency's totals row — the order the screen shows them in, and
 * never a figure from one currency added to another.
 *
 * Pure, and built on the shared report CSV document, whose escaper neutralises a
 * client name beginning with `=`, `+`, `-` or `@`: a receivables export is opened
 * in a spreadsheet by definition, and a client-supplied name is the one cell in
 * it an attacker controls.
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
  /** Section heading, e.g. "AR aging (USD)". */
  sectionTitle: (currencyCode: string) => string;
}

export function buildArAgingCsv(
  sections: readonly ArAgingCurrencySection[],
  asOf: string,
  labels: ArAgingCsvLabels,
): CsvDocument {
  const headers = [
    labels.client,
    labels.currency,
    labels.current,
    labels.d1To30,
    labels.d31To60,
    labels.d61To90,
    labels.d90Plus,
    labels.total,
    labels.invoices,
  ];

  const row = (
    name: string,
    currency: string,
    buckets: ArAgingCurrencySection['totals'],
    total: number,
    count: number,
  ) => [
    name,
    currency,
    ...[buckets.current, buckets.d1To30, buckets.d31To60, buckets.d61To90, buckets.d90Plus, total]
      .map(value => minorUnitsToPlainDecimalText(value, 'en-US', currency)),
    count,
  ];

  return {
    filename: csvFilename(['ar-aging', asOf]),
    sections: sections.map((section) => ({
      title: labels.sectionTitle(section.currencyCode),
      headers,
      numericColumns: [2, 3, 4, 5, 6, 7, 8],
      rows: [
        ...section.clients.map(client =>
          row(client.clientName, section.currencyCode, client.buckets, client.total, client.invoiceCount)),
        row(labels.totalsRow, section.currencyCode, section.totals, section.total, section.invoiceCount),
      ],
    })),
  };
}
