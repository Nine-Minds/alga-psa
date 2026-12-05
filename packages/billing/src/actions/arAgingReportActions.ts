'use server';

import { z } from 'zod';
import type { Knex } from 'knex';
import { withAuth } from '@alga-psa/auth';
import { hasPermission } from '@alga-psa/auth/rbac';
import { createTenantKnex, localDateForInstant, resolveEffectiveTimeZone, tenantDb } from '@alga-psa/db';
import { resolveTenantTier } from '@alga-psa/licensing';
import { tierAtLeast, type IUserWithRoles } from '@alga-psa/types';
import { clientScopedTenantDb } from '@alga-psa/reporting/lib/reports/clientScope';
import {
  reportingActionErrorFrom,
  type ReportingActionError,
} from '@alga-psa/reporting/actions/report-actions/reportingActionErrors';
import {
  invoiceReceivableSinceSql,
  whereInvoiceIsFinalized,
  whereInvoiceIsReceivable,
} from '@alga-psa/shared/billingClients/billingProfileAr';
import {
  buildArAgingSections,
  type ArAgingCurrencySection,
  type ArAgingReportInvoice,
} from '@alga-psa/shared/billingClients/arAgingReport';

export type {
  ArAgingBucketKey,
  ArAgingBucketTotals,
  ArAgingClientRow,
  ArAgingCurrencySection,
  ArAgingInvoiceRow,
} from '@alga-psa/shared/billingClients/arAgingReport';

/**
 * Accounts receivable aging per client: what each client owes, split by how
 * long it has been owed, as of a date the reader picks.
 *
 * The screen this feeds is the one a collector works from, so two properties
 * matter more than anything else here. Balances are net of everything that has
 * actually reduced them — applied credit and payments, with refunds and
 * reversals adding the money back as the negative rows they are stored as — and
 * a currency is never added to another currency: a "total outstanding" mixing
 * USD and EUR is a number that is true nowhere.
 */

const InputSchema = z.object({
  /** Calendar day (YYYY-MM-DD) the report is struck at; defaults to today in the viewer's timezone. */
  asOf: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'asOf must be a YYYY-MM-DD calendar day')
    .optional(),
});

export type GetArAgingReportInput = z.infer<typeof InputSchema>;

export interface ArAgingReport {
  /** The day the balances were struck at (YYYY-MM-DD). */
  asOf: string;
  sections: ArAgingCurrencySection[];
}

// LEVERAGE: pattern report-access-guard — one of three copies (slaBreachReportActions.ts,
// inventoryReportingActions.ts); hub card 7f92a0e2's per-report permission definitions absorb all three.
/**
 * One access rule for this report, enforced in the action rather than only on
 * the page: internal users, holding BOTH `reports:read` and `billing:read`, on
 * a tenant whose tier includes the billing reports.
 */
async function assertCanReadArAgingReport(
  user: IUserWithRoles,
  tenant: string,
  knex: Knex,
): Promise<void> {
  if (user.user_type !== 'internal') {
    throw new Error('Permission denied: this report is for internal users only');
  }
  if (!(await hasPermission(user, 'reports', 'read', knex))) {
    throw new Error('Permission denied: Cannot read reports');
  }
  if (!(await hasPermission(user, 'billing', 'read', knex))) {
    throw new Error('Permission denied: Cannot read billing');
  }
  if (!tierAtLeast(await resolveTenantTier(tenant), 'pro')) {
    throw new Error('Permission denied: AR aging requires the Pro plan');
  }
}

const toNumber = (value: unknown): number => {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
};

/**
 * Outstanding invoices as of a day, with the payments that had settled by then.
 *
 * Payments are read in a second query keyed by the invoice ids the first one
 * admitted, rather than as a joined subquery: the invoice query is the one the
 * client-scope narrowing applies to, so every payment row this reads already
 * belongs to an invoice the reader is allowed to see.
 */
async function loadAgeableInvoices(
  knex: Knex,
  tenant: string,
  user: IUserWithRoles,
  asOf: string,
  timeZone: string,
): Promise<ArAgingReportInvoice[]> {
  const scopedDb = await clientScopedTenantDb(knex, tenant, user, {
    reportId: 'billing.ar_aging',
    passthrough: [],
  });

  const query = scopedDb.table('invoices as i');
  scopedDb.tenantJoin(query, 'clients as c', 'i.client_id', 'c.client_id', { type: 'left' });
  // A voided invoice keeps its finalized_at and its gross total, so without
  // this it would be reported, in a dunning column, as money still owed.
  whereInvoiceIsReceivable(query, 'i');
  // "Finalized" is the product's definition — stamped OR no longer a draft —
  // not `finalized_at IS NOT NULL`. The column alone dropped every invoice
  // finalized by a path that never stamped it, which is what made this report
  // claim a client with three unpaid bills owed nothing.
  whereInvoiceIsFinalized(query, 'i');

  const invoices = (await query
    // An invoice that became a receivable after the as-of date did not exist as
    // one then; unstamped finalized invoices date from their invoice_date.
    .whereRaw(`${invoiceReceivableSinceSql('i')} < ((?::date + 1)::timestamp AT TIME ZONE ?)`, [asOf, timeZone])
    .andWhere(function nonPrepayment(this: Knex.QueryBuilder) {
      this.whereNull('i.is_prepayment').orWhere('i.is_prepayment', false);
    })
    .select(
      'i.invoice_id',
      'i.invoice_number',
      'i.client_id',
      'c.client_name',
      'i.currency_code',
      // As text: a DATE parsed by the driver lands on the host's local midnight,
      // which can move an invoice across a bucket boundary on a non-UTC host.
      knex.raw("to_char(i.due_date, 'YYYY-MM-DD') as due_date"),
      'i.total_amount',
      'i.credit_applied',
    )) as Array<Record<string, unknown>>;

  if (invoices.length === 0) return [];

  const paidByInvoice = new Map<string, number>();
  const invoiceIds = invoices.map((invoice) => String(invoice.invoice_id));
  const CHUNK = 1000;
  for (let index = 0; index < invoiceIds.length; index += CHUNK) {
    const payments = (await tenantDb(knex, tenant)
      .table('invoice_payments')
      .whereIn('invoice_id', invoiceIds.slice(index, index + CHUNK))
      // Every row, whatever its status — the same definition of net paid the
      // invoice's own status is derived from (`sumPayments` in
      // recordExternalPayment). A refund or a reversal is stored as a NEGATIVE
      // row stamped 'refunded' / 'reversed' while the original stays
      // 'completed', so filtering to 'completed' would keep the money as paid
      // after it was handed back: the invoice would flip to overdue while this
      // report showed the client owing nothing.
      // A payment recorded after the as-of date had not reduced the balance then.
      .whereRaw('payment_date < ((?::date + 1)::timestamp AT TIME ZONE ?)', [asOf, timeZone])
      .groupBy('invoice_id')
      .select('invoice_id')
      .sum({ paid_amount: 'amount' })) as Array<{ invoice_id: string; paid_amount: string | number | null }>;
    for (const payment of payments) {
      paidByInvoice.set(
        String(payment.invoice_id),
        (paidByInvoice.get(String(payment.invoice_id)) ?? 0) + toNumber(payment.paid_amount),
      );
    }
  }

  return invoices.map((invoice): ArAgingReportInvoice => ({
    invoiceId: String(invoice.invoice_id),
    invoiceNumber: (invoice.invoice_number as string | null) ?? null,
    clientId: String(invoice.client_id),
    clientName: (invoice.client_name as string | null) ?? null,
    currencyCode: (invoice.currency_code as string | null) || 'USD',
    dueDate: (invoice.due_date as string | Date | null) ?? null,
    totalAmount: invoice.total_amount as number | string | null,
    creditApplied: invoice.credit_applied as number | string | null,
    paidAmount: paidByInvoice.get(String(invoice.invoice_id)) ?? 0,
  }));
}

export const getArAgingReport = withAuth(
  async (
    user,
    { tenant },
    input: GetArAgingReportInput = {},
  ): Promise<ArAgingReport | ReportingActionError> => {
    const parsed = InputSchema.safeParse(input ?? {});
    if (!parsed.success) {
      return reportingActionErrorFrom(parsed.error)!;
    }

    try {
      const { knex } = await createTenantKnex();
      await assertCanReadArAgingReport(user, tenant, knex);

      const timeZone = await resolveEffectiveTimeZone(knex, tenant, user.user_id);
      const today = localDateForInstant(new Date(), timeZone).toString();
      // A future as-of date would age nothing and label the page with a day the
      // ledger has not reached; today is the furthest the data can speak for.
      const asOf = parsed.data.asOf && parsed.data.asOf <= today ? parsed.data.asOf : today;

      const invoices = await loadAgeableInvoices(knex, tenant, user, asOf, timeZone);

      return { asOf, sections: buildArAgingSections(invoices, Date.parse(`${asOf}T00:00:00Z`)) };
    } catch (error) {
      const expected = reportingActionErrorFrom(error);
      if (expected) return expected;
      throw error;
    }
  },
);
