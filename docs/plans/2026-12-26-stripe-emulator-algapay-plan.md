# Stripe emulator 0.3.0: saved payment methods, refunds, disputes and application fees

Status: plan only. Nothing here is implemented or published yet.

## Goal

AlgaPay can run its saved-method and correction flows against
`@alga-psa/emulator-stripe` instead of a mock in its own tests. The emulator
answers the calls AlgaPay makes, sends signed webhooks for each correction, and
gives a test one control call per state.

Done when every call, event and control in this plan has a test, the existing
emulator and consumer suites still pass, and both emulator packages are ready to
release as 0.3.0.

### Out of scope

- Payouts.
- `POST /v1/refunds`. Refunds are created by a control action only.
- Changes to the AlgaPay repository.
- `/v1/payment_intents`. AlgaPay's direct-charge adapter also creates, reads,
  lists and cancels PaymentIntents. The emulator will still answer 404 there
  (see [Open points](#open-points)).
- `setup_intent.*` and `payment_method.*` webhooks. AlgaPay's correction and
  setup code does not consume them.

## Sources

Shapes come from the Stripe SDK types in this repository (`stripe` 19.3.1, API
version `2025-10-29.clover`) and these pages:

- [ACH Direct Debit](https://docs.stripe.com/payments/ach-direct-debit)
- [Save ACH details](https://docs.stripe.com/payments/ach-direct-debit/set-up-payment)
- [Refunds](https://docs.stripe.com/refunds)
- [How disputes work](https://docs.stripe.com/disputes/how-disputes-work)
- [Direct charges](https://docs.stripe.com/connect/direct-charges)
- [Reporting categories](https://docs.stripe.com/reports/reporting-categories)
- [Idempotent requests](https://docs.stripe.com/api/idempotent_requests)
- [Test payment methods](https://docs.stripe.com/testing)

Where AlgaPay's mock and Stripe differ, the emulator follows Stripe.

## What the code does today

| Fact | Consequence |
| --- | --- |
| Objects live in unscoped maps; only `/v1/account` reads `Stripe-Account` | New objects need an owning account |
| `POST /v1/customers` answers 400 without `email` | AlgaPay creates customers with metadata only, so `email` must become optional |
| `Idempotency-Key` is ignored | A retried setup would create a second SetupIntent |
| `expandIncludes` reads `expand` and `expand[]` from the query only | AlgaPay sends `expand[0]` in a form body and nested paths in queries |
| `StripeWireError` has no `decline_code` or nested object | Card declines need both |
| `newId()` advances a counter and the seeded generator | An extra draw in an existing flow would change every later seeded ID |
| Checkout creates a PaymentIntent but no charge | Charges come only from the new seeder; Checkout stays as it is |
| `emitEvent()` accepts a fixed union of object types | The union grows |

## Decisions

1. **Follow Stripe over the mock.** A control parameter covers any case where a
   test needs a different value.
2. **Application fees belong to the platform.** Refunds, charges and disputes
   are read with `Stripe-Account`. Application fees and their refunds are read
   without it, and their webhooks carry no `account`. AlgaPay's adapter already
   calls them this way.
3. **A late ACH return has two modes.** Stripe documents a dispute for an ACH
   failure after success. AlgaPay also handles `charge.failed` on a settled
   charge. `return-ach-charge` supports both and defaults to `dispute`.
4. **`charge.returned` is never sent.** AlgaPay lists it, but it is not a Stripe
   event type.
5. **ACH refunds use the `pyr_` prefix and ACH charges use `py_`.** Tests can
   pass their own `id`.
6. **Existing calls stay unscoped.** Subscriptions, Checkout and customer reads
   keep ignoring `Stripe-Account`, because current consumers send it there.
7. **Seeders are silent; actions send webhooks.** This is the existing rule.

## 1. Code layout

| File | Change |
| --- | --- |
| `src/savedMethods.ts` (new) | Types, builders and state for payment methods, confirmation tokens, SetupIntents and mandates |
| `src/corrections.ts` (new) | Types, builders and state for charges, refunds, disputes, application fees, fee refunds and balance transactions |
| `src/operations.ts` (new) | One list of operation names, used by `wire.ts` and the `operation-fault` schema in `register.ts` |
| `src/core.ts` | Delegate to the new modules, clear them in `reset()`, extend `StripeWireError` and the `emitEvent` union, make customer email optional |
| `src/wire.ts` | Routes, account resolution, expand helper, idempotency |
| `src/register.ts` | Seeders, actions, state views, operation names |
| `src/index.ts` | Export the new public types |

The new modules receive the core's `newId`, `nowUnix` and `emitEvent`. They do
no I/O. Existing flows must not call `newId` more often than they do now.

## 2. Shared request handling

### Account scope

Every new object stores `account: string | null`, where `null` is the platform.
The field is internal and never serialized.

| Request | Answer |
| --- | --- |
| Header names a known account that owns the object | 200 |
| Object belongs to another account, or to the platform | 404 `resource_missing`, `No such <object>: '<id>'` |
| No header, object belongs to a connected account | 404 `resource_missing` |
| Header names an unknown account, on a new route | 403 `account_invalid` |
| Application-fee route with a connected account's header | 404 `resource_missing` |

`GET /v1/account` keeps its current 404 for an unknown account.

`POST /v1/customers` records the header's account in a side map and does not
reject unknown accounts. Only `/v1/setup_intents` enforces customer ownership.
Customer list and retrieve do not change.

### Expansion

One helper handles the new routes. It reads `expand[]`, `expand[0]` and repeated
`expand` from the query or the body. A path that names a non-expandable field
answers 400 `invalid_request_error`. References are ID strings unless expanded.
Existing routes keep `expandIncludes`.

| Route | Paths |
| --- | --- |
| `POST` and `GET /v1/setup_intents` | `payment_method`, `customer`, `mandate` |
| `GET /v1/refunds/:id` | `balance_transaction`, `failure_balance_transaction`, `charge` |
| `GET /v1/charges/:id` | `balance_transaction`, `failure_balance_transaction`, `refunds`, `refunds.data.balance_transaction` |
| `GET /v1/disputes/:id` | `charge` |
| `GET /v1/application_fees/:id` | `balance_transaction`, `refunds.data.balance_transaction` |
| `GET /v1/application_fees/:id/refunds/:id` | `balance_transaction` |

A charge omits `refunds` unless a path asks for it. An application fee always
includes its `refunds` list. `application_fee` on a charge stays an ID, because
the fee lives on the platform.

### Idempotency

Applies to `POST /v1/customers` and `POST /v1/setup_intents`. The store key is
account, path and `Idempotency-Key`.

- Same key and parameters: replay the saved status and body, including a 402,
  with `Idempotent-Replayed: true`.
- Same key, different parameters: 400 with type `idempotency_error`.
- Parameter validation failures and injected operation faults are not saved.
- `reset()` clears the store. Keys do not expire otherwise.

Compare parameters by a stable serialization of the parsed body.

### Errors

`StripeWireError` gains the `idempotency_error` type and optional `decline_code`
and `setup_intent`. `toEnvelope()` omits absent fields, so current envelopes do
not change.

## 3. Saved payment methods

### Customers

`POST /v1/customers` accepts a request without `email` and returns
`email: null`. The exported type becomes `string | null`. A supplied email
behaves as before.

### `POST /v1/setup_intents`

AlgaPay sends a form-encoded body with `Stripe-Account` and `Idempotency-Key`:

| Parameter | Rule |
| --- | --- |
| `customer` | Must belong to the account |
| `confirm` | Must be `true`; any other value answers 400 that says the emulator only supports immediate confirmation |
| `usage` | `off_session` (default) or `on_session` |
| `payment_method_types[]` | Exactly one of `card` or `us_bank_account` |
| `confirmation_token` or `payment_method` | Exactly one is required |
| `mandate_data[customer_acceptance]` | `type`, and for `online` both `ip_address` and `user_agent` |
| `return_url` | Optional absolute URL |
| `metadata`, `expand` | Optional |

An unknown or foreign object in the body answers 400 `resource_missing` with
`param`. It is not a 404, which is for the object in the path.

Confirmation steps:

1. Resolve the method. A confirmation token works once and yields a new `pm_`.
   A documented test method, such as `pm_card_visa`, also yields a new `pm_`.
2. Answer 400 if the type is not in `payment_method_types`, or if the method is
   attached to another customer.
3. For `us_bank_account`, require mandate acceptance from `mandate_data` or from
   the token. Answer 400 with `param: mandate_data` when it is missing.
4. Apply the method's outcome.

| Outcome | HTTP | Result |
| --- | --- | --- |
| `succeed` | 200 | `status: succeeded`; the method is attached to the customer |
| `decline` | 402 | `card_error` with `code`, optional `decline_code`, and `setup_intent` holding `requires_payment_method` and `last_setup_error` |
| `authenticate` (card) | 200 | `requires_action`; `redirect_to_url` with a `return_url`, otherwise `use_stripe_sdk` |
| `microdeposits` (ACH) | 200 | `requires_action`; `verify_with_microdeposits` with `arrival_date`, `hosted_verification_url` and `microdeposit_type` |

The response is a full SetupIntent as typed by the SDK: `object: setup_intent`,
a `seti_` ID, `client_secret` in the form `<id>_secret_<random>`,
`latest_attempt`, `livemode: false`, and null for unused nullable fields. A
successful ACH setup has a `mandate_` ID in `mandate`. A card setup has
`mandate: null`; AlgaPay's mock returns one, but its adapter accepts null.

### `GET /v1/setup_intents/:id`

AlgaPay does not call it today. It lets a test check the state after
`complete-setup-intent`.

### `GET /v1/payment_methods/:id`

Returns a full PaymentMethod, scoped to its account.

- `card`: `brand`, `display_brand`, `last4`, `exp_month`, `exp_year`,
  `fingerprint`, `funding`, `country`, `checks`, `networks`,
  `three_d_secure_usage`, `wallet`, and the other nullable SDK fields.
- `us_bank_account`: `bank_name`, `account_type`, `account_holder_type`,
  `last4`, `routing_number`, `fingerprint`, `networks`,
  `financial_connections_account`, `status_details`.

### Documented test methods

| Method | Outcome |
| --- | --- |
| `pm_card_visa`, `pm_card_mastercard` | `succeed` |
| `pm_card_visa_chargeDeclined` | `card_declined`, `generic_decline` |
| `pm_card_visa_chargeDeclinedInsufficientFunds` | `card_declined`, `insufficient_funds` |
| `pm_card_chargeDeclinedExpiredCard` | `expired_card`, no `decline_code` |
| `pm_card_authenticationRequired` | `authenticate` |
| `pm_usBankAccount_success` | `succeed` |

Other cases use the seeders below, which accept any `pm_` or `ctoken_` ID.

### Hosted step

`redirect_to_url.url` and `hosted_verification_url` point to a page on the
emulator's vendor port, outside `/v1`. It offers success and failure. Card
authentication then redirects to `return_url` with `setup_intent`,
`setup_intent_client_secret` and `redirect_status`. The
`complete-setup-intent` action does the same transition without a browser.

## 4. Correction reads

| Call | Scope | ID prefix |
| --- | --- | --- |
| `GET /v1/refunds/:id` | Connected account | `re_` for cards, `pyr_` for ACH |
| `GET /v1/charges/:id` | Connected account | `ch_` for cards, `py_` for ACH |
| `GET /v1/disputes/:id` | Connected account | `dp_` |
| `GET /v1/application_fees/:id` | Platform | `fee_` |
| `GET /v1/application_fees/:id/refunds/:id` | Platform | `fr_` |
| `GET /v1/balance_transactions/:id` | Owner of the source | `txn_` |

`GET /v1/balance_transactions/:id` is not in the original request. Without it an
unexpanded ID leads nowhere, and AlgaPay calls it when an expansion is missing.

Shape rules that are easy to miss:

- **Refund** has no `livemode`. It has `status`, `charge`, `payment_intent`,
  `reason`, `balance_transaction` and `destination_details`.
  `failure_reason` and `failure_balance_transaction` appear when it failed or
  was canceled.
- **Charge** has `status`, `paid`, `captured`, `amount_captured`,
  `amount_refunded`, `refunded`, `disputed`, `application_fee`,
  `application_fee_amount`, `failure_code`, `failure_message`, `outcome` and
  `payment_method_details`.
- **Dispute** embeds full objects in `balance_transactions`. It has
  `evidence_details`, `is_charge_refundable`, `reason` and `status`.
  `payment_method_details` is present for cards only, because the SDK has no ACH
  variant.
- **Application fee** has `account`, `charge`, `originating_transaction`,
  `amount_refunded`, `refunded`, `fee_source` and `refunds`.
- **Fee refund** has `fee` and no `livemode`.

### Balance transactions

`net` is always `amount - fee`.

| Cause | `amount` | `fee` | `type` | `reporting_category` |
| --- | --- | --- | --- | --- |
| Charge, card or ACH | + charge | processor fee plus application fee, split in `fee_details` | `charge` or `payment` | `charge` |
| Refund, card or ACH | − refund | 0 | `refund` or `payment_refund` | `refund` |
| Failed or canceled refund | + refund | 0 | `refund_failure` | `refund_failure` |
| Dispute withdrawal | − disputed | dispute fee | `adjustment` | `dispute` |
| Dispute reinstatement | + disputed | 0 | `adjustment` | `dispute_reversal` |
| ACH return, `charge_failed` mode | − charge | return fee | `payment_failure_refund` | `charge_failure` |
| Application fee | + fee | 0 | `application_fee` | `platform_earning` |
| Application-fee refund | − refund | 0 | `application_fee_refund` | `platform_earning_refund` |

Stripe does not return processing fees on a refund, so that fee defaults to 0.
A test can pass a negative fee to model a processor-fee refund. The default
processor fee is 2.9% plus 30 for cards, and 0.8% capped at 500 for ACH, in
cents. The default dispute fee is 1500. Every fee can be overridden.

## 5. Controls

Every action returns the changed object and the IDs of the events it sent. An
optional `deliver` defaults to `true`. With `false` the events are stored but not
sent, and `redeliver-event` can send them in any order. Actions reject impossible
transitions with an error and change nothing.

### Seeders

| Seeder | Creates |
| --- | --- |
| `payment-method` | A method with `id`, `account`, `type`, optional `customer`, card or bank details, and an outcome |
| `confirmation-token` | A token with `id`, `account`, method details, optional mandate acceptance, and an outcome |
| `charge` | A settled charge, its balance transaction and an optional application fee |

`charge` takes `account`, `method` (`card` or `us_bank_account`), `amount`,
`currency`, `applicationFeeAmount`, `processorFee`, `customer`, `paymentMethod`,
`metadata`, `created`, and optional `id`, `paymentIntentId` and
`applicationFeeId`. The PaymentIntent is an ID only. It is not added to the
`payment-intents` view. The existing `customer` seeder gains an optional
`account`.

### Actions and their webhooks

Events go out in the order shown.

| Action | Events | `data.object` |
| --- | --- | --- |
| `complete-setup-intent` | none | |
| `create-refund`, `pending` or `succeeded` | `refund.created`, `charge.refunded` | Refund, Charge |
| `update-refund` | `refund.updated`, `charge.refund.updated` | Refund |
| `update-refund` to `failed` | the two above, then `refund.failed` | Refund |
| `create-dispute` | `charge.dispute.created`, then `charge.dispute.funds_withdrawn` unless it is an inquiry | Dispute |
| `update-dispute`, status or evidence | `charge.dispute.updated` | Dispute |
| `update-dispute` to `won` | `charge.dispute.funds_reinstated`, `charge.dispute.closed` | Dispute |
| `update-dispute` to `lost` or `warning_closed` | `charge.dispute.closed` | Dispute |
| `return-ach-charge`, `dispute` mode | `charge.dispute.created`, `charge.dispute.funds_withdrawn`, `charge.dispute.closed` | Dispute |
| `return-ach-charge`, `charge_failed` mode | `charge.failed` | Charge |
| `refund-application-fee` | `application_fee.refunded` | ApplicationFee |
| `update-application-fee-refund`, metadata only | `application_fee.refund.updated` | FeeRefund |

State rules:

- **Refund.** Statuses are `pending`, `requires_action`, `succeeded`, `failed`
  and `canceled`. The sum of live refunds cannot exceed the charge. A new refund
  raises `amount_refunded`; a failed or canceled one lowers it again and adds
  `failure_balance_transaction`. ACH refunds start `pending` by default.
  ACH refunds cannot be canceled.
- **Dispute.** Supports the four normal statuses and the three `warning_`
  statuses. An inquiry moves no money. An inquiry can escalate to
  `needs_response`, which then withdraws the funds. `won` after `lost` is
  allowed, because Stripe documents late wins. ACH charges accept one dispute.
- **ACH return, `dispute` mode.** Creates a `lost` dispute with reason
  `insufficient_funds`, `incorrect_account_details`, `bank_cannot_process` or
  `debit_not_authorized`. The charge stays `succeeded` with `disputed: true`.
- **ACH return, `charge_failed` mode.** Sets the charge to `failed` with
  `paid: false`, `failure_code`, `failure_message` and
  `failure_balance_transaction`. Takes `returnFee` and `processorFeeRefund`.
  The two are mutually exclusive, because one signed `fee` carries either.
- **Application fee.** A fee refund cannot exceed what is left. Refunding a
  charge never refunds its application fee, which matches Stripe's default for
  direct charges.

### Event envelope and delivery

Connected-account events set `event.account`. Application-fee events do not.
Delivery uses the existing routing: a `connect: true` endpoint receives
connected-account events, a normal endpoint receives platform events, and the
`config` target receives all. The notifier signs them unchanged with
`Stripe-Signature`. Updates carry `previous_attributes` from the existing
`computePreviousAttributes` helper. The object in an event uses the unexpanded
shape and is a snapshot, so a later change does not alter it.

### State views and faults

New views: `payment-methods`, `confirmation-tokens`, `setup-intents`, `charges`,
`refunds`, `disputes`, `application-fees`, `balance-transactions`. Each row
shows the owning account.

New `operation-fault` names: `setup_intents.create`, `setup_intents.retrieve`,
`payment_methods.retrieve`, `refunds.retrieve`, `charges.retrieve`,
`disputes.retrieve`, `application_fees.retrieve`,
`application_fees.refunds.retrieve`, `balance_transactions.retrieve`.

## 6. Compatibility

| Change | Risk | Check |
| --- | --- | --- |
| Customer `email` can be null | TypeScript consumers that read it as a string | Typecheck the suite, the EE server and the consumer fixture |
| Idempotent replay on customers | The co-managed upgrade flow already sends a key when it creates a customer | Run the co-managed emulator suites below |
| Missing email no longer answers 400 | A test that expects the error | None found; run the full emulator suite |
| New modules share `newId` | Seeded IDs shift | `seededIds` tests must pass unmodified |

Checkout sends an idempotency key too. It stays ignored there.

Consumers to run:

- `packages/emulators/suite`
- `server/src/test/integration/coManagedSeatPurchaseResume.emulator.integration.test.ts`
- `server/src/test/integration/coManagedPurchaseEmulator.integration.test.ts`
- `ee/temporal-workflows/src/__tests__/integration/coManagedUpgradeEmulator.test.ts`
- `ee/temporal-workflows/src/__tests__/integration/coManagedUpgradeFullStackEmulator.integration.test.ts`

## 7. Tests

Use the current pattern: a real `EmulatorHost` on port 0, control calls over
HTTP, a local webhook receiver, and the official `Stripe` SDK. AlgaPay sends raw
form bodies, so repeat its exact encodings with `fetch`.

| File | Covers |
| --- | --- |
| `tests/savedMethods.test.ts` | Customer without email. Card and ACH setup, each by token and by method. Decline, authentication, microdeposits. Missing mandate, reused token, type mismatch, method owned by another customer. Test methods. Payment-method reads. `expand[0]` in a body. Hosted page and `complete-setup-intent` |
| `tests/idempotency.test.ts` | Replay of 200 and 402. Changed parameters. Same key on two accounts. Validation errors and faults not saved. Reset |
| `tests/corrections.test.ts` | Each read, expanded and not. Unsupported expansion. Balance-transaction signs, fees and categories. Card and ACH prefixes |
| `tests/accountScope.test.ts` | Each row of the scope table, for each new route |
| `tests/correctionActions.test.ts` | Each action: resulting object, events, order. Each rejected transition leaves state unchanged |
| `tests/correctionWebhooks.test.ts` | Each event type verified with `stripe.webhooks.constructEvent`. `event.account` present or absent. Endpoint routing. `previous_attributes`. `deliver: false` with out-of-order redelivery. Snapshot stability |
| Existing files | Unmodified, and passing |

Also cover each new operation fault and state view, and `reset()` clearing all
new state. Extend `scripts/fixtures/emulator-consumer/consumer.ts` with one
SetupIntent and one signed refund webhook, so the packed tarball is tested.

Commands:

```sh
npm test --workspace=@alga-psa/emulator-host
npm test --workspace=@alga-psa/emulator-stripe
npx nx run-many -t build typecheck -p @alga-psa/emulator-host @alga-psa/emulator-stripe
node scripts/emulator-consumer-test.mjs
```

## 8. Documentation

`packages/emulators/stripe/README.md`, "What is emulated":

| Area | Stripe API calls |
| --- | --- |
| Customers | create (email optional), list, retrieve |
| SetupIntents | create with immediate confirmation, retrieve; card and US bank account |
| Payment methods | retrieve (create them with the `payment-method` seeder) |
| Charges, refunds, disputes | retrieve on a connected account (create them with the `charge` seeder and actions) |
| Application fees and fee refunds | retrieve on the platform |
| Balance transactions | retrieve |

Replace "Refunds, disputes and payouts are not emulated." with "Payouts,
PaymentIntent calls and creating refunds through the API are not emulated." Add
a short example that seeds a charge and refunds it, a table of the new controls,
and both ACH return modes.

Also update the Stripe sections of `packages/emulators/README.md`, and the
statement in `packages/emulators/PROTOCOL_PARITY.md` that Connect charges are not
modeled.

## 9. Version and release

Follow `packages/emulators/RELEASING.md`. The host and Stripe packages release
together at one version, so both move even though the host's code does not change.

1. Set `version` to `0.3.0` in the `host` and `stripe` manifests.
2. Set the Stripe package's `@alga-psa/emulator-host` range to `^0.3.0`.
3. Run `npx -y npm@11 install --package-lock-only`. Check that only the emulator
   entries changed.
4. After merge, a maintainer tags `emulators-v0.3.0` and approves the
   `npm-publish` environment.

Version 0.3.0 is not yet on npm for either package.

## 10. Build order

1. `operations.ts`, account resolution, expand helper, error fields.
2. Customer email and idempotency. Run the consumer suites here, because this is
   the only step that changes existing behavior.
3. Saved methods with their seeders, action and tests.
4. Charge seeder, balance transactions and the correction reads.
5. Correction actions and webhooks.
6. Consumer fixture, documentation and version.

## Open points

These do not block the build.

- **AlgaPay rejects `pyr_` refunds.** Its refund lookup only accepts `re_`.
  Stripe's documentation shows `pyr_` for refunds of non-card methods, though
  not for ACH by name. AlgaPay should confirm with a real ACH test refund. Until
  then its tests can pass a `re_` ID.
- **AlgaPay expects `charge.failed` for a late ACH return.** Stripe documents a
  dispute. AlgaPay should test both modes.
- **AlgaPay needs PaymentIntents for a full direct-charge run.** That is a
  separate piece of work.
- **Two choices are not confirmed by Stripe's documentation.** They are the
  drop in `amount_refunded` when a refund fails, and the balance-transaction
  types and categories for a failed refund and a `charge_failed` return. Check
  them against a Stripe sandbox if one is available. Otherwise state them in the
  README as emulator behavior.
