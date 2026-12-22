import { algapayAdjustmentTables } from '@alga-psa/db';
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
