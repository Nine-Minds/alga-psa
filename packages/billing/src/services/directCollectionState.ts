import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';

/**
 * Checks whether an EE-only table exists on `conn` via `to_regclass` before querying it.
 *
 * Inside an active PostgreSQL `Knex.Transaction`, querying a missing EE table puts the
 * transaction into `25P02` (aborted) even if JS catches `42P01`. Checking `to_regclass`
 * avoids aborting CE transactions while keeping unit-test stubs without `.raw` working.
 */
export async function eeTableExists(conn: Knex | Knex.Transaction, tableName: string): Promise<boolean> {
  if (!conn || typeof conn.raw !== 'function') {
    return true;
  }
  const result = await conn.raw(
    'SELECT to_regclass(?) IS NOT NULL AS exists',
    [`public.${tableName}`],
  );
  const row = result?.rows?.[0] ?? (Array.isArray(result) ? result[0] : null);
  return Boolean(row?.exists);
}

export async function hasProcessingDirectDebit(
  conn: Knex | Knex.Transaction,
  tenant: string,
  invoiceId: string,
  ownAttemptId?: string,
): Promise<boolean> {
  if (!(await eeTableExists(conn, 'invoice_autopay_attempts'))) return false;
  const query = tenantDb(conn, tenant).table('invoice_autopay_attempts')
    .where({ invoice_id: invoiceId, status: 'processing' });
  if (ownAttemptId) query.whereNot('attempt_id', ownAttemptId);
  return Boolean(await query.first('attempt_id'));
}

/**
 * Includes historical replacements whose local cancellation did not close Stripe.
 * Keep the query CE-safe through the callers' table-existence checks.
 */
export function directCheckoutHolds(conn: Knex, tenant: string, invoiceId: string) {
  return tenantDb(conn, tenant).table('invoice_payment_links')
    .where({ invoice_id: invoiceId })
    .where(function () {
      this.whereIn('status', ['checkout_creating', 'expire_pending'])
        .orWhere(function () {
          this.where({ status: 'cancelled' }).whereRaw("metadata->>'replaced' = 'true'");
        });
    });
}

export async function hasPendingDirectCheckout(
  conn: Knex,
  tenant: string,
  invoiceId: string,
): Promise<boolean> {
  if (!(await eeTableExists(conn, 'invoice_payment_links'))) return false;
  return Boolean(await directCheckoutHolds(conn, tenant, invoiceId).first('link_id'));
}

export async function hasDirectCheckoutExposure(conn: Knex, tenant: string, invoiceId: string): Promise<boolean> {
  if (!(await eeTableExists(conn, 'invoice_payment_links'))) return false;
  return Boolean(await directCheckoutHolds(conn, tenant, invoiceId).first('link_id')) ||
    Boolean(await tenantDb(conn, tenant).table('invoice_payment_links')
      .where({ invoice_id: invoiceId, status: 'active' }).first('link_id'));
}

export const STRIPE_REFUND_RECONCILIATION = 'stripe_refund_reconciliation_required';

export async function hasUnreconciledStripeRefund(conn: Knex, tenant: string, invoiceId: string): Promise<boolean> {
  if (!(await eeTableExists(conn, 'payment_webhook_events'))) return false;
  return Boolean(await tenantDb(conn, tenant).table('payment_webhook_events')
    .where({
      invoice_id: invoiceId,
      provider_type: 'stripe',
      event_type: 'charge.refunded',
      processed: false,
      processing_error: STRIPE_REFUND_RECONCILIATION,
    }).first('event_id'));
}

export async function hasUnresolvedDirectCollection(
  conn: Knex,
  tenant: string,
  invoiceId: string,
  options?: { ownAttemptId?: string; allowDirectCheckoutRecovery?: boolean },
): Promise<boolean> {
  return await hasProcessingDirectDebit(conn, tenant, invoiceId, options?.ownAttemptId) ||
    await hasUnreconciledStripeRefund(conn, tenant, invoiceId) ||
    (!options?.allowDirectCheckoutRecovery && await hasPendingDirectCheckout(conn, tenant, invoiceId));
}
