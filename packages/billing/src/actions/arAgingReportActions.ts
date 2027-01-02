'use server';

import { z } from 'zod';
import type { Knex } from 'knex';
import { withAuth } from '@alga-psa/auth';
import { createTenantKnex, localDateForInstant, resolveEffectiveTimeZone, tenantDb } from '@alga-psa/db';
import { type IUserWithRoles } from '@alga-psa/types';
import { assertReportAccess } from '@alga-psa/reporting/catalog/assertReportAccess';
import { findReport, reportScopeResources } from '@alga-psa/reporting/catalog/reportCatalog';
import { clientScopedTenantDb } from '@alga-psa/reporting/lib/reports/clientScope';
import {
  reportingActionErrorFrom,
  type ReportingActionError,
} from '@alga-psa/reporting/actions/report-actions/reportingActionErrors';
import {
  invoiceCreditEvents,
  unrecordedSettlement,
  whereReceivableBy,
  whereInvoiceIsFinalized,
  whereInvoiceIsReceivable,
  whereSettledPayment,
} from '@alga-psa/shared/billingClients/billingProfileAr';
import {
  buildArAgingSections,
  isArPaidStatus,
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

// From the catalog entry the access gate reads, so a `billing` bundle rule narrows the rows as well.
const SCOPE_RESOURCES = reportScopeResources(findReport('ar-aging')!);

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
  today: string,
  timeZone: string,
): Promise<ArAgingReportInvoice[]> {
  const scopedDb = await clientScopedTenantDb(knex, tenant, user, {
    reportId: 'billing.ar_aging',
    passthrough: [],
    resources: SCOPE_RESOURCES,
  });

  const query = scopedDb.table('invoices as i');
  scopedDb.tenantJoin(query, 'clients as c', 'i.client_id', 'c.client_id', { type: 'left' });
  // A later cancellation does not erase the outstanding period before it.
  // A legacy void with no dated ledger entry remains excluded.
  const laterVoid = tenantDb(knex, tenant).table('transactions as v')
    .whereRaw('v.tenant = i.tenant AND v.invoice_id = i.invoice_id')
    .where({ 'v.type': 'invoice_cancelled', 'v.status': 'completed' })
    .whereRaw('v.created_at >= ((?::date + 1)::timestamp AT TIME ZONE ?)', [asOf, timeZone])
    .select('v.transaction_id');
  query.where(function () {
    whereInvoiceIsReceivable(this, 'i').orWhereExists(laterVoid);
  });
  // "Finalized" is the product's definition — stamped OR no longer a draft —
  // not `finalized_at IS NOT NULL`. The column alone dropped every invoice
  // finalized by a path that never stamped it, which is what made this report
  // claim a client with three unpaid bills owed nothing.
  whereInvoiceIsFinalized(query, 'i');

  const invoices = (await query
    // An invoice that became a receivable after the as-of date did not exist as
    // one then; unstamped finalized invoices date from their invoice_date.
    .modify(whereReceivableBy, asOf, timeZone)
    .andWhere(function nonPrepayment(this: Knex.QueryBuilder) {
      this.whereNull('i.is_prepayment').orWhere('i.is_prepayment', false);
    })
    .select(
      'i.invoice_id',
      'i.invoice_number',
      'i.client_id',
      'c.client_name',
      'i.currency_code',
      // Invoice terms store a business date at UTC midnight.
      knex.raw("to_char(i.due_date AT TIME ZONE 'UTC', 'YYYY-MM-DD') as due_date"),
      'i.total_amount',
      'i.credit_applied',
      'i.status',
      'i.custom_fields',
    )) as Array<Record<string, unknown>>;

  if (invoices.length === 0) return [];

  const creditChangesAfterCutoff = new Map<string, number>();
  const paidByInvoice = new Map<string, number>();
  const invoiceIds = invoices.map((invoice) => String(invoice.invoice_id));
  const CHUNK = 1000;
  for (let index = 0; index < invoiceIds.length; index += CHUNK) {
    // Rewind later applications (negative) and linked reversals (positive)
    // from the current credit. This also preserves undated imported credit.
    const changes = await invoiceCreditEvents(knex, tenant, invoiceIds.slice(index, index + CHUNK))
      .whereRaw('tx.created_at >= ((?::date + 1)::timestamp AT TIME ZONE ?)', [asOf, timeZone])
      .groupBy('tx.invoice_id')
      .select('tx.invoice_id')
      .sum({ delta: 'tx.amount' });
    for (const change of changes) creditChangesAfterCutoff.set(change.invoice_id, toNumber(change.delta));

    const payments = (await tenantDb(knex, tenant)
      .table('invoice_payments')
      .whereIn('invoice_id', invoiceIds.slice(index, index + CHUNK))
      .modify(whereSettledPayment, asOf, timeZone)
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

  // An invoice marked paid by webhook has no payment row, so its settlement is
  // dated from the webhook: still owed before that day, settled from it on.
  const paidInvoices = invoices.filter((invoice) => isArPaidStatus(invoice.status as string | null));
  for (let index = 0; index < paidInvoices.length; index += CHUNK) {
    const chunk = paidInvoices.slice(index, index + CHUNK);
    const recorded = (await tenantDb(knex, tenant)
      .table('invoice_payments')
      .whereIn('invoice_id', chunk.map((invoice) => String(invoice.invoice_id)))
      .modify(whereSettledPayment, today, timeZone)
      .groupBy('invoice_id')
      .select('invoice_id')
      .sum({ paid_amount: 'amount' })) as Array<{ invoice_id: string; paid_amount: string | number | null }>;
    const recordedPaid = new Map(recorded.map((row) => [String(row.invoice_id), toNumber(row.paid_amount)]));
    for (const invoice of chunk) {
      const invoiceId = String(invoice.invoice_id);
      const settled = unrecordedSettlement(invoice, recordedPaid.get(invoiceId) ?? 0, today, timeZone);
      if (settled && (!settled.day || settled.day <= asOf)) {
        paidByInvoice.set(invoiceId, (paidByInvoice.get(invoiceId) ?? 0) + settled.amountCents);
      }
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
    creditApplied: toNumber(invoice.credit_applied) + (creditChangesAfterCutoff.get(String(invoice.invoice_id)) ?? 0),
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
      // The catalog entry is the access rule, enforced here as well as on the route: internal-only,
      // the product, the plan floor, and `reports:read` + `billing:read`.
      await assertReportAccess(user as IUserWithRoles, tenant, 'ar-aging', knex);

      const timeZone = await resolveEffectiveTimeZone(knex, tenant, user.user_id);
      const today = localDateForInstant(new Date(), timeZone).toString();
      // A future as-of date would age nothing and label the page with a day the
      // ledger has not reached; today is the furthest the data can speak for.
      const asOf = parsed.data.asOf && parsed.data.asOf <= today ? parsed.data.asOf : today;

      const invoices = await loadAgeableInvoices(knex, tenant, user, asOf, today, timeZone);

      return { asOf, sections: buildArAgingSections(invoices, Date.parse(`${asOf}T00:00:00Z`)) };
    } catch (error) {
      const expected = reportingActionErrorFrom(error);
      if (expected) return expected;
      throw error;
    }
  },
);
