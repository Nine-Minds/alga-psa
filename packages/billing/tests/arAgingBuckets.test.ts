import { describe, expect, it } from 'vitest';
import {
  buildArAgingSections,
  isArNonReceivableStatus,
  reportAgingBucketFor,
  type ArAgingReportInvoice,
} from '@alga-psa/shared/billingClients/billingProfileAr';

/**
 * The five-bucket ager the AR aging report runs on.
 *
 * The boundaries are the whole point: a collector chases the 61–90 column
 * first, and an invoice that lands one column to the left because the date
 * arithmetic drifted is one nobody calls about. These cases pin both sides of
 * every boundary, the as-of date, and the rule that two currencies are never
 * added together.
 */

const DAY = 86_400_000;
const AS_OF = Date.UTC(2026, 5, 30); // 2026-06-30, UTC midnight
const day = (offsetDays: number): string => new Date(AS_OF - offsetDays * DAY).toISOString().slice(0, 10);

const invoice = (
  overrides: Partial<ArAgingReportInvoice> & { invoiceId: string },
): ArAgingReportInvoice => ({
  invoiceNumber: overrides.invoiceId,
  clientId: 'client-1',
  clientName: 'Client One',
  currencyCode: 'USD',
  dueDate: null,
  totalAmount: 1000,
  creditApplied: 0,
  paidAmount: 0,
  ...overrides,
});

describe('reportAgingBucketFor', () => {
  it('puts each side of every boundary in the right bucket', () => {
    expect(reportAgingBucketFor(day(-1), AS_OF)).toBe('current'); // due tomorrow
    expect(reportAgingBucketFor(day(0), AS_OF)).toBe('current'); // due today
    expect(reportAgingBucketFor(day(1), AS_OF)).toBe('d1To30');
    expect(reportAgingBucketFor(day(30), AS_OF)).toBe('d1To30');
    expect(reportAgingBucketFor(day(31), AS_OF)).toBe('d31To60');
    expect(reportAgingBucketFor(day(60), AS_OF)).toBe('d31To60');
    expect(reportAgingBucketFor(day(61), AS_OF)).toBe('d61To90');
    expect(reportAgingBucketFor(day(90), AS_OF)).toBe('d61To90');
    expect(reportAgingBucketFor(day(91), AS_OF)).toBe('d90Plus');
    expect(reportAgingBucketFor(day(400), AS_OF)).toBe('d90Plus');
  });

  it('treats an invoice with no due date as current, not as 90+ days overdue', () => {
    expect(reportAgingBucketFor(null, AS_OF)).toBe('current');
    expect(reportAgingBucketFor('not-a-date', AS_OF)).toBe('current');
  });

  it('reads a calendar day as that day, whatever the host timezone is', () => {
    // A DATE column parsed into a local-midnight Date must not drift a bucket.
    expect(reportAgingBucketFor('2026-05-31', AS_OF)).toBe('d1To30');
    expect(reportAgingBucketFor('2026-05-31T00:00:00.000Z', AS_OF)).toBe('d1To30');
  });

  it('moves an invoice to the next bucket when the as-of date moves past the boundary', () => {
    const due = day(30);
    expect(reportAgingBucketFor(due, AS_OF)).toBe('d1To30');
    expect(reportAgingBucketFor(due, AS_OF + DAY)).toBe('d31To60');
  });
});

describe('buildArAgingSections', () => {
  it('sums each client into its own buckets and keeps the parts equal to the whole', () => {
    const sections = buildArAgingSections(
      [
        invoice({ invoiceId: 'i1', dueDate: day(0), totalAmount: 1000 }),
        invoice({ invoiceId: 'i2', dueDate: day(10), totalAmount: 2000 }),
        invoice({ invoiceId: 'i3', dueDate: day(95), totalAmount: 3000 }),
        invoice({ invoiceId: 'i4', dueDate: day(10), totalAmount: 4000, clientId: 'client-2', clientName: 'Client Two' }),
      ],
      AS_OF,
    );

    expect(sections).toHaveLength(1);
    const [usd] = sections;
    expect(usd.currencyCode).toBe('USD');
    expect(usd.total).toBe(10000);
    expect(usd.invoiceCount).toBe(4);
    expect(usd.totals).toEqual({ current: 1000, d1To30: 6000, d31To60: 0, d61To90: 0, d90Plus: 3000 });

    const one = usd.clients.find((row) => row.clientId === 'client-1')!;
    expect(one.total).toBe(6000);
    expect(Object.values(one.buckets).reduce((sum, value) => sum + value, 0)).toBe(one.total);
    // Biggest debtor first; oldest invoice first inside a client.
    expect(usd.clients[0].clientId).toBe('client-1');
    expect(one.invoices[0].invoiceId).toBe('i3');
  });

  it('nets credit and payments, and drops anything no longer owed', () => {
    const sections = buildArAgingSections(
      [
        invoice({ invoiceId: 'partial', dueDate: day(5), totalAmount: 10000, paidAmount: 2500 }),
        invoice({ invoiceId: 'credited', dueDate: day(5), totalAmount: 5000, creditApplied: 5000 }),
        invoice({ invoiceId: 'overpaid', dueDate: day(5), totalAmount: 1000, paidAmount: 1200 }),
      ],
      AS_OF,
    );

    const [usd] = sections;
    expect(usd.invoiceCount).toBe(1);
    expect(usd.total).toBe(7500);
    expect(usd.clients[0].invoices.map((row) => row.invoiceId)).toEqual(['partial']);
  });

  it('never adds one currency to another', () => {
    const sections = buildArAgingSections(
      [
        invoice({ invoiceId: 'usd', dueDate: day(45), totalAmount: 1000, currencyCode: 'USD' }),
        invoice({ invoiceId: 'eur', dueDate: day(45), totalAmount: 2000, currencyCode: 'EUR' }),
      ],
      AS_OF,
    );

    expect(sections.map((section) => section.currencyCode)).toEqual(['EUR', 'USD']);
    expect(sections.map((section) => section.total)).toEqual([2000, 1000]);
    // The same client appears once per currency, with that currency's figures only.
    for (const section of sections) {
      expect(section.clients).toHaveLength(1);
      expect(section.clients[0].currencyCode).toBe(section.currencyCode);
    }
  });

  it('labels a missing currency code as USD rather than grouping under an empty key', () => {
    const [section] = buildArAgingSections(
      [invoice({ invoiceId: 'blank', dueDate: day(5), currencyCode: '' })],
      AS_OF,
    );
    expect(section.currencyCode).toBe('USD');
  });

  it('falls back to the client id when the client has no name, so a row is never anonymous', () => {
    const [section] = buildArAgingSections(
      [invoice({ invoiceId: 'x', dueDate: day(5), clientName: null })],
      AS_OF,
    );
    expect(section.clients[0].clientName).toBe('client-1');
  });
});

/**
 * A voided invoice keeps its finalized_at and its gross total and loses its
 * applied credit, and a void is refused outright once a payment exists — so by
 * the total − credit − payments formula alone it looks exactly like a fresh
 * unpaid bill. Both AR aging paths therefore ask this question in SQL, and this
 * is the list they ask it with.
 */
describe('isArNonReceivableStatus', () => {
  it('recognises every spelling a voided invoice is stored under, in any case', () => {
    for (const status of ['cancelled', 'canceled', 'void', 'voided', 'Cancelled', 'VOID', ' Voided ']) {
      expect(isArNonReceivableStatus(status)).toBe(true);
    }
  });

  it('leaves the statuses that are still owed alone', () => {
    for (const status of ['sent', 'overdue', 'partially_applied', 'pending', 'paid', '', null, undefined]) {
      expect(isArNonReceivableStatus(status)).toBe(false);
    }
  });
});
