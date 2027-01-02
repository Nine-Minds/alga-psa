/**
 * The queued `void` operation. Nothing registers on import: the worker calls
 * `registerTaxProviderVoidHandler()` when it starts.
 */
import { transitionTaxProviderDocument } from '../../repositories/taxProviderDocumentRepository';
import { registerTaxProviderOperationHandler, type TaxProviderOperationHandler } from './operationHandlers';
import type { TaxProviderVoidPayload } from './queueVoid';
import { getTaxProvider } from './registry';

/**
 * Safe to repeat: the provider's `void` is, and succeeds when the document is
 * already voided or was never received. The invoice and its document may be
 * gone after a delete, so the call takes all it needs from the operation.
 * Provider errors reach the worker (`locked` stops as `needs_attention` without
 * marking the document voided; retryable and unknown outcomes retry).
 */
export const voidTaxOperationHandler: TaxProviderOperationHandler = async ({ knex, tenant, operation }) => {
  const payload = (operation.payload ?? {}) as Partial<TaxProviderVoidPayload>;
  const reason = payload.reason === 'deleted' ? 'deleted' : 'voided';
  const provider = await getTaxProvider(operation.provider, tenant);
  await provider.void({ documentCode: operation.documentCode, reason });

  await transitionTaxProviderDocument(knex, tenant, operation.invoiceId, {
    from: ['pending', 'calculated', 'failed', 'committed'],
    to: 'voided',
    lastError: null,
  });
};

/** Returns a function that removes the handler. */
export function registerTaxProviderVoidHandler(): () => void {
  return registerTaxProviderOperationHandler('void', voidTaxOperationHandler);
}
