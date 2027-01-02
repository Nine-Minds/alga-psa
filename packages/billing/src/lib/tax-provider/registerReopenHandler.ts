/**
 * The queued `reopen` operation. Nothing registers on import: the worker calls
 * `registerTaxProviderReopenHandler()` when it starts.
 */
import { transitionTaxProviderDocument } from '../../repositories/taxProviderDocumentRepository';
import { registerTaxProviderOperationHandler, type TaxProviderOperationHandler } from './operationHandlers';
import type { TaxProviderReopenPayload } from './queueReopen';
import { getTaxProvider } from './registry';

/**
 * Safe to repeat: the provider's `reopen` is idempotent on a calculated
 * document, and the document row is only transitioned from `committed` back to
 * `calculated` for the version that was reopened. Provider errors reach the
 * worker, which retries retryable/unknown outcomes and stops locked or other
 * permanent refusals as `needs_attention`. The invoice and its document may be
 * gone, so the call takes all it needs from the operation.
 */
export const reopenTaxOperationHandler: TaxProviderOperationHandler = async ({ knex, tenant, operation }) => {
  const provider = await getTaxProvider(operation.provider, tenant);
  await provider.reopen({ documentCode: operation.documentCode });

  // Only the reopened version: a late reopen must not alter newer inputs, and
  // only from `committed` so a `pending` or `failed` document is never promoted.
  const { inputVersion } = (operation.payload ?? {}) as Partial<TaxProviderReopenPayload>;
  if (typeof inputVersion !== 'number') return;
  await transitionTaxProviderDocument(knex, tenant, operation.invoiceId, {
    from: ['committed'],
    to: 'calculated',
    inputVersion,
  });
};

/** Returns a function that removes the handler. */
export function registerTaxProviderReopenHandler(): () => void {
  return registerTaxProviderOperationHandler('reopen', reopenTaxOperationHandler);
}
