import type { Knex } from 'knex';

// Knex emits this after the autocommit INSERT has succeeded. Rejecting here
// simulates loss of the worker before it can begin the provider read.
export async function interruptStripeCheckoutRead<T>(knex: Knex, deliver: () => Promise<T>): Promise<T> {
  const interrupt = (_response: unknown, query: { method: string; bindings?: unknown[] }) => {
    if (query.method === 'insert' && query.bindings?.includes('psa.checkout.credit_recovery_read')) {
      throw new Error('T022 interrupted after reserving a Checkout read');
    }
  };
  knex.client.on('query-response', interrupt);
  try {
    return await deliver();
  } finally {
    knex.client.removeListener('query-response', interrupt);
  }
}
