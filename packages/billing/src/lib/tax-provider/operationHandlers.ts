/**
 * What performs each queued operation. The slice that owns an operation
 * registers its handler; the queue worker looks it up.
 */
import type { Knex } from 'knex';
import type { TaxProviderOperation, TaxProviderOperationType } from '../../repositories/taxProviderOperationRepository';

export interface TaxProviderOperationContext {
  /** Not a transaction: a handler calls the provider without holding locks. */
  knex: Knex;
  tenant: string;
  /** The claimed row. The invoice and its document row may no longer exist. */
  operation: TaxProviderOperation;
}

/** Resolves when the work is done; rejects with a `TaxProviderError` otherwise. */
export type TaxProviderOperationHandler = (context: TaxProviderOperationContext) => Promise<void>;

// On globalThis because a bundler may load this module more than once.
const HANDLERS_KEY = Symbol.for('alga.billing.taxProviderOperationHandlers');

function handlers(): Map<TaxProviderOperationType, TaxProviderOperationHandler> {
  const holder = globalThis as typeof globalThis & {
    [HANDLERS_KEY]?: Map<TaxProviderOperationType, TaxProviderOperationHandler>;
  };
  return (holder[HANDLERS_KEY] ??= new Map());
}

/** Sets the handler for an operation, and returns a function that removes it. */
export function registerTaxProviderOperationHandler(
  operation: TaxProviderOperationType,
  handler: TaxProviderOperationHandler,
): () => void {
  handlers().set(operation, handler);
  return () => {
    if (handlers().get(operation) === handler) handlers().delete(operation);
  };
}

export function getTaxProviderOperationHandler(
  operation: TaxProviderOperationType,
): TaxProviderOperationHandler | null {
  return handlers().get(operation) ?? null;
}
