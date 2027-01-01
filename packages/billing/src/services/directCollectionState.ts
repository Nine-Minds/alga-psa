import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';

// S11 and S12 persisted different creation states and request metadata.
// Both reserve the invoice. Recovery must use the original writer's request.
export const DIRECT_CHECKOUT_CREATING_STATUSES = ['creating', 'checkout_creating'] as const;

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

/** A submitted bank debit takes days to settle, so callers can explain the wait instead of asking for a retry. */
export async function hasProcessingBankDebit(conn: Knex, tenant: string, invoiceId: string): Promise<boolean> {
  if (!(await eeTableExists(conn, 'invoice_autopay_attempts'))) return false;
  return Boolean(await tenantDb(conn, tenant).table('invoice_autopay_attempts')
    .where({ invoice_id: invoiceId, status: 'processing', is_ach: true }).first('attempt_id'));
}

/**
 * Includes historical replacements whose local cancellation did not close Stripe.
 * Keep the query CE-safe through the callers' table-existence checks.
 */
export function directCheckoutHolds(conn: Knex, tenant: string, invoiceId: string, includeReplaced = true) {
  const db = tenantDb(conn, tenant);
  return db.table('invoice_payment_links')
    .where({ invoice_id: invoiceId })
    .where(function () {
      this.whereIn('status', [...DIRECT_CHECKOUT_CREATING_STATUSES, 'expire_pending'])
        .orWhere(function () {
          this.where({ status: 'completed', provider_type: 'stripe' })
            .whereRaw("metadata->>'expire_state' = 'confirmed'")
            .whereNotExists(db.table('invoice_payments')
              .where({ invoice_id: invoiceId, payment_method: 'stripe', status: 'completed' })
              .where('amount', '>', 0)
              .whereRaw("reference_number = invoice_payment_links.metadata->>'payment_intent'")
              .select('payment_id'));
        });
      if (includeReplaced) {
        this.orWhere(function () {
          this.where({ status: 'cancelled' }).whereRaw("metadata->>'replaced' = 'true'");
        });
      }
    });
}

export async function hasPendingDirectCheckout(
  conn: Knex,
  tenant: string,
  invoiceId: string,
  includeReplaced = true,
): Promise<boolean> {
  if (!(await eeTableExists(conn, 'invoice_payment_links'))) return false;
  return Boolean(await directCheckoutHolds(conn, tenant, invoiceId, includeReplaced).first('link_id'));
}

export async function hasDirectCheckoutExposure(conn: Knex, tenant: string, invoiceId: string): Promise<boolean> {
  if (!(await eeTableExists(conn, 'invoice_payment_links'))) return false;
  return Boolean(await directCheckoutHolds(conn, tenant, invoiceId).first('link_id')) ||
    Boolean(await tenantDb(conn, tenant).table('invoice_payment_links')
      .where({ invoice_id: invoiceId, status: 'active' }).first('link_id'));
}

export async function hasGuardedActiveDirectCheckout(
  conn: Knex, tenant: string, invoiceId: string, includeUnclassified = false,
): Promise<boolean> {
  if (!(await eeTableExists(conn, 'invoice_payment_links'))) return false;
  const query = tenantDb(conn, tenant).table('invoice_payment_links')
    .where({ invoice_id: invoiceId, provider_type: 'stripe', status: 'active' });
  // Older rows have no local evidence of how Checkout was admitted.
  query.whereRaw(includeUnclassified
    ? "metadata->>'collection_guarded' IS DISTINCT FROM 'false'"
    : "metadata->>'collection_guarded' = 'true'");
  return Boolean(await query.first('link_id'));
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
  options?: { ownAttemptId?: string; allowDirectCheckoutRecovery?: boolean; includeReplaced?: boolean },
): Promise<boolean> {
  return await hasProcessingDirectDebit(conn, tenant, invoiceId, options?.ownAttemptId) ||
    await hasUnreconciledStripeRefund(conn, tenant, invoiceId) ||
    (!options?.allowDirectCheckoutRecovery && await hasPendingDirectCheckout(conn, tenant, invoiceId, options?.includeReplaced));
}
