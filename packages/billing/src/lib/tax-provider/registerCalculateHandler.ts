/**
 * The queued `calculate` operation. Nothing registers on import: the worker
 * calls `registerTaxProviderCalculateHandler()` when it starts.
 */
import { calculateInvoiceTaxNow } from './calculateInvoiceTaxNow';
import { TaxProviderError } from './errors';
import { registerTaxProviderOperationHandler, type TaxProviderOperationHandler } from './operationHandlers';

/** Rejects so the queue can retry; resolves when there is nothing left to do. */
export const calculateTaxOperationHandler: TaxProviderOperationHandler = async ({ knex, tenant, operation }) => {
  const result = await calculateInvoiceTaxNow(knex, tenant, operation.invoiceId);
  if (result.status !== 'failed') return;
  throw new TaxProviderError(result.message, {
    reason: result.reason,
    retryable: result.kind !== 'needs_attention',
    ambiguous: result.kind === 'unknown_outcome',
    retryAfterMs: result.retryAfterMs,
  });
};

/** Returns a function that removes the handler. */
export function registerTaxProviderCalculateHandler(): () => void {
  return registerTaxProviderOperationHandler('calculate', calculateTaxOperationHandler);
}
