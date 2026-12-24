import type { Knex } from 'knex';

// Interrupt the worker after the reservation commits or after the ownership
// query acquires the receipt lock, before it can contact Stripe.
export async function interruptStripeCheckoutRead<T>(
  knex: Knex,
  deliver: () => Promise<T>,
  boundary: 'reservation' | 'ownership' = 'reservation',
): Promise<T> {
  const method = boundary === 'ownership' ? 'first' : 'insert';
  const interrupt = (_response: unknown, query: { method: string; bindings?: unknown[] }) => {
    if (query.method === method && query.bindings?.includes('psa.checkout.credit_recovery_read')) {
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
