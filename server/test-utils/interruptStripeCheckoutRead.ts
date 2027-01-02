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
  const interrupt = (_response: unknown, query: { method: string; sql: string; bindings?: unknown[] }) => {
    if (interrupted || query.method !== method || !query.bindings?.includes('psa.checkout.credit_recovery_read')) return;
    // Receipt selectors include the scheduled type even when looking for a
    // signed expiration. Match only the reader acquiring ownership.
    if (boundary === 'ownership' && !/\bfor (?:key share|update)\b/i.test(query.sql)) return;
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

// Reject any attempt to re-arm the marker after the interrupted autocommit.
// A worker that loses its owning transaction cannot make that write either.
export async function loseStripeCheckoutReadOwner<T>(
  db: Knex,
  knex: Knex,
  deliver: () => Promise<T>,
): Promise<T> {
  await db.raw(`
    CREATE FUNCTION lose_stripe_checkout_read_owner() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'T022 lost Checkout receipt owner'; END; $$;
    CREATE TRIGGER lose_stripe_checkout_read_owner BEFORE UPDATE ON payment_webhook_events
    FOR EACH ROW WHEN (
      NEW.event_type = 'psa.checkout.credit_recovery_read'
      AND OLD.event_data->>'checkout_expiration_before_provider' IS NULL
      AND NEW.event_data->>'checkout_expiration_before_provider' = 'true'
    ) EXECUTE FUNCTION lose_stripe_checkout_read_owner();
  `);
  try {
    return await interruptStripeCheckoutRead(knex, deliver, 'marker acknowledgement');
  } finally {
    await db.raw('DROP FUNCTION lose_stripe_checkout_read_owner() CASCADE');
  }
}
