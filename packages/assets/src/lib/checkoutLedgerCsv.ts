import type { CsvDocument } from '@alga-psa/ui/lib/csv';
import type { CheckoutAcceptanceState, CheckoutHolderKind, CheckoutItemKind, CheckoutSource, CheckoutState } from '@alga-psa/types';
import type { CheckoutLedgerExportRow } from './checkoutLedger';

/** Translated words the CSV needs. The screen passes its own translations; the builder never invents text. */
export interface CheckoutLedgerCsvLabels {
  headers: {
    item: string;
    itemKind: string;
    quantity: string;
    holder: string;
    holderKind: string;
    client: string;
    checkedOut: string;
    checkedOutBy: string;
    due: string;
    checkedIn: string;
    status: string;
    acceptance: string;
    source: string;
    note: string;
  };
  itemKind: (kind: CheckoutItemKind) => string;
  holderKind: (kind: CheckoutHolderKind) => string;
  status: (state: CheckoutState, isOverdue: boolean, checkedIn: boolean) => string;
  acceptance: (state: CheckoutAcceptanceState) => string;
  source: (source: CheckoutSource) => string;
}

const pad = (value: number) => String(value).padStart(2, '0');

/** `YYYY-MM-DD` of an instant (UTC), so the file reads the same on every machine. */
export function csvDate(iso: string | null | undefined): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
}

/** A calendar-date deadline (exactly UTC midnight) is a bare date; a timed deadline adds `HH:mm UTC`. */
export function csvDue(iso: string | null | undefined): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const day = csvDate(iso);
  const dateOnly = date.getUTCHours() === 0 && date.getUTCMinutes() === 0 && date.getUTCSeconds() === 0 && date.getUTCMilliseconds() === 0;
  return dateOnly ? day : `${day} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())} UTC`;
}

/** The stable download name: `checkouts-YYYY-MM-DD` (the `.csv` suffix is added by `downloadCsv`). */
export function checkoutLedgerCsvFilename(now: Date = new Date()): string {
  return `checkouts-${csvDate(now.toISOString())}`;
}

/**
 * The ledger as a CSV document: a human-readable header row, display names and formatted dates. There is no
 * `*_id` column and the export rows carry no identifiers, so no UUID can reach the file.
 */
export function buildCheckoutLedgerCsv(
  rows: readonly CheckoutLedgerExportRow[],
  labels: CheckoutLedgerCsvLabels,
  now: Date = new Date(),
): CsvDocument {
  const h = labels.headers;
  return {
    filename: checkoutLedgerCsvFilename(now),
    sections: [
      {
        headers: [
          h.item, h.itemKind, h.quantity, h.holder, h.holderKind, h.client, h.checkedOut, h.checkedOutBy,
          h.due, h.checkedIn, h.status, h.acceptance, h.source, h.note,
        ],
        rows: rows.map((row) => [
          row.item_name ?? '',
          labels.itemKind(row.item_kind),
          row.quantity,
          row.holder_name ?? '',
          labels.holderKind(row.holder_kind),
          row.client_name ?? '',
          csvDate(row.checked_out_at),
          row.checked_out_by_name ?? '',
          csvDue(row.expected_checkin_at),
          csvDate(row.checked_in_at),
          labels.status(row.state, row.is_overdue, Boolean(row.checked_in_at)),
          labels.acceptance(row.acceptance_state),
          labels.source(row.source),
          row.checkout_note ?? '',
        ]),
      },
    ],
  };
}
