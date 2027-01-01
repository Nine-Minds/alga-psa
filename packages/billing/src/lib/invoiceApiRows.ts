import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';

/**
 * Net recorded payments per invoice, in cents. Same definition as
 * recordExternalPayment's sumPayments: every invoice_payments row counts
 * (reversals are stored as negative rows), no status filter. Grouped by
 * tenant so the join in invoiceApiQuery is co-located on the distribution key.
 */
function invoicePaymentsSummary(trx: Knex.Transaction, tenant: string) {
  return tenantDb(trx, tenant).table('invoice_payments as ip')
    .select('ip.tenant')
    .select('ip.invoice_id')
    .sum({ total_paid: 'ip.amount' })
    .groupBy('ip.tenant', 'ip.invoice_id')
    .as('invoice_payments_summary');
}

/** The invoices of a tenant as the REST API returns them, with the balance due. */
export function invoiceApiQuery(trx: Knex.Transaction, tenant: string): Knex.QueryBuilder {
  const db = tenantDb(trx, tenant);
  const paymentsSummary = invoicePaymentsSummary(trx, tenant);

  const query = db.table('invoices');
  // The payments summary joins on tenant as well as invoice_id (Citus colocation).
  // The rsp table must never appear here; see withRecurringSummary.
  db.tenantJoinSubquery(query, paymentsSummary, 'invoice_payments_summary.invoice_id', 'invoices.invoice_id', {
    type: 'left',
    rootTenantColumn: 'invoices.tenant',
    joinedTenantColumn: 'invoice_payments_summary.tenant',
  });

  return query
    .select(
      'invoices.*',
      trx.raw('COALESCE(invoices.credit_applied, 0) as credit_applied'),
      // Mirrors computeBalanceDue: total - credit - net payments (no clamp).
      trx.raw('(invoices.total_amount - COALESCE(invoices.credit_applied, 0) - COALESCE(invoice_payments_summary.total_paid, 0)) as balance_due')
    );
}

/**
 * Recurring-period summary per invoice, read in its own standalone statement.
 *
 * HARD RULE: no statement on the REST invoice read path may reference
 * recurring_service_periods together with `invoices` (or any other
 * distributed table). rsp is not distributed, so any such statement makes the
 * Citus coordinator open a connection back to itself, which is refused when
 * connection slots are exhausted. The summary is therefore merged in JS.
 *
 * Invoices without rsp rows get null for all six recurring_* fields.
 */
export async function withRecurringSummary<T extends { invoice_id?: string }>(
  trx: Knex.Transaction,
  tenant: string,
  rows: T[]
): Promise<T[]> {
  const ids = Array.from(new Set(rows.map((row) => row.invoice_id).filter((id): id is string => !!id)));
  const summaries = new Map<string, any>();

  if (ids.length > 0) {
    const summaryRows = await tenantDb(trx, tenant).table('recurring_service_periods as rsp')
      .whereNotNull('rsp.invoice_id')
      .whereIn('rsp.invoice_id', ids)
      .select('rsp.tenant')
      .select('rsp.invoice_id')
      .min('rsp.service_period_start as recurring_service_period_start')
      .max('rsp.service_period_end as recurring_service_period_end')
      .min('rsp.invoice_window_start as recurring_invoice_window_start')
      .max('rsp.invoice_window_end as recurring_invoice_window_end')
      .max('rsp.cadence_owner as recurring_cadence_owner')
      .groupBy('rsp.tenant', 'rsp.invoice_id');
    for (const row of summaryRows as any[]) {
      summaries.set(row.invoice_id, row);
    }
  }

  return rows.map((row) => {
    const summary = row.invoice_id ? summaries.get(row.invoice_id) : undefined;
    const owner = summary?.recurring_cadence_owner;
    return {
      ...row,
      recurring_service_period_start: summary?.recurring_service_period_start ?? null,
      recurring_service_period_end: summary?.recurring_service_period_end ?? null,
      recurring_invoice_window_start: summary?.recurring_invoice_window_start ?? null,
      recurring_invoice_window_end: summary?.recurring_invoice_window_end ?? null,
      recurring_execution_window_kind:
        owner === 'contract' ? 'contract_cadence_window' : owner === 'client' ? 'client_cadence_window' : null,
      recurring_cadence_source:
        owner === 'contract' ? 'contract_anniversary' : owner === 'client' ? 'client_schedule' : null,
    };
  });
}

export function invoiceApiLinks(invoice: { invoice_id?: string }): Record<string, string> {
  return {
    self: `/api/v1/invoices/${invoice.invoice_id}`,
    finalize: `/api/v1/invoices/${invoice.invoice_id}/finalize`,
    send: `/api/v1/invoices/${invoice.invoice_id}/send`,
    payment: `/api/v1/invoices/${invoice.invoice_id}/payments`,
    credit: `/api/v1/invoices/${invoice.invoice_id}/credits`,
    pdf: `/api/v1/invoices/${invoice.invoice_id}/pdf`,
    collection: '/api/v1/invoices'
  };
}
