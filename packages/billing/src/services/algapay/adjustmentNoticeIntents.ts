/**
 * The intent to tell a client about a refund or refund credit change. Each call
 * joins the transaction that commits the change, so a rollback leaves nothing
 * behind. It makes no network, mail or flag calls; the notice job does those
 * after commit.
 */
import { randomUUID } from 'node:crypto';
import { tenantDb } from '@alga-psa/db';
import type { Knex } from 'knex';

export const ALGAPAY_ADJUSTMENT_NOTICES = 'algapay_adjustment_notices';
export const ALGAPAY_ADJUSTMENT_NOTICE_DELIVERIES = 'algapay_adjustment_notice_deliveries';

export type AdjustmentNoticeKind =
  | 'refund_pending'
  | 'funds_returned'
  | 'refund_failed'
  | 'credit_available'
  | 'credit_failed'
  | 'credit_used'
  | 'credit_restored'
  | 'repayment_due'
  | 'repayment_requested';

export interface AdjustmentNoticeIntent {
  adjustmentId: string;
  kind: AdjustmentNoticeKind;
  /** What makes this change new: an attempt, leg, allocation or command id. */
  subjectId: string;
  amountMinor: number;
  legId?: string;
  attemptId?: string;
  /** The invoice that used, or gave back, the credit. */
  targetInvoiceId?: string;
}

export const adjustmentNoticeStateKey = (kind: AdjustmentNoticeKind, subjectId: string) => `${kind}:${subjectId}`;

export async function recordAdjustmentNotices(
  trx: Knex.Transaction,
  tenant: string,
  intents: readonly AdjustmentNoticeIntent[],
): Promise<void> {
  if (!intents.length) return;
  const db = tenantDb(trx, tenant);
  // Changes that commit together become one message.
  const { rows } = await trx.raw('SELECT txid_current()::text AS batch_key');

  for (const intent of intents) {
    // Kept on the notice because deleting the invoice restores its credit.
    const target = intent.targetInvoiceId
      ? await db.table('invoices').where({ invoice_id: intent.targetInvoiceId }).first('invoice_number')
      : undefined;
    await db.table(ALGAPAY_ADJUSTMENT_NOTICES)
      .insert({
        tenant,
        notice_id: randomUUID(),
        adjustment_id: intent.adjustmentId,
        state_key: adjustmentNoticeStateKey(intent.kind, intent.subjectId),
        kind: intent.kind,
        batch_key: rows[0].batch_key,
        leg_id: intent.legId ?? null,
        attempt_id: intent.attemptId ?? null,
        amount_minor: intent.amountMinor,
        target_invoice_id: intent.targetInvoiceId ?? null,
        target_invoice_number: target?.invoice_number ?? null,
      })
      .onConflict(['tenant', 'adjustment_id', 'state_key'])
      .ignore();
  }
}

/** One credit application or restoration can span several legs of one adjustment. */
export function creditNoticesByAdjustment(
  kind: 'credit_used' | 'credit_restored',
  subjectId: string,
  targetInvoiceId: string,
  draws: ReadonlyArray<{ adjustment_id: string; amount_minor: number | string | bigint }>,
): AdjustmentNoticeIntent[] {
  const totals = new Map<string, number>();
  for (const draw of draws) {
    totals.set(draw.adjustment_id, (totals.get(draw.adjustment_id) ?? 0) + Number(draw.amount_minor));
  }
  return [...totals].map(([adjustmentId, amountMinor]) => ({
    adjustmentId, kind, subjectId, amountMinor, targetInvoiceId,
  }));
}
