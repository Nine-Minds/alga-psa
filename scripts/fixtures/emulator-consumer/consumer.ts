/**
 * Program that another repository would write. `scripts/emulator-consumer-test.mjs`
 * installs the packed tarballs beside it, typechecks it and runs it.
 */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { EmulatorHost } from '@alga-psa/emulator-host';
import stripeEmulator from '@alga-psa/emulator-stripe';
import Stripe from 'stripe';

const secretKey = `sk_test_${'k'.repeat(48)}`;
const webhookSecret = `whsec_${'w'.repeat(48)}`;
const successUrl = 'http://127.0.0.1/success';

interface Delivery {
  body: Buffer;
  signature: string;
}

interface RunIds {
  sessionId: string;
  eventId: string;
}

async function run(seed: number): Promise<RunIds> {
  const deliveries: Delivery[] = [];
  const receiver = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    deliveries.push({ body: Buffer.concat(chunks), signature: String(req.headers['stripe-signature']) });
    res.writeHead(200).end();
  });
  receiver.listen(0, '127.0.0.1');
  await once(receiver, 'listening');

  const host = new EmulatorHost({ emulators: [stripeEmulator], controlPort: 0, ports: { stripe: 0 }, seed });
  try {
    const { controlPort, ports } = await host.start();
    const control = `http://127.0.0.1:${controlPort}`;

    const catalog = (await (await fetch(`${control}/control/catalog`)).json()) as {
      result: { emulators: Array<{ id: string }> };
    };
    assert.deepEqual(catalog.result.emulators.map((emulator) => emulator.id), ['stripe']);

    const consolePage = await fetch(`${control}/`);
    assert.equal(consolePage.status, 200);
    assert.match(await consolePage.text(), /<title>algasim console<\/title>/);

    const { port: receiverPort } = receiver.address() as AddressInfo;
    const seeded = await fetch(`${control}/control/stripe/seed/config`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ secretKey, webhookSecret, webhookTarget: `http://127.0.0.1:${receiverPort}/webhooks` }),
    });
    assert.equal(seeded.status, 200);

    const stripe = new Stripe(secretKey, { host: '127.0.0.1', port: ports.stripe, protocol: 'http' });
    const session = await stripe.checkout.sessions.create({
      mode: 'payment',
      line_items: [{ price_data: { currency: 'usd', unit_amount: 2500, product_data: { name: 'Consumer test' } }, quantity: 1 }],
      success_url: successUrl,
    });
    assert.ok(session.url, 'Checkout session has no url');

    const paid = await fetch(`${session.url}/pay`, { method: 'POST', redirect: 'manual' });
    assert.equal(paid.status, 303);
    assert.equal((await stripe.checkout.sessions.retrieve(session.id)).status, 'complete');

    assert.equal(deliveries.length, 1);
    const [{ body, signature }] = deliveries;
    const event = stripe.webhooks.constructEvent(body, signature, webhookSecret);
    assert.equal(event.type, 'checkout.session.completed');
    assert.throws(() => stripe.webhooks.constructEvent(body, signature, 'whsec_algasim'), /signature/i);

    return { sessionId: session.id, eventId: event.id };
  } finally {
    await host.stop();
    receiver.closeAllConnections();
    receiver.close();
  }
}

const first = await run(1);
const replay = await run(1);
const other = await run(2);

assert.deepEqual(replay, first, 'the same seed must repeat the session and event ids');
assert.notEqual(other.sessionId, first.sessionId);
assert.notEqual(other.eventId, first.eventId);
console.log('consumer program passed', { first, other });
