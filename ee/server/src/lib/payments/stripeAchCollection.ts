import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';

export function pendingStripeAch(knex: Knex, tenantId: string, invoiceId: string) {
  return tenantDb(knex, tenantId).table('invoice_autopay_attempts')
    .where({ invoice_id: invoiceId, is_ach: true, status: 'processing' }).first();
}

export async function withStripeCollectionLock<T>(
  knex: Knex, tenantId: string, invoiceId: string, run: (trx: Knex.Transaction) => Promise<T>,
): Promise<T> {
  return knex.transaction(async (trx) => {
    // Serialize checkout creation and ACH reservation across workers. A
    // checkout can still insert its invoice FK while this lock is held.
    await tenantDb(trx, tenantId).table('invoices').where({ invoice_id: invoiceId }).forNoKeyUpdate().first('invoice_id');
    return run(trx);
  });
}
