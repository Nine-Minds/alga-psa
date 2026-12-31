import type { Knex } from 'knex';
import { algapayTables } from '@alga-psa/db';
import type { AlgaPayCommandExecutionResult, AlgaPayCommandHandlerContext } from './syncRegistryCore';

/**
 * A refund issued outside Alga holds collection on its invoice until finance
 * resolves the review item. The open review item is the hold: no second flag is
 * stored, so status reads and snapshot repair cannot clear it, and resolving one
 * item releases only that refund's hold.
 *
 * Reads are deliberately independent of the `alga-pay` flag. Turning the flag
 * off stops new holds; it does not release accepted ones.
 */
const EXTERNAL_REFUND_DEDUPE_PREFIX = 'external_refund:';

/** Review-queue kind for the hold. The dedupe prefix tells it apart from other `other` items. */
export const EXTERNAL_REFUND_CONFLICT_KIND = 'other';

export function externalRefundDedupeKey(transactionId: string): string {
  return `${EXTERNAL_REFUND_DEDUPE_PREFIX}${transactionId}`;
}

export async function hasAlgaPayExternalRefundHold(
  conn: Knex | Knex.Transaction,
  tenant: string,
  invoiceId: string,
): Promise<boolean> {
  return Boolean(await algapayTables(conn, tenant)
    .reconciliationDiscrepancies()
    .where({ invoice_id: invoiceId, conflict_kind: EXTERNAL_REFUND_CONFLICT_KIND })
    .where('dedupe_key', 'like', `${EXTERNAL_REFUND_DEDUPE_PREFIX}%`)
    .whereNot('status', 'resolved')
    .first('discrepancy_id'));
}

const HELD_COMMAND_RETRY_MS = 60_000;

/**
 * Keeps a publish, amend or renew queued, unsent, while its invoice is held so
 * AlgaPay is never asked for the restored amount. Returns null when not held.
 */
export async function deferWhileExternalRefundHeld(
  ctx: AlgaPayCommandHandlerContext,
  invoiceId: string,
): Promise<AlgaPayCommandExecutionResult | null> {
  const held = await ctx.store.connectionTransaction(ctx.tenant, ctx.connectionId, async tx =>
    tx.knexTx ? hasAlgaPayExternalRefundHold(tx.knexTx, ctx.tenant, invoiceId) : false);
  return held
    ? { outcome: 'defer', errorCode: 'external_refund_held', delayMs: HELD_COMMAND_RETRY_MS }
    : null;
}
