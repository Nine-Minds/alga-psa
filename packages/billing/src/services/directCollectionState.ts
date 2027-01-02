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

export const STRIPE_CHECKOUT_CREATING = 'checkout_creating';
// S11 and S12 persisted different creation states and request metadata.
// Both reserve the invoice. Recovery must use the original writer's request.
export const STRIPE_CHECKOUT_CREATION_STATES = [STRIPE_CHECKOUT_CREATING, 'creating'];
export const DIRECT_CHECKOUT_CREATING_STATUSES = STRIPE_CHECKOUT_CREATION_STATES;

/** A submitted bank debit takes days to settle, so callers can explain the wait instead of asking for a retry. */
export async function hasProcessingBankDebit(conn: Knex, tenant: string, invoiceId: string): Promise<boolean> {
  if (!(await eeTableExists(conn, 'invoice_autopay_attempts'))) return false;
  return Boolean(await tenantDb(conn, tenant).table('invoice_autopay_attempts')
    .where({ invoice_id: invoiceId, status: 'processing', is_ach: true }).first('attempt_id'));
}

/** A reservation Stripe never received does not count: it waits for the credit hold itself. */
export async function hasSubmittedBankDebit(conn: Knex, tenant: string, invoiceId: string): Promise<boolean> {
  if (!(await eeTableExists(conn, 'invoice_autopay_attempts'))) return false;
  return Boolean(await tenantDb(conn, tenant).table('invoice_autopay_attempts')
    .where({ invoice_id: invoiceId, status: 'processing' })
    // Read through jsonb: a schema without the bank-debit columns has no debits.
    .whereRaw("to_jsonb(invoice_autopay_attempts)->>'stripe_submission_started_at' IS NOT NULL")
    .first('attempt_id'));
}

/**
 * The one definition of a durable Checkout claim. A link still owns collection
 * while it might collect or its confirmed payment has yet to post. Replaced rows
 * include historical replacements whose local cancellation did not close Stripe.
 */
export function listOutstandingInvoicePaymentLinks(
  knex: Knex, tenantId: string, invoiceId: string,
  { includeActive = true, includeReplaced = true }: { includeActive?: boolean; includeReplaced?: boolean } = {},
) {
  const db = tenantDb(knex, tenantId);
  const postedPayment = db.table('invoice_payments as payment')
    .where({ 'payment.invoice_id': invoiceId, 'payment.payment_method': 'stripe', 'payment.status': 'completed' })
    .where('payment.amount', '>', 0)
    .whereRaw("payment.reference_number = link.metadata->>'payment_intent'")
    .select('payment.payment_id');
  return db.table('invoice_payment_links as link')
    .where({ 'link.invoice_id': invoiceId })
    .where((query) => query
      .whereIn('link.status', [...STRIPE_CHECKOUT_CREATION_STATES, ...(includeActive ? ['active'] : []), 'expire_pending'])
      .modify((claims) => {
        if (includeReplaced) claims.orWhere((legacy) => legacy
          .where({ 'link.status': 'cancelled', 'link.provider_type': 'stripe' })
          .whereRaw("link.metadata->>'replaced' = 'true'"));
      })
      .orWhere((recovery) => recovery.where('link.provider_type', 'stripe').whereNotNull('link.credit_recovery_checkout'))
      .orWhere((completed) => completed
        .where({ 'link.status': 'completed', 'link.provider_type': 'stripe' })
        .whereRaw("link.metadata->>'expire_state' = 'confirmed'")
        .where((pending) => pending.whereNotExists(postedPayment)
          .orWhereExists(unresolvedCompletedCheckoutObservations(knex, tenantId, invoiceId)))));
}

export const SCHEDULED_CHECKOUT_READ = 'psa.checkout.credit_recovery_read';
export const CHECKOUT_INTENT_CANCELLED = 'checkout_intent_cancelled';
export const EXPIRATION_RECEIPT_INTENT = `NULLIF(CASE
  WHEN jsonb_typeof(event_data #> '{data,object,payment_intent}') = 'string'
    THEN event_data #>> '{data,object,payment_intent}'
  WHEN jsonb_typeof(event_data #> '{data,object,payment_intent,id}') = 'string'
    THEN event_data #>> '{data,object,payment_intent,id}'
END, '')`;

export function stripeCheckoutReceiptRows(
  knex: Knex, tenantId: string, invoiceId: string, linkId: string | Knex.Raw, sessionId?: string | Knex.Raw,
) {
  // Older signed receipts may omit both link identifiers. They still have to
  // match the tenant, invoice, and original provider session.
  const receipts = tenantDb(knex, tenantId).table('payment_webhook_events')
    .where({ 'payment_webhook_events.provider_type': 'stripe', 'payment_webhook_events.invoice_id': invoiceId })
    .whereIn('event_type', ['checkout.session.expired', 'checkout.session.completed', SCHEDULED_CHECKOUT_READ])
    .whereRaw('event_data @> ?::jsonb', [JSON.stringify({
      data: { object: { metadata: { tenant_id: tenantId, invoice_id: invoiceId } } },
    })])
    .whereRaw(`(
      event_data #> '{data,object,metadata,payment_link_id}' IS NULL
      OR event_data #>> '{data,object,metadata,payment_link_id}' = ?
    ) AND (
      event_data #> '{data,object,metadata,psa_checkout_reservation}' IS NULL
      OR event_data #>> '{data,object,metadata,psa_checkout_reservation}' = ?
    )`, [linkId, linkId]);
  if (sessionId !== undefined) {
    receipts.whereRaw("event_data #> '{data,object,id}' = to_jsonb(?::text)", [sessionId]);
  }
  return receipts;
}

export function stripeCheckoutIntentReceipts(
  knex: Knex, tenantId: string, invoiceId: string, linkId: string | Knex.Raw, sessionId: string | Knex.Raw,
) {
  // A completed Checkout can still be awaiting async settlement.
  return stripeCheckoutReceiptRows(knex, tenantId, invoiceId, linkId, sessionId).whereRaw(`(
    event_type = ?
    OR (${EXPIRATION_RECEIPT_INTENT} IS NOT NULL AND (
      (event_type = 'checkout.session.expired' AND event_data #>> '{data,object,status}' = 'expired')
      OR (event_type = 'checkout.session.completed'
        AND event_data #>> '{data,object,payment_status}' IN ('paid', 'unpaid'))
    ))
  )`, [SCHEDULED_CHECKOUT_READ]);
}

/** Additional evidence for a confirmed Checkout, correlated with the outer link row. */
export function unresolvedCompletedCheckoutObservations(knex: Knex, tenantId: string, invoiceId: string) {
  const intent = EXPIRATION_RECEIPT_INTENT;
  return stripeCheckoutIntentReceipts(
    knex, tenantId, invoiceId, knex.raw('link.link_id::text'), knex.ref('link.external_link_id'),
  )
    .leftJoin('invoice_payments as posting', function () {
      this.onVal('posting.tenant', '=', tenantId)
        .andOnVal('posting.invoice_id', '=', invoiceId)
        .andOnVal('posting.payment_method', '=', 'stripe')
        .andOnVal('posting.status', '=', 'completed')
        .andOnVal('posting.amount', '>', 0)
        .andOn('posting.reference_number', '=', knex.raw(intent));
    })
    .where((evidence) => evidence
      .where((reading) => reading.whereRaw(`${intent} IS NULL`)
        .where({ event_type: SCHEDULED_CHECKOUT_READ, processed: false })
        .whereRaw("processing_status IS DISTINCT FROM 'failed'"))
      .orWhereRaw(`${intent} IS DISTINCT FROM NULLIF(link.metadata->>'payment_intent', '') AND ${intent} IS NOT NULL`))
    .groupByRaw(intent)
    .havingRaw(`count(posting.payment_id) = 0 AND (
      ${intent} IS NULL
      OR NOT COALESCE(bool_or(event_type = ? AND event_data->>? = 'true'), false)
      OR COALESCE(bool_or(event_data #>> '{data,object,payment_status}' = 'paid'), false)
    )`, [SCHEDULED_CHECKOUT_READ, CHECKOUT_INTENT_CANCELLED])
    .select(knex.raw('1'));
}

/** Claims other than a reusable active link. */
export function directCheckoutHolds(conn: Knex, tenant: string, invoiceId: string, includeReplaced = true) {
  return listOutstandingInvoicePaymentLinks(conn, tenant, invoiceId, { includeActive: false, includeReplaced });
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
  options?: {
    ownAttemptId?: string;
    allowDirectCheckoutRecovery?: boolean;
    includeReplaced?: boolean;
    allowProcessingDebit?: boolean;
  },
): Promise<boolean> {
  return (!options?.allowProcessingDebit &&
      await hasProcessingDirectDebit(conn, tenant, invoiceId, options?.ownAttemptId)) ||
    await hasUnreconciledStripeRefund(conn, tenant, invoiceId) ||
    (!options?.allowDirectCheckoutRecovery && await hasPendingDirectCheckout(conn, tenant, invoiceId, options?.includeReplaced));
}
