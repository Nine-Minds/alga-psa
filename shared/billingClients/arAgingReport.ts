/**
 * The AR aging report's pure core: the five buckets, what counts as a
 * receivable, and the per-currency sectioning — no database, no imports.
 *
 * It lives apart from `billingProfileAr.ts` because the AR aging *screen* is a
 * `'use client'` component and needs the bucket order to render its columns.
 * `billingProfileAr.ts` imports `@alga-psa/db` for the statement builder, so a
 * value import from it drags knex — and `fs`, `module`, `node:stream`,
 * `node:async_hooks` — into the browser bundle, which Next does not polyfill:
 * "Module not found: Can't resolve 'fs'" on every /msp page, not just this one.
 * Same reason `lib/stockLocationDisplay.ts` exists beside the inventory report.
 *
 * `DAY_MS` and the cents coercion are repeated here rather than imported from
 * the sibling: a single import is all it takes to put the database back in the
 * browser bundle, so this module keeps its own and stays import-free. The guard
 * test next to it asserts exactly that.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

const toNumber = (value: unknown): number => {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
};

/**
 * Statuses that mean "this invoice is not a receivable any more".
 *
 * Voiding an invoice sets `status = 'cancelled'` and leaves `finalized_at` and
 * `total_amount` alone (invoiceVoidCore), while the credit reversal zeroes
 * `credit_applied` and a void is refused outright once any payment exists. So a
 * voided invoice has a full gross balance by the total − credit − payments
 * formula, and an aging report that selects on the formula alone bills the
 * customer, in print, for money the business already agreed it does not owe.
 * `void`/`voided`/`canceled` are matched too, case-insensitively, the same way
 * the previous-period reader spells this rule.
 */
export const AR_NON_RECEIVABLE_STATUSES = ['cancelled', 'canceled', 'void', 'voided'] as const;

/** True when a stored invoice status means the invoice is no longer owed. */
export const isArNonReceivableStatus = (status: string | null | undefined): boolean =>
  typeof status === 'string' &&
  (AR_NON_RECEIVABLE_STATUSES as readonly string[]).includes(status.trim().toLowerCase());

/**
 * True when an invoice is marked paid. That settles it even with no payment
 * row: the inbound webhook actions set the status and record nothing else.
 */
export const isArPaidStatus = (status: string | null | undefined): boolean =>
  typeof status === 'string' && status.trim().toLowerCase() === 'paid';

/**
 * The five buckets a collections-grade aging report needs. The four-bucket ager
 * in `billingProfileAr.ts` stays as it is: the client command centre's AR card
 * is a summary beside a balance, while a receivables report is read down a
 * column against a statement, and 61–90 is the column a collector acts on
 * first.
 *
 * Both agers share one definition of what is owed (total − credit − payments,
 * voided invoices excluded, undated invoices current), so a client that appears
 * on both surfaces cannot show two different balances.
 */
export type ArAgingBucketKey = 'current' | 'd1To30' | 'd31To60' | 'd61To90' | 'd90Plus';

export const AR_AGING_BUCKET_KEYS: readonly ArAgingBucketKey[] = [
  'current',
  'd1To30',
  'd31To60',
  'd61To90',
  'd90Plus',
];

export type ArAgingBucketTotals = Record<ArAgingBucketKey, number>;

export const emptyArAgingBucketTotals = (): ArAgingBucketTotals => ({
  current: 0,
  d1To30: 0,
  d31To60: 0,
  d61To90: 0,
  d90Plus: 0,
});

/**
 * Epoch millis of the calendar day a due date names, read as UTC midnight.
 *
 * The query converts due timestamps to calendar dates. A bucket boundary must be
 * counted in whole days: parsing "2026-01-01" into the reader's local midnight
 * and then subtracting a UTC instant moves an invoice a bucket either way on a
 * host far enough east or west, which is a difference no one looking at the
 * page could explain.
 */
function dueDayMs(dueDate: string | Date): number {
  if (dueDate instanceof Date) return dueDate.getTime();
  const day = /^\d{4}-\d{2}-\d{2}/.exec(dueDate);
  return day ? Date.parse(`${day[0]}T00:00:00Z`) : new Date(dueDate).getTime();
}

/**
 * Which of the five buckets a balance falls in, as of `asOfMs` (UTC midnight of
 * the as-of day). A balance with no readable due date is current: it has never
 * been asked for by a date, so calling it 90+ days overdue — which is what a
 * NaN comparison does — would be an accusation the ledger does not support.
 * (`invoices.due_date` is NOT NULL today, so that branch is a guard rather
 * than a case the reports hit.)
 */
export function reportAgingBucketFor(
  dueDate: string | Date | null,
  asOfMs: number,
): ArAgingBucketKey {
  if (!dueDate) return 'current';
  const due = dueDayMs(dueDate);
  if (!Number.isFinite(due)) return 'current';
  const pastDue = Math.floor((asOfMs - due) / DAY_MS);
  if (pastDue <= 0) return 'current';
  if (pastDue <= 30) return 'd1To30';
  if (pastDue <= 60) return 'd31To60';
  if (pastDue <= 90) return 'd61To90';
  return 'd90Plus';
}

/** One finalized invoice, as the aging report reads it. Amounts are integer cents. */
export interface ArAgingReportInvoice {
  invoiceId: string;
  invoiceNumber: string | null;
  clientId: string;
  clientName: string | null;
  /** ISO 4217 code; invoices carry their own, and two codes are never added together. */
  currencyCode: string;
  dueDate: string | Date | null;
  totalAmount: number | string | null;
  creditApplied: number | string | null;
  /**
   * Net payments recorded on or before the as-of date, already summed: refunds
   * and reversals are negative rows, so this can be less than the gross taken.
   */
  paidAmount: number | string | null;
}

export interface ArAgingInvoiceRow {
  invoiceId: string;
  invoiceNumber: string | null;
  dueDate: string | null;
  bucket: ArAgingBucketKey;
  balance: number;
}

export interface ArAgingClientRow {
  clientId: string;
  clientName: string;
  currencyCode: string;
  buckets: ArAgingBucketTotals;
  total: number;
  invoiceCount: number;
  invoices: ArAgingInvoiceRow[];
}

export interface ArAgingCurrencySection {
  currencyCode: string;
  clients: ArAgingClientRow[];
  totals: ArAgingBucketTotals;
  total: number;
  invoiceCount: number;
}

/** A due date as the calendar day it is, never shifted by the reader's timezone. */
function dueDay(dueDate: string | Date | null): string | null {
  if (!dueDate) return null;
  if (dueDate instanceof Date) return dueDate.toISOString().slice(0, 10);
  const day = /^\d{4}-\d{2}-\d{2}/.exec(String(dueDate));
  return day ? day[0] : String(dueDate);
}

/**
 * Age outstanding invoices into client × currency rows, one section per
 * currency (F-AR1). Pure, so the bucket boundaries and the as-of date are
 * testable without a database.
 *
 * Currencies are kept apart all the way to the totals row: summing a EUR
 * invoice into a USD column produces a number that is true in no currency, and
 * a collector cannot tell by looking that it happened.
 */
export function buildArAgingSections(
  invoices: readonly ArAgingReportInvoice[],
  asOfMs: number,
): ArAgingCurrencySection[] {
  const byCurrency = new Map<string, Map<string, ArAgingClientRow>>();

  for (const invoice of invoices) {
    const balance =
      toNumber(invoice.totalAmount) - toNumber(invoice.creditApplied) - toNumber(invoice.paidAmount);
    if (balance <= 0) continue;

    const currencyCode = invoice.currencyCode || 'USD';
    let clients = byCurrency.get(currencyCode);
    if (!clients) {
      clients = new Map<string, ArAgingClientRow>();
      byCurrency.set(currencyCode, clients);
    }

    let row = clients.get(invoice.clientId);
    if (!row) {
      row = {
        clientId: invoice.clientId,
        clientName: invoice.clientName || invoice.clientId,
        currencyCode,
        buckets: emptyArAgingBucketTotals(),
        total: 0,
        invoiceCount: 0,
        invoices: [],
      };
      clients.set(invoice.clientId, row);
    }

    const bucket = reportAgingBucketFor(invoice.dueDate, asOfMs);
    row.buckets[bucket] += balance;
    row.total += balance;
    row.invoiceCount += 1;
    row.invoices.push({
      invoiceId: invoice.invoiceId,
      invoiceNumber: invoice.invoiceNumber,
      dueDate: dueDay(invoice.dueDate),
      bucket,
      balance,
    });
  }

  return [...byCurrency.entries()]
    .map(([currencyCode, clients]): ArAgingCurrencySection => {
      const rows = [...clients.values()].sort((left, right) => right.total - left.total);
      const totals = emptyArAgingBucketTotals();
      let total = 0;
      let invoiceCount = 0;
      for (const row of rows) {
        // Oldest first inside a client: the invoice a collector asks about.
        row.invoices.sort((left, right) => (left.dueDate ?? '9999-12-31').localeCompare(right.dueDate ?? '9999-12-31'));
        for (const key of AR_AGING_BUCKET_KEYS) totals[key] += row.buckets[key];
        total += row.total;
        invoiceCount += row.invoiceCount;
      }
      return { currencyCode, clients: rows, totals, total, invoiceCount };
    })
    .sort((left, right) => left.currencyCode.localeCompare(right.currencyCode));
}
