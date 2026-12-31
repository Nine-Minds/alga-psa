import type { Knex } from 'knex';
import { localDateForInstant, tenantDb } from '@alga-psa/db';
import { AR_NON_RECEIVABLE_STATUSES, isArPaidStatus } from './arAgingReport';

/**
 * Accounts receivable, per billing profile, with a client-level rollup
 * (slice S10, features F113–F115).
 *
 * Decision D7 in one sentence: a segmented client's AR is not one number, it is
 * one number *per entity that gets billed*, and the client figure is their sum.
 * A collections call about "your overdue balance" that cannot say which site is
 * overdue is not actionable, and asking one franchisee to settle another's
 * arrears is worse than not asking.
 *
 * The rollup is computed from the same rows as the breakdown rather than by a
 * second query, so the parts provably sum to the whole. A client comparing the
 * two and finding a gap would have no way to tell which was wrong.
 *
 * An unsegmented client has exactly one profile, so its breakdown has one row
 * whose figures equal the rollup — which is the number it has always seen.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

/** The four buckets the client command centre already ages into. */
export interface ArAgingBuckets {
  currentCents: number;
  d30Cents: number;
  d60Cents: number;
  d90PlusCents: number;
}

export interface ArAgeableInvoice {
  currency_code?: string | null;
  billing_profile_id: string | null;
  due_date: string | Date | null;
  total_amount: number | string | null;
  credit_applied: number | string | null;
  paid_amount: number | string | null;
}

export interface ProfileArRow {
  billingProfileId: string;
  name: string;
  isDefault: boolean;
  aging: ArAgingBuckets;
  outstandingTotalCents: number;
  unpaidInvoiceCount: number;
  availableCreditCents: number;
}

export interface ClientArSummary {
  /** True only when the client has more than one profile — decision D6. */
  isSegmented: boolean;
  /** Sums of every row below. Identical to the pre-profile figure. */
  aging: ArAgingBuckets;
  outstandingTotalCents: number;
  unpaidInvoiceCount: number;
  availableCreditCents: number;
  rows: ProfileArRow[];
}

const emptyBuckets = (): ArAgingBuckets => ({
  currentCents: 0,
  d30Cents: 0,
  d60Cents: 0,
  d90PlusCents: 0,
});

const toNumber = (value: unknown): number => {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
};

function daysPastDue(dueDate: string | Date | null, nowMs: number): number {
  if (!dueDate) return 0;
  const due = dueDate instanceof Date ? dueDate.getTime() : new Date(dueDate).getTime();
  if (!Number.isFinite(due)) return 0;
  return Math.floor((nowMs - due) / DAY_MS);
}

/** Which bucket an outstanding balance falls in. Undated invoices are current. */
export function agingBucketFor(
  dueDate: string | Date | null,
  nowMs: number,
): keyof ArAgingBuckets {
  const pastDue = daysPastDue(dueDate, nowMs);
  if (!dueDate || pastDue <= 0) return 'currentCents';
  if (pastDue <= 30) return 'd30Cents';
  if (pastDue <= 60) return 'd60Cents';
  return 'd90PlusCents';
}

export function addBuckets(target: ArAgingBuckets, source: ArAgingBuckets): void {
  target.currentCents += source.currentCents;
  target.d30Cents += source.d30Cents;
  target.d60Cents += source.d60Cents;
  target.d90PlusCents += source.d90PlusCents;
}

export interface AgedInvoices {
  byProfile: Map<string, { aging: ArAgingBuckets; outstandingTotalCents: number; unpaidInvoiceCount: number }>;
  /** Invoices predating profiles carry none, and belong to the client alone. */
  unattributed: { aging: ArAgingBuckets; outstandingTotalCents: number; unpaidInvoiceCount: number };
}

/**
 * Age a set of invoices into buckets, split by the profile each one bills
 * (F113). Pure, so the bucket boundaries are testable without a database.
 *
 * Every invoice lands in exactly one bucket of exactly one profile, which is
 * what makes the rollup a sum rather than a second opinion.
 */
export function ageInvoicesByProfile(invoices: ArAgeableInvoice[], nowMs: number): AgedInvoices {
  if (new Set(invoices.map(row => row.currency_code || 'USD')).size > 1) {
    throw new Error('Age each invoice currency separately');
  }
  const byProfile = new Map<string, { aging: ArAgingBuckets; outstandingTotalCents: number; unpaidInvoiceCount: number }>();
  const unattributed = { aging: emptyBuckets(), outstandingTotalCents: 0, unpaidInvoiceCount: 0 };

  for (const invoice of invoices) {
    const outstanding =
      toNumber(invoice.total_amount) - toNumber(invoice.credit_applied) - toNumber(invoice.paid_amount);
    if (outstanding <= 0) continue;

    const profileId = invoice.billing_profile_id;
    let entry = unattributed;
    if (profileId) {
      entry = byProfile.get(profileId) ?? {
        aging: emptyBuckets(),
        outstandingTotalCents: 0,
        unpaidInvoiceCount: 0,
      };
      byProfile.set(profileId, entry);
    }

    entry.aging[agingBucketFor(invoice.due_date, nowMs)] += outstanding;
    entry.outstandingTotalCents += outstanding;
    entry.unpaidInvoiceCount += 1;
  }

  return { byProfile, unattributed };
}

/**
 * Assemble the client's AR summary from aged invoices, per-profile credit, and
 * the client's profile list (F113–F115).
 *
 * Invoices that predate profiles are folded into the default profile's row:
 * they were billed to the client as a whole, which is what the default profile
 * *is*, and leaving them out of every row would make the rows stop summing to
 * the client total.
 */
export function summariseClientAr(input: {
  profiles: Array<{ billing_profile_id: string; name: string; is_default: boolean }>;
  aged: AgedInvoices;
  creditByProfile: Map<string, number>;
  unattributedCreditCents?: number;
}): ClientArSummary {
  const defaultProfileId =
    input.profiles.find((profile) => profile.is_default)?.billing_profile_id ??
    input.profiles[0]?.billing_profile_id ??
    null;

  const rows: ProfileArRow[] = input.profiles.map((profile) => {
    const aged = input.aged.byProfile.get(profile.billing_profile_id);
    const aging = aged ? { ...aged.aging } : emptyBuckets();
    let outstandingTotalCents = aged?.outstandingTotalCents ?? 0;
    let unpaidInvoiceCount = aged?.unpaidInvoiceCount ?? 0;
    let availableCreditCents = input.creditByProfile.get(profile.billing_profile_id) ?? 0;

    if (profile.billing_profile_id === defaultProfileId) {
      addBuckets(aging, input.aged.unattributed.aging);
      outstandingTotalCents += input.aged.unattributed.outstandingTotalCents;
      unpaidInvoiceCount += input.aged.unattributed.unpaidInvoiceCount;
      availableCreditCents += input.unattributedCreditCents ?? 0;
    }

    return {
      billingProfileId: profile.billing_profile_id,
      name: profile.name,
      isDefault: profile.is_default,
      aging,
      outstandingTotalCents,
      unpaidInvoiceCount,
      availableCreditCents,
    };
  });

  const total = emptyBuckets();
  let outstandingTotalCents = 0;
  let unpaidInvoiceCount = 0;
  let availableCreditCents = 0;
  for (const row of rows) {
    addBuckets(total, row.aging);
    outstandingTotalCents += row.outstandingTotalCents;
    unpaidInvoiceCount += row.unpaidInvoiceCount;
    availableCreditCents += row.availableCreditCents;
  }

  return {
    isSegmented: rows.length > 1,
    aging: total,
    outstandingTotalCents,
    unpaidInvoiceCount,
    availableCreditCents,
    rows,
  };
}

/**
 * Signed changes to the amount owed. Credit applications are negative and
 * their reversals positive. Other credit adjustments (including clawbacks of
 * credit notes) are not changes to the invoice's applied credit.
 */
export function invoiceCreditEvents(knex: Knex, tenant: string, invoiceIds: string[]) {
  const db = tenantDb(knex, tenant);
  const application = db.table('transactions as app')
    .whereRaw('app.tenant = tx.tenant AND app.invoice_id = tx.invoice_id')
    .where('app.type', 'credit_application')
    .whereRaw("app.transaction_id::text = tx.metadata ->> 'reversal_of'")
    .select('app.transaction_id');
  return db.table('transactions as tx')
    .whereIn('tx.invoice_id', invoiceIds)
    .where('tx.status', 'completed')
    .where(function () {
      this.where('tx.type', 'credit_application')
        .orWhere(function () {
          this.where('tx.type', 'credit_adjustment').whereExists(application);
        });
    });
}

export interface CurrencyArSummary extends ClientArSummary {
  currencyCode: string;
}

/** Group before any addition, including credits with no invoice or profile. */
export function clientArByCurrency(
  profiles: Parameters<typeof summariseClientAr>[0]['profiles'],
  invoices: ArAgeableInvoice[],
  asOfMs: number,
  preferred: string,
  credits: Array<{ currency_code: string; billing_profile_id: string | null; total: string | number }> = [],
): CurrencyArSummary[] {
  const currencies = new Set(invoices.map(row => row.currency_code || 'USD'));
  for (const row of credits) currencies.add(row.currency_code || 'USD');
  if (!currencies.size) currencies.add(preferred);
  const sections = [...currencies].sort().map(currencyCode => {
    const creditByProfile = new Map<string, number>();
    let unattributedCreditCents = 0;
    for (const row of credits) {
      if ((row.currency_code || 'USD') !== currencyCode) continue;
      if (row.billing_profile_id) creditByProfile.set(row.billing_profile_id, toNumber(row.total));
      else unattributedCreditCents += toNumber(row.total);
    }
    const rows = invoices.filter(row => (row.currency_code || 'USD') === currencyCode);
    return {
      currencyCode,
      ...summariseClientAr({
        profiles, aged: ageInvoicesByProfile(rows, asOfMs), creditByProfile, unattributedCreditCents,
      }),
    };
  });
  // Keep a single-currency projection for older consumers, preferring an open balance.
  return sections.sort((a, b) =>
    Number(b.outstandingTotalCents > 0) - Number(a.outstandingTotalCents > 0) ||
    Number(b.currencyCode === preferred) - Number(a.currencyCode === preferred));
}

export interface ProfileStatementLine {
  kind: 'invoice' | 'payment' | 'credit';
  occurredAt: string;
  reference: string | null;
  description: string | null;
  /** Positive increases what is owed; negative reduces it. */
  amountCents: number;
}

export interface ProfileStatement {
  billingProfileId: string;
  periodStart: string;
  periodEnd: string;
  currencyCode: string;
  openingBalanceCents: number;
  closingBalanceCents: number;
  lines: ProfileStatementLine[];
  byCurrency: StatementCurrency[];
}

type StatementCurrency = Pick<ProfileStatement, 'currencyCode' | 'openingBalanceCents' | 'closingBalanceCents' | 'lines'>;

/**
 * A statement for one billing profile over one period (F114).
 *
 * Scoped to the profile rather than the client because a statement is a demand
 * addressed to whoever pays it: showing a franchise site the parent's invoices
 * both discloses figures it has no right to and asks it to reconcile money it
 * never owed. The client-level view is the sum of these, not a separate query.
 */
export async function buildProfileStatement(
  knex: Knex | Knex.Transaction,
  tenant: string,
  clientId: string,
  billingProfileId: string,
  period: { start: string; end: string },
  today: string,
  zone: string,
): Promise<ProfileStatement> {
  const db = tenantDb(knex, tenant);

  // The same two rules the AR summary beside this one uses, so a statement and a
  // balance cannot disagree about which invoices exist: a voided invoice is not a
  // charge, and "finalized" is stamped OR no longer a draft — reading
  // `finalized_at` alone omitted every invoice finalized by a path that never
  // stamped it.
  const invoiceQuery = db
    .table('invoices as i')
    .where({ 'i.client_id': clientId, 'i.billing_profile_id': billingProfileId })
    .whereRaw('i.is_prepayment IS NOT TRUE');
  whereInvoiceIsReceivable(invoiceQuery, 'i');
  whereInvoiceIsFinalized(invoiceQuery, 'i');
  const invoices = await invoiceQuery.select(
    'i.invoice_id',
    'i.invoice_number',
    'i.invoice_date',
    'i.total_amount',
    'i.finalized_at',
    'i.credit_applied',
    'i.currency_code',
    'i.status',
    'i.custom_fields',
  );

  const payments = await db
    .table('invoice_payments as p')
    .modify(whereSettledPayment, today, zone)
    .whereIn(
      'p.invoice_id',
      invoices.map((invoice: any) => invoice.invoice_id),
    )
    .select('p.payment_id', 'p.invoice_id', 'p.amount', 'p.payment_date', 'p.reference_number');

  // Allocations survive voids and unfinalization. Read only applications
  // and linked reversals belonging to invoices actually on this statement.
  const credits = await invoiceCreditEvents(knex, tenant, invoices.map(row => row.invoice_id))
    .select('tx.invoice_id', 'tx.amount', 'tx.created_at');
  const netCredits = new Map<string, number>();
  for (const credit of credits) {
    netCredits.set(credit.invoice_id, (netCredits.get(credit.invoice_id) ?? 0) - toNumber(credit.amount));
  }
  // Legacy imports can carry applied credit with no dated transaction.
  for (const invoice of invoices) {
    const legacy = toNumber(invoice.credit_applied) - (netCredits.get(invoice.invoice_id) ?? 0);
    if (legacy > 0) credits.push({
      invoice_id: invoice.invoice_id, amount: -legacy, created_at: invoice.invoice_date,
    });
  }

  const toIso = (value: unknown): string => {
    if (!value) return period.start;
    const date = value instanceof Date ? value : new Date(String(value));
    return Number.isFinite(date.getTime()) ? date.toISOString() : period.start;
  };
  const toPaymentDay = (value: unknown): string => {
    const day = settlementDay(value, zone);
    return day ? `${day}T00:00:00.000Z` : period.start;
  };
  const recordedPaid = new Map<string, number>();
  for (const payment of payments) {
    recordedPaid.set(payment.invoice_id, (recordedPaid.get(payment.invoice_id) ?? 0) + toNumber(payment.amount));
  }
  const unrecorded = invoices.flatMap((invoice: any) => {
    const settled = unrecordedSettlement(invoice, recordedPaid.get(invoice.invoice_id) ?? 0, today, zone);
    return settled ? [{
      invoice_id: invoice.invoice_id,
      amount: settled.amountCents,
      // With no date it lands with its invoice, like undated credit above.
      payment_date: settled.day ?? invoice.invoice_date ?? invoice.finalized_at,
      reference_number: settled.reference,
    }] : [];
  });
  const inPeriod = (iso: string) => iso >= period.start && iso < period.end;

  const currencyByInvoice = new Map<string, string>(invoices.map(row => [row.invoice_id, row.currency_code || 'USD']));
  const currencies = new Set(currencyByInvoice.values());
  const preferred = (await db.table('clients').where({ client_id: clientId }).first('default_currency_code'))?.default_currency_code || 'USD';
  if (!currencies.size) currencies.add(preferred);
  const byCurrency = [...currencies].sort().map(currencyCode => {
    const inCurrency = (row: { invoice_id: string }) => currencyByInvoice.get(row.invoice_id) === currencyCode;
    const all: ProfileStatementLine[] = [
      ...invoices.filter(inCurrency).map((invoice: any): ProfileStatementLine => ({
        kind: 'invoice',
        occurredAt: toIso(invoice.invoice_date ?? invoice.finalized_at),
        reference: invoice.invoice_number ?? null,
        description: null,
        amountCents: toNumber(invoice.total_amount),
      })),
      ...[...payments, ...unrecorded].filter(inCurrency).map((payment: any): ProfileStatementLine => ({
        kind: 'payment',
        occurredAt: toPaymentDay(payment.payment_date),
        reference: payment.reference_number ?? null,
        description: null,
        amountCents: -toNumber(payment.amount),
      })),
      ...credits.filter(inCurrency).map((credit: any): ProfileStatementLine => ({
        kind: 'credit',
        occurredAt: toIso(credit.created_at),
        reference: null,
        description: null,
        amountCents: toNumber(credit.amount),
      })),
    ].sort((left, right) => left.occurredAt.localeCompare(right.occurredAt));

    // Opening balance is everything that happened before the period, so the
    // statement reconciles rather than starting from zero every month.
    const openingBalanceCents = all
      .filter((line) => line.occurredAt < period.start)
      .reduce((sum, line) => sum + line.amountCents, 0);
    const lines = all.filter((line) => inPeriod(line.occurredAt));
    const closingBalanceCents = lines.reduce((sum, line) => sum + line.amountCents, openingBalanceCents);

    return { currencyCode, openingBalanceCents, closingBalanceCents, lines };
  });
  return {
    billingProfileId, periodStart: period.start, periodEnd: period.end,
    ...(byCurrency.find(section => section.currencyCode === preferred) ?? byCurrency[0]),
    byCurrency,
  };
}

// ============================================================================
// AR aging report (five buckets, per currency)
// ============================================================================

/**
 * Adds "and it has not been voided" to an invoice query, on `alias`.
 *
 * Shared by every reader of the AR fact — the aging report action, the REST
 * aging endpoint, the client command centre's AR card and the per-profile AR
 * summary — so they cannot drift on which invoices are still owed. NULL status
 * is kept: it is a legacy row, not a void.
 *
 * The rule itself lives in the import-free `./arAgingReport`, which the AR
 * aging screen also reads; only this query helper needs knex.
 */
export function whereInvoiceIsReceivable<T extends Knex.QueryBuilder>(query: T, alias = 'i'): T {
  const placeholders = AR_NON_RECEIVABLE_STATUSES.map(() => '?').join(',');
  return query.whereRaw(
    `lower(trim(coalesce(??, ''))) not in (${placeholders})`,
    [`${alias}.status`, ...AR_NON_RECEIVABLE_STATUSES],
  ) as T;
}

/**
 * Adds "and it is not marked paid" to an invoice query, on `alias`, for readers
 * of today's balance. Readers of an earlier day keep paid invoices and date the
 * settlement with `unrecordedSettlement`.
 */
export function whereInvoiceIsUnpaid<T extends Knex.QueryBuilder>(query: T, alias = 'i'): T {
  return query.whereRaw(`lower(trim(coalesce(??, ''))) <> 'paid'`, [`${alias}.status`]) as T;
}

/**
 * Adds "and it has been finalized" to an invoice query, on `alias`.
 *
 * `finalized_at IS NOT NULL` is NOT the rule. The product's own definition of a
 * finalized invoice — the Drafts/Finalized tab queries (`invoiceQueries`), the
 * client command centre's AR card, the client timeline, the sales-order link —
 * is "stamped, OR no longer a draft", because an invoice can leave draft by
 * paths that never stamped the column (imports, bulk status transitions, rows
 * that predate it) and is owed all the same. A draft is the narrow case:
 * unstamped AND still `status = 'draft'`.
 *
 * Reading the column alone is how the AR aging report came to say "No
 * outstanding balances" for a client whose own AR card, built from the very
 * same three unpaid invoices, showed $225 overdue.
 */
export function whereInvoiceIsFinalized<T extends Knex.QueryBuilder>(query: T, alias = 'i'): T {
  return query.where(function finalizedInvoice(this: Knex.QueryBuilder) {
    this.whereNotNull(`${alias}.finalized_at`).orWhereNot(`${alias}.status`, 'draft');
  }) as T;
}

/**
 * Invoice and due dates use their UTC calendar day. Finalization is an event
 * and uses the viewer's local end of day.
 */
export function whereReceivableBy(query: Knex.QueryBuilder, day: string, zone: string) {
  query.whereRaw(`CASE WHEN i.finalized_at IS NULL
    THEN i.invoice_date < ((?::date + 1)::timestamp AT TIME ZONE 'UTC')
    ELSE i.finalized_at < ((?::date + 1)::timestamp AT TIME ZONE ?) END`, [day, day, zone]);
}

/**
 * Payments settled by the end of `day`. `payment_date` holds two kinds of value:
 * a business date, entered by hand or synced from accounting and stored at
 * exactly midnight UTC, which counts on that calendar date in every zone; and
 * the moment a gateway settled, which counts on its local day in `zone`.
 *
 * An undated or unsettled payment cannot reduce AR. Refunds and reversals
 * are separate signed entries alongside the original completed payment.
 */
export function whereSettledPayment(query: Knex.QueryBuilder, day: string, zone: string) {
  query.whereRaw(`payment_date < ((?::date + 1)::timestamp AT TIME ZONE
    CASE WHEN (payment_date AT TIME ZONE 'UTC')::time = '00:00' THEN 'UTC' ELSE ? END)`, [day, zone])
    .where(function () {
      this.where('status', 'completed').orWhere(function () {
        this.whereIn('status', ['refunded', 'reversed']).where('amount', '<', 0);
      });
    });
}

/** The calendar day a settlement counts on, by the rule `whereSettledPayment` applies in SQL. */
function settlementDay(value: unknown, zone: string): string | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(String(value));
  if (!Number.isFinite(date.getTime())) return null;
  const iso = date.toISOString();
  return iso.endsWith('T00:00:00.000Z') ? iso.slice(0, 10) : localDateForInstant(date, zone).toString();
}

/**
 * What a `paid` invoice still shows as owed once its recorded payments are
 * counted: the inbound webhook actions mark an invoice paid without writing an
 * `invoice_payments` row. Null when the ledger already covers the invoice.
 *
 * `recordedPaidCents` is the net of payments settled by `today`. `day` is when
 * the webhook said it was paid, never later than today because the invoice is
 * already marked paid; null when no usable date was stored, in which case no
 * day can be shown as owing it.
 */
export function unrecordedSettlement(
  invoice: { status?: string | null; total_amount?: unknown; credit_applied?: unknown; custom_fields?: unknown },
  recordedPaidCents: number,
  today: string,
  zone: string,
): { amountCents: number; day: string | null; reference: string | null } | null {
  if (!isArPaidStatus(invoice.status)) return null;
  const amountCents = toNumber(invoice.total_amount) - toNumber(invoice.credit_applied) - recordedPaidCents;
  if (amountCents <= 0) return null;
  const fields = (invoice.custom_fields ?? {}) as Record<string, unknown>;
  const day = settlementDay(fields.inbound_webhook_paid_at, zone);
  const reference = fields.inbound_webhook_payment_reference;
  return {
    amountCents,
    day: day && day > today ? today : day,
    reference: reference ? String(reference) : null,
  };
}
