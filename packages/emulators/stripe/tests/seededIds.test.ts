import { EmulatorHost } from '@alga-psa/emulator-host';
import Stripe from 'stripe';
import { describe, expect, it } from 'vitest';
import stripeEmulator from '../src/index';

interface RunIds {
  sessionId: string;
  eventId: string;
}

/** Starts a fresh host with `seed`, completes one Checkout session and returns its IDs. */
async function completeOneSession(seed: number): Promise<RunIds> {
  const host = new EmulatorHost({
    emulators: [stripeEmulator],
    controlPort: 0,
    ports: { stripe: 0 },
    seed,
    log: () => {},
  });
  try {
    const { ports } = await host.start();
    const stripe = new Stripe('sk_test_algasim', { host: '127.0.0.1', port: ports.stripe, protocol: 'http' });
    const session = await stripe.checkout.sessions.create({
      mode: 'payment',
      line_items: [{ price_data: { currency: 'usd', unit_amount: 900, product_data: { name: 'Seed test' } }, quantity: 1 }],
      success_url: 'http://127.0.0.1/success',
    });
    const completed = (await host
      .instance('stripe')
      .controls.runAction('complete-session', { sessionId: session.id })) as { eventId: string };
    return { sessionId: session.id, eventId: completed.eventId };
  } finally {
    await host.stop();
  }
}

/** A webhook receiver that keeps its database between runs and drops events it has seen. */
function deduplicatingReceiver() {
  const seen = new Set<string>();
  return (eventId: string): 'processed' | 'dropped' => {
    if (seen.has(eventId)) return 'dropped';
    seen.add(eventId);
    return 'processed';
  };
}

describe('seeded Stripe ids', () => {
  it('repeats ids for the same seed and changes them for another seed', async () => {
    const first = await completeOneSession(1);
    const replay = await completeOneSession(1);
    const other = await completeOneSession(2);

    expect(replay).toEqual(first);
    expect(other.sessionId).not.toBe(first.sessionId);
    expect(other.eventId).not.toBe(first.eventId);

    const receive = deduplicatingReceiver();
    expect(receive(first.eventId)).toBe('processed');
    expect(receive(replay.eventId)).toBe('dropped');
    expect(receive(other.eventId)).toBe('processed');
  });
});
