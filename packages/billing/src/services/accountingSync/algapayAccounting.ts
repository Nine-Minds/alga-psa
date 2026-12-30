import type { Knex } from 'knex';
import type { AlgapayAdjustmentEffectRow, AlgapayAdjustmentRow } from '@alga-psa/db';

type ConfirmedCash = {
  reversal: {
    transactionId: string;
    allocationId: string;
    refundId: string;
    occurredAt: Date;
  };
};

export type ConfirmedAdjustmentPosting = {
  adjustment: AlgapayAdjustmentRow;
  effect: AlgapayAdjustmentEffectRow;
} & (
  | { kind: 'algapay_cash_correction'; correction: AlgapayAdjustmentEffectRow; noteInvoiceId: string } & ConfirmedCash
  | { kind: 'algapay_repayment_reversal' } & ConfirmedCash
  | { kind: 'algapay_spendable_credit' }
);

export type AdjustmentAccountingResult =
  | { status: 'not_configured' }
  | { status: 'queued'; operationId: string };

/** Called only with confirmed financial records, inside the posting transaction. */
export async function queueAdjustmentAccounting(
  trx: Knex.Transaction,
  posting: ConfirmedAdjustmentPosting,
): Promise<AdjustmentAccountingResult> {
  const edition = process.env.EDITION?.toLowerCase();
  if (edition === 'community' || edition === 'ce') return { status: 'not_configured' };
  if (edition !== 'ee' && edition !== 'enterprise' && process.env.NEXT_PUBLIC_EDITION !== 'enterprise') {
    return { status: 'not_configured' };
  }

  const { persistAdjustmentAccounting } = await import('@enterprise/lib/billing/accountingSync/algapayAccounting');
  return persistAdjustmentAccounting(trx, posting);
}
