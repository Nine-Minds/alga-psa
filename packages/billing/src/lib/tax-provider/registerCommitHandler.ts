/**
 * The queued `commit` operation. Nothing registers on import: the worker calls
 * `registerTaxProviderCommitHandler()` when it starts.
 */
import { transitionTaxProviderDocument } from '../../repositories/taxProviderDocumentRepository';
import { registerTaxProviderOperationHandler, type TaxProviderOperationHandler } from './operationHandlers';
import type { TaxProviderCommitPayload } from './queueCommit';
import { getTaxProvider } from './registry';

/**
 * Safe to repeat: the provider's `commit` is, and the document is written only
 * after it answers. Provider errors reach the worker, which retries them. The
 * invoice and its document may be gone, so the call takes all it needs from the
 * operation.
 */
export const commitTaxOperationHandler: TaxProviderOperationHandler = async ({ knex, tenant, operation }) => {
  const provider = await getTaxProvider(operation.provider, tenant);
  await provider.commit({ documentCode: operation.documentCode });

  // Only the finalized version: a late commit must not mark newer inputs.
  const { inputVersion } = (operation.payload ?? {}) as Partial<TaxProviderCommitPayload>;
  if (typeof inputVersion !== 'number') return;
  await transitionTaxProviderDocument(knex, tenant, operation.invoiceId, {
    from: ['calculated'],
    to: 'committed',
    inputVersion,
  });
};

/** Returns a function that removes the handler. */
export function registerTaxProviderCommitHandler(): () => void {
  return registerTaxProviderOperationHandler('commit', commitTaxOperationHandler);
}
