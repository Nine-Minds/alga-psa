# @alga-psa/emulator-stripe

An emulator for the part of the Stripe API behind customers, Checkout, saved
payment methods and payment corrections, with signed webhooks. It runs inside your test process, so you need no Stripe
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

## Refund a charge

Charges come from the `charge` seeder, on a connected account or on the platform.
Actions change them and send the webhooks.

```ts
const { controls } = host.instance('stripe');
await controls.runSeeder('account', { id: 'acct_merchant', state: 'ready' });
const charge = (await controls.runSeeder('charge', {
  account: 'acct_merchant',
  amount: 10_000,
  applicationFeeAmount: 500,
})) as { id: string };

const { object: refund } = (await controls.runAction('create-refund', {
  chargeId: charge.id,
  amount: 2500,
})) as { object: { id: string } };

await stripe.refunds.retrieve(refund.id, { expand: ['balance_transaction'] }, { stripeAccount: 'acct_merchant' });
```

A connected-account endpoint (`connect: true`) or a `config` target receives
`refund.created` and `charge.refunded`, both with `event.account`.

## Saved payment methods

`POST /v1/setup_intents` supports immediate confirmation (`confirm: true`) for
`card` and `us_bank_account`, from a `confirmation_token` or a `payment_method`.
A customer must belong to the account the request names.

These test methods work without seeding, and each confirmation yields a new
`pm_`: `pm_card_visa`, `pm_card_mastercard`, `pm_card_visa_chargeDeclined`,
`pm_card_visa_chargeDeclinedInsufficientFunds`,
`pm_card_chargeDeclinedExpiredCard`, `pm_card_authenticationRequired` and
`pm_usBankAccount_success`. For other cases, seed a method or token with an
`outcome` of `succeed`, `decline`, `authenticate` or `microdeposits`.

For authentication and microdeposits, `redirect_to_url.url` and
`hosted_verification_url` point to a page on the emulator with success and
failure buttons. Card authentication then redirects to `return_url`. Without a
browser, use `complete-setup-intent`. No `setup_intent.*` or `payment_method.*`
webhooks are sent.

`Idempotency-Key` is honoured on `POST /v1/customers` and
`POST /v1/setup_intents`, per account. Keys last until `reset`.

## Controls for saved methods and corrections

Seeders are silent. Every action returns `{ object, eventIds }`. Actions that
send webhooks take `deliver` (default `true`); with `false` the events are only
stored, and `redeliver-event` can send them in any order. An impossible change is
rejected and changes nothing.

| Seeder | Creates |
| --- | --- |
| `payment-method` | A card or bank account with an outcome, optionally attached to a customer |
| `confirmation-token` | A single-use token with an outcome and optional mandate acceptance |
| `charge` | A settled charge, its balance transaction and an optional application fee |
| `customer` | As before, with an optional `account` |

| Action | Webhooks, in order |
| --- | --- |
| `complete-setup-intent` | none |
| `create-refund` | `refund.created`, `charge.refunded` |
| `update-refund` | `refund.updated`, `charge.refund.updated`, then `refund.failed` for a failure |
| `create-dispute` | `charge.dispute.created`, then `charge.dispute.funds_withdrawn` unless it is an inquiry |
| `update-dispute`, open status or evidence | `charge.dispute.updated`, then `charge.dispute.funds_withdrawn` when an inquiry escalates |
| `update-dispute` to `won` | `charge.dispute.funds_reinstated` (if funds were withdrawn), `charge.dispute.closed` |
| `update-dispute` to `lost` or `warning_closed` | `charge.dispute.closed` |
| `return-ach-charge` | see below |
| `refund-application-fee` | `application_fee.refunded` |
| `update-application-fee-refund` | `application_fee.refund.updated` |

A late ACH return has two modes:

- `dispute` (default): a `lost` dispute, as Stripe documents for an ACH debit
  that fails after it succeeded. The charge stays `succeeded` with
  `disputed: true`. Sends `charge.dispute.created`,
  `charge.dispute.funds_withdrawn` and `charge.dispute.closed`.
- `charge_failed`: the charge becomes `failed`. Takes `returnFee` or
  `processorFeeRefund`, not both. Sends `charge.failed`.

`charge.returned` is never sent. It is not a Stripe event type.

State views: `payment-methods`, `confirmation-tokens`, `setup-intents`,
`charges`, `refunds`, `disputes`, `application-fees` and `balance-transactions`.
`owningAccount` is `null` for the platform. The `operation-fault` control also
accepts `setup_intents.create`, `setup_intents.retrieve`,
`payment_methods.retrieve`, `refunds.retrieve`, `charges.retrieve`,
`disputes.retrieve`, `application_fees.retrieve`,
`application_fees.refunds.retrieve` and `balance_transactions.retrieve`.

## What is emulated

| Area | Stripe API calls |
| --- | --- |
| Customers | create (email optional), list, retrieve |
| SetupIntents | create with immediate confirmation, retrieve; card and US bank account |
| Payment methods | retrieve (create them with the `payment-method` seeder) |
| Charges, refunds, disputes | retrieve on a connected account (create them with the `charge` seeder and actions) |
| Application fees and fee refunds | retrieve on the platform |
| Balance transactions | retrieve |
| Checkout sessions | create, retrieve, list, expire |
| Products and prices | retrieve (create them with the `product` and `price` seeders) |
| Subscriptions | list, retrieve, update, cancel (create them through Checkout or the `subscription` seeder) |
| Invoices | proration preview |
| Webhook endpoints | create, list, retrieve, update, delete (`connect` scoping supported) |
| Connect accounts | create, list, retrieve (incl. `GET /v1/account` and `Stripe-Account`), update, delete, reject, login links |
| Connect capabilities | list, retrieve, update (`capability.updated` + `account.updated` webhooks) |
| AccountLinks | create (`account_onboarding` / `account_update`), single-use 5-minute hosted onboarding with `return_url` & `refresh_url` |

Payouts, PaymentIntent calls and creating refunds through the API are not
emulated. Calls outside this table fail.

Refunds, charges and disputes are read with `Stripe-Account`. Application fees
and their refunds belong to the platform: read them without it, and their
webhooks have no `event.account`. Older routes, such as subscriptions, Checkout
and customer reads, ignore the header.

A refund of a charge never refunds its application fee. ACH charges use `py_`
ids and ACH refunds `pyr_`; `charge` and `create-refund` accept an `id` if your
code expects another prefix.

### Behaviour chosen by the emulator

Stripe's documentation does not settle these, and they have not been checked
against a Stripe sandbox. Do not treat them as evidence of what Stripe does:

- A failed or canceled refund lowers the charge's `amount_refunded` again.
- A failed or canceled refund records a balance transaction of type and category
  `refund_failure`. A `charge_failed` ACH return records type
  `payment_failure_refund` with category `charge_failure`.
- Default fees are 2.9% + 30 for cards, 0.8% capped at 500 for ACH, and 1500 per
  dispute, in minor units. Every fee can be overridden.
- A charge cannot be refunded while it has a dispute that is neither an inquiry
  nor `won`.

## Network access

The vendor and control ports have no access control and listen on all network
interfaces. Run the emulator only on trusted networks.

## License

[AGPL-3.0-only](https://www.gnu.org/licenses/agpl-3.0.html). The full text is in
the `LICENSE` file in this package.

## Source

[packages/emulators/stripe](https://github.com/Nine-Minds/alga-psa/tree/main/packages/emulators/stripe)
in the alga-psa repository.
