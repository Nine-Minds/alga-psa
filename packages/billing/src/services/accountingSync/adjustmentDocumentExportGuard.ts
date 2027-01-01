import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';

/** Adjustment credit notes are part of a dedicated accounting effect. */
export async function findAdjustmentCreditNotes(
  knex: Knex,
  tenant: string,
  invoiceIds: string[],
): Promise<Set<string>> {
  if (invoiceIds.length === 0) return new Set();
  const db = tenantDb(knex, tenant);
  const [spendable, consumed] = await Promise.all([
    db.table('invoices').whereIn('invoice_id', invoiceIds)
      .whereNotNull('refund_origin_leg_id').pluck('invoice_id'),
    db.table('transactions').where({ type: 'price_adjustment' })
      .whereRaw("metadata ->> 'algapay_consumed_credit_note_id' = ANY(?::text[])", [invoiceIds])
      .select(knex.raw("metadata ->> 'algapay_consumed_credit_note_id' AS note_id")),
  ]);
  return new Set([...spendable, ...consumed.map(row => row.note_id)]);
}
