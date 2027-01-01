import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';

export function pendingStripeAch(knex: Knex, tenantId: string, invoiceId: string) {
  return tenantDb(knex, tenantId).table('invoice_autopay_attempts')
    .where({ invoice_id: invoiceId, is_ach: true, status: 'processing' }).first();
}

// Checkout creation and ACH reservation exclude each other through an advisory
// lock. It cannot be an invoice row lock: Checkout creation takes FOR UPDATE on
// that row in its own transactions (reserveCheckout, payment recording), which
// would wait forever on a lock held around them.
async function withStripeAdvisoryLock<T>(
  knex: Knex, tenantId: string, invoiceId: string, mode: 'shared' | 'exclusive', run: (trx: Knex.Transaction) => Promise<T>,
): Promise<T> {
  const lock = mode === 'shared' ? 'pg_advisory_xact_lock_shared' : 'pg_advisory_xact_lock';
  return knex.transaction(async (trx) => {
    await trx.raw(`SELECT ${lock}(hashtextextended(?, 0))`, [`stripe-collection:${tenantId}:${invoiceId}`]);
    return run(trx);
  });
}

/** Held while a Checkout link is created. Concurrent Checkout callers do not block each other. */
export function withStripeCheckoutLock<T>(
  knex: Knex, tenantId: string, invoiceId: string, run: (trx: Knex.Transaction) => Promise<T>,
): Promise<T> {
  return withStripeAdvisoryLock(knex, tenantId, invoiceId, 'shared', run);
}

/**
 * Held while an ACH debit is reserved or submitted. Also locks the invoice row,
 * so `run` must not wait on another connection that locks the same invoice.
 */
export async function withStripeCollectionLock<T>(
  knex: Knex, tenantId: string, invoiceId: string, run: (trx: Knex.Transaction) => Promise<T>,
): Promise<T> {
  return withStripeAdvisoryLock(knex, tenantId, invoiceId, 'exclusive', async (trx) => {
    await tenantDb(trx, tenantId).table('invoices').where({ invoice_id: invoiceId }).forNoKeyUpdate().first('invoice_id');
    return run(trx);
  });
}
