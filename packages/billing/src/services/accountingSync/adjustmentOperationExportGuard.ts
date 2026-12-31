import type { Knex } from 'knex';
import { validate as isUuid } from 'uuid';
import { tenantDb } from '@alga-psa/db';
import type { AccountingSyncOperation } from './accountingSync.types';
import { findAdjustmentCreditNotes } from './adjustmentDocumentExportGuard';
import type { SyncOperationsRepository } from './syncOperationsRepository';

export async function isAdjustmentPayment(knex: Knex, tenant: string, paymentId: string): Promise<boolean> {
  if (!isUuid(paymentId)) return false;
  return Boolean(await tenantDb(knex, tenant).table('algapay_adjustment_effects')
    .where({ effect_kind: 'cash_reversal', reversal_payment_id: paymentId }).first('effect_id'));
}

/** The source note or exact allocation proves ownership, including old producer keys. */
export async function isAdjustmentCreditApplication(
  knex: Knex, tenant: string, allocationId: string, noteId?: string,
): Promise<boolean> {
  if (noteId && isUuid(noteId) && (await findAdjustmentCreditNotes(knex, tenant, [noteId])).has(noteId)) return true;
  // A single allocation may contain both refund and unrelated credit draws.
  // With a specific source note, the source above is authoritative.
  if (noteId || !isUuid(allocationId)) return false;
  return Boolean(await tenantDb(knex, tenant).table('algapay_adjustment_effects')
    .whereIn('effect_kind', ['consumed_adjustment', 'credit_application'])
    .where({ credit_allocation_id: allocationId }).first('effect_id'));
}

export async function omitRepresentedOperations(
  knex: Knex, tenant: string, ops: SyncOperationsRepository, pending: AccountingSyncOperation[],
): Promise<AccountingSyncOperation[]> {
  const deliverable: AccountingSyncOperation[] = [];
  for (const op of pending) {
    let represented = false;
    if (op.operation === 'export_credit_memo' && isUuid(op.alga_entity_id)) {
      represented = (await findAdjustmentCreditNotes(knex, tenant, [op.alga_entity_id])).has(op.alga_entity_id);
    } else if (op.operation === 'record_payment') {
      represented = await isAdjustmentPayment(knex, tenant, op.alga_entity_id);
    } else if (op.operation === 'apply_credit') {
      const note = op.payload?.creditNoteInvoiceId;
      represented = await isAdjustmentCreditApplication(knex, tenant, op.alga_entity_id,
        typeof note === 'string' ? note : undefined);
    }
    if (represented) await ops.skipRepresentedOperation(tenant, op.op_id);
    else deliverable.push(op);
  }
  return deliverable;
}
