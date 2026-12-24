import type { Knex } from 'knex';

// Interrupt the worker at the specified database acknowledgement, before it
// can contact Stripe.
export async function interruptStripeCheckoutRead<T>(
  knex: Knex,
  deliver: () => Promise<T>,
  boundary: 'reservation' | 'ownership' | 'marker acknowledgement' = 'reservation',
): Promise<T> {
  const method = boundary === 'marker acknowledgement' ? 'update' : boundary === 'ownership' ? 'first' : 'insert';
  let interrupted = false;
  const interrupt = (_response: unknown, query: { method: string; bindings?: unknown[] }) => {
    if (interrupted || query.method !== method || !query.bindings?.includes('psa.checkout.credit_recovery_read')) return;
    // Match the autocommit removal, after PostgreSQL changes the durable row.
    if (boundary === 'marker acknowledgement' && !query.bindings.includes('checkout_expiration_before_provider')) return;
    interrupted = true;
    throw new Error(`T022 interrupted Checkout read at ${boundary}`);
  };
  knex.client.on('query-response', interrupt);
  try {
    const response = await deliver();
    if (!interrupted) throw new Error(`Checkout interruption did not reach ${boundary}`);
    return response;
  } finally {
    knex.client.removeListener('query-response', interrupt);
  }
}
