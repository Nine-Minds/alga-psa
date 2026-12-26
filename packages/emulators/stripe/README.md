# @alga-psa/emulator-stripe

An emulator for the part of the Stripe API behind customers and Checkout, with
signed webhooks. It runs inside your test process, so you need no Stripe
account, container or registry login.

It covers a subset of Stripe. See [What is emulated](#what-is-emulated) before
you rely on it.

## Install

```bash
npm install --save-dev @alga-psa/emulator-host @alga-psa/emulator-stripe
```

Both packages need Node 22.12 or later and are ES modules. They are released
together at the same version. Upgrade both at once: two copies of the host in one
install turn control API client errors into HTTP 500.

## Start it in-process

```ts
import { randomInt } from 'node:crypto';
import { EmulatorHost } from '@alga-psa/emulator-host';
import stripeEmulator from '@alga-psa/emulator-stripe';

const secretKey = `sk_test_${'x'.repeat(32)}`; // placeholders: use your own
const webhookSecret = `whsec_${'x'.repeat(32)}`;

const seed = randomInt(1, 2 ** 31);
console.log(`Stripe emulator seed: ${seed}`);

const host = new EmulatorHost({
  emulators: [stripeEmulator],
  controlPort: 0, // 0 picks a free port
  ports: { stripe: 0 },
  seed,
});
const { controlPort, ports } = await host.start();

await host.instance('stripe').controls.runSeeder('config', {
  secretKey,
  webhookSecret,
  webhookTarget: 'http://127.0.0.1:3000/webhooks/stripe',
});

// Run your tests here.

await host.stop();
```

From another process, or a test written in another language, send the same
configuration to the control API:

```bash
curl -X POST "http://127.0.0.1:$CONTROL_PORT/control/stripe/seed/config" \
  -H 'content-type: application/json' \
  -d '{"secretKey":"<your key>","webhookSecret":"<your secret>","webhookTarget":"http://127.0.0.1:3000/webhooks/stripe"}'
```

`http://127.0.0.1:<controlPort>/` serves a console that lists every control and
shows emulator state.

## Point the Stripe SDK at it

```ts
import Stripe from 'stripe';

const stripe = new Stripe(secretKey, {
  host: '127.0.0.1',
  port: ports.stripe,
  protocol: 'http',
});
```

Your application needs the same three options, and the same two secrets, in its
test configuration.

## Complete a Checkout session

`session.url` is a simulated Checkout page with Pay, Decline and Cancel buttons.
A browser test can click them. Without a browser, post to the page:

```ts
const session = await stripe.checkout.sessions.create({
  mode: 'payment',
  line_items: [{ price_data: { currency: 'usd', unit_amount: 2500, product_data: { name: 'Invoice' } }, quantity: 1 }],
  success_url: 'http://127.0.0.1:3000/paid?session_id={CHECKOUT_SESSION_ID}',
});

await fetch(`${session.url}/pay`, { method: 'POST', redirect: 'manual' }); // 303 to success_url
```

The emulator delivers `checkout.session.completed` to your webhook target before
it answers, so the handler has already run when `fetch` returns. Verify the
delivery as you would with Stripe:

```ts
const event = stripe.webhooks.constructEvent(rawBody, request.headers['stripe-signature'], webhookSecret);
```

The control API has actions for the other outcomes: `complete-session`,
`fail-session`, `expire-session` and `redeliver-event`. Call them with
`POST /control/stripe/actions/<name>`, or in-process:

```ts
await host.instance('stripe').controls.runAction('fail-session', { sessionId: session.id });
```

## The `config` seeder

- `webhookTarget` adds a target. It does not replace earlier ones.
- Responses mask both secrets, so keep your own copies.
- Omitting `hostedBaseUrl` clears any earlier value. Set it when the browser
  reaches the emulator at a different address from your server.
- `reset` (`POST /control/stripe/reset`) restores the default secrets and removes
  all targets. Seed again after it.

## Two traps

**Seeded IDs repeat.** IDs come from the host's seeded generator, and the default
seed is always 1. Two fresh hosts with the same seed and the same calls emit the
same session and event IDs. A webhook receiver that deduplicates on event ID and
keeps its database treats the second run as a replay and does nothing. Give each
run its own seed, and log it so you can reproduce a failure.

**The default secrets are short.** `sk_test_algasim` and `whsec_algasim` are
shorter than some format checks accept. Set longer ones through `config`, and
use the same values in your application.

## What is emulated

| Area | Stripe API calls |
| --- | --- |
| Customers | create, list, retrieve |
| Checkout sessions | create, retrieve, list, expire |
| Products and prices | retrieve (create them with the `product` and `price` seeders) |
| Subscriptions | list, retrieve, update, cancel (create them through Checkout or the `subscription` seeder) |
| Invoices | proration preview |
| Webhook endpoints | create, list, retrieve, update, delete (`connect` scoping supported) |
| Connect accounts | create, list, retrieve (incl. `GET /v1/account` and `Stripe-Account`), update, delete, reject, login links |
| Connect capabilities | list, retrieve, update (`capability.updated` + `account.updated` webhooks) |
| AccountLinks | create (`account_onboarding` / `account_update`), single-use 5-minute hosted onboarding with `return_url` & `refresh_url` |

Refunds, disputes and payouts are not emulated. Calls outside this table
fail.

## Network access

The vendor and control ports have no access control and listen on all network
interfaces. Run the emulator only on trusted networks.

## License

[AGPL-3.0-only](https://www.gnu.org/licenses/agpl-3.0.html). The full text is in
the `LICENSE` file in this package.

## Source

[packages/emulators/stripe](https://github.com/Nine-Minds/alga-psa/tree/main/packages/emulators/stripe)
in the alga-psa repository.
