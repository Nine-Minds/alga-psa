import { algapayAdjustmentTables, tenantDb } from '@alga-psa/db';
import type { Knex } from 'knex';

export interface RefundCreditSource {
  credit_id: string;
  transaction_id: string;
  refund_origin_leg_id?: string | null;
  client_id: string;
  billing_profile_id?: string | null;
  currency_code?: string | null;
  amount: number | string;
  remaining_amount: number | string;
  expiration_date?: string | Date | null;
  is_expired: boolean;
}

export function canApplyRefundCredit(invoice: {
  finalized_at?: unknown;
  status: string;
  invoice_type?: string | null;
  is_prepayment?: boolean | null;
  total_amount: number | string;
}): boolean {
  return Boolean(invoice.finalized_at) &&
    !['draft', 'cancelled', 'void'].includes(String(invoice.status).toLowerCase()) &&
    !['credit_note', 'prepayment'].includes(String(invoice.invoice_type)) &&
    !invoice.is_prepayment && Number(invoice.total_amount) > 0;
}

/** Keep whole-unit handling on a consuming invoice while its protected draw remains applied. */
export async function hasAppliedRefundCredit(trx: Knex.Transaction, tenant: string, invoiceId: string): Promise<boolean> {
  const db = tenantDb(trx, tenant);
  const reversals = db.table('transactions as reversal')
    .where({ 'reversal.invoice_id': invoiceId, 'reversal.type': 'credit_adjustment', 'reversal.status': 'completed' })
    .whereRaw("reversal.metadata->>'reversal_of' = application.transaction_id::text");
  const applications = db.table('transactions as application')
    .where({ 'application.invoice_id': invoiceId, 'application.type': 'credit_application' })
    .whereNotExists(reversals)
    .select('application.transaction_id');
  const effect = await db.table('algapay_adjustment_effects')
    .where({ effect_kind: 'credit_application' })
    .whereIn('transaction_id', applications)
    .first('effect_id');
  return Boolean(effect);
}

export async function requireRefundCreditIssuance(
  trx: Knex.Transaction,
  tenant: string,
  credit: RefundCreditSource,
) {
  const ledger = algapayAdjustmentTables(trx, tenant);
  const issuance = await ledger.effects().findOne({
    effect_kind: 'credit_issuance',
    credit_tracking_id: credit.credit_id,
  });
  const adjustment = issuance && await ledger.adjustments().findOne({ adjustment_id: issuance.adjustment_id });
  const amount = Number(credit.amount);
  const remaining = Number(credit.remaining_amount);
  if (
    !issuance || !adjustment ||
    issuance.leg_id !== credit.refund_origin_leg_id ||
    issuance.transaction_id !== credit.transaction_id ||
    !Number.isSafeInteger(amount) || !Number.isSafeInteger(remaining) ||
    remaining < 0 || remaining > amount || Number(issuance.amount_minor) !== amount ||
    adjustment.client_id !== credit.client_id ||
    adjustment.billing_profile_id !== credit.billing_profile_id ||
    adjustment.currency_code !== credit.currency_code ||
    credit.expiration_date !== null || credit.is_expired !== false
  ) {
    throw new Error(`Invalid refund credit issuance provenance for tracking row ${credit.credit_id}`);
  }
  return issuance;
}
