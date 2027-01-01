import { hasAlgaPayExternalRefundHold } from './externalRefundHold';
import type { AlgaPayCommandExecutionResult, AlgaPayCommandHandlerContext } from './syncRegistryCore';

// Kept apart from the hold lookup: the Temporal worker compiles that lookup, and must not pull in the sync registry.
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
