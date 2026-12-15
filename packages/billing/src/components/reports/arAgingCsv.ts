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

/** Cents as a plain decimal string: a spreadsheet reads 1234.56, not "$1,234.56". */
function amount(cents: number): string {
  return (cents / 100).toFixed(2);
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

  return {
    filename: csvFilename(['ar-aging', asOf]),
    sections: sections.map((section) => ({
      title: labels.sectionTitle(section.currencyCode),
      headers,
      rows: [
        ...section.clients.map((client) => [
          client.clientName,
          section.currencyCode,
          amount(client.buckets.current),
          amount(client.buckets.d1To30),
          amount(client.buckets.d31To60),
          amount(client.buckets.d61To90),
          amount(client.buckets.d90Plus),
          amount(client.total),
          client.invoiceCount,
        ]),
        [
          labels.totalsRow,
          section.currencyCode,
          amount(section.totals.current),
          amount(section.totals.d1To30),
          amount(section.totals.d31To60),
          amount(section.totals.d61To90),
          amount(section.totals.d90Plus),
          amount(section.total),
          section.invoiceCount,
        ],
      ],
    })),
  };
}
