# Plan: license orders show Succeeded only once the license is issued

Card `4b199f69-f3dd-4fc0-98fd-05857ff2001d`, ticket alga-2026-0003932, follow-up to PR #5286.
Line numbers are from `bfad416076`. Findings come from reading the code; nothing was reproduced live.

## Root cause

A license order has one more stage than other service requests (waiting for the customer to pay), and
`execution_status` has no value for it.

1. **Succeeded before payment.** `licenseOrderExecutionProvider.execute` returns `succeeded` as soon as the
   checkout exists (`ee/server/src/lib/service-requests/providers.ts:427-431`), and
   `executeAndSettleSubmission` stores that (`server/src/lib/service-requests/submissionExecution.ts:367-373`).
   Nothing changes the status later: an expired checkout is not a license event
   (`packages/integrations/src/webhooks/stripe/payments.ts:311-315`) and is acknowledged and ignored (`:237-241`).
2. **Failed after issuance.** `deliverLicenseEmail` writes only the stamp
   (`ee/temporal-workflows/src/activities/appliance-license-activities.ts:315-322`): no status, reason, history
   or search event. `recordSubmissionExecutionOutcome` settles only `pending` rows
   (`submissionExecution.ts:218-223`), so it cannot be reused for Failed to Succeeded.

## Design

### Statuses

Add two values to `service_request_submissions.execution_status`:

| Value | Staff and client label | Meaning |
| --- | --- | --- |
| `awaiting_payment` | Waiting for payment | Checkout created, license not issued |
| `unpaid` | Not paid | Checkout ended without payment; the customer can order again |

A real status is safer than `pending` plus a label. The sweep selects only `pending`
(`submissionRecovery.ts:43`), so it cannot fail an order that can still be paid, and no view has to read the
internal stamp, which the portal deliberately does not receive (`submissionHistory.ts:46-50`).
`unpaid` is separate from `failed` because the client never sees the failure reason, and the Failed banner
says "Please do not submit it again", the opposite of what this customer needs.

### Transitions

| From | Trigger | To |
| --- | --- | --- |
| `pending` | checkout created | `awaiting_payment`, `stripe_session_` stamp |
| `pending`, no stamp | recovery | `failed` (as today) |
| `pending`, checkout stamp | recovery | `awaiting_payment`, then checked with Stripe |
| `pending`, `awaiting_payment`, `failed`, `unpaid` | license issued | `succeeded`, reason cleared, issued stamp |
| `awaiting_payment` | checkout ended unpaid | `unpaid` |
| `awaiting_payment` | paid, but issuance ended in error | `failed`, reason says paid and not issued |
| `cancelled` | license issued | `cancelled`, issued stamp recorded |
| `succeeded` or `cancelled` with an issued stamp | repeat | no change, no history entry |

An issued stamp is never replaced by a checkout stamp. Each transition locks the row, then writes status and
history in one transaction. The search event is sent after commit, and again on a repeated delivery, because a
worker may stop between commit and publish.

## Changes

**Database** (`server/migrations`, two files, using `utils/widenCheckIn.cjs` as
`20261209120000` and `20261209120100` do)
- Widen the status CHECK with both values.
- Add a partial index on `(tenant, execution_next_retry_at) WHERE execution_status = 'awaiting_payment'`,
  built concurrently. The fan-out query runs every minute across all tenants.

**Shared lifecycle code** (`shared/lib/serviceRequests/`)
- Move the audit catalog/writer and the submission search publisher here from `submissionAudit.ts` and
  `searchEvents.ts`; the server files re-export them. The status list (`executionStatus.ts`) and the
  `SERVICE_REQUEST_SUBMITTED` publisher (`submittedEvent.ts`) live there too. The Temporal worker imports nothing from `server/`
  today, and `shared` already depends on `@alga-psa/db` and `@alga-psa/event-bus`.
- Add one guarded `transitionSubmission` (row lock, allowed source statuses, stamp rule, history).
- Add client-visible history operations `service_request_submission_awaiting_payment` and
  `service_request_submission_payment_not_completed`.

**Server**
- `providers/contracts.ts`: `execute` may return `awaiting_payment` with `nextCheckAt`. `settleInterrupted` may
  return it too. Add an optional `checkAwaitingPayment` provider hook.
- `submissionExecution.ts`: settle `pending` to `awaiting_payment` under the same attempt fence, and return
  `redirectUrl` for it (`:389` returns it only for `succeeded`).
- `submissionRecovery.ts`: select due `awaiting_payment` rows in a separate pass that calls only
  `checkAwaitingPayment`, never `execute`. Use `execution_next_retry_at` for the next check.

**License code** (`ee/`)
- `providers.ts`: return `awaiting_payment`; implement `checkAwaitingPayment`. It retrieves the existing
  session and never creates one:
  - issued stamp present: `succeeded`, without calling Stripe;
  - open: check again after the session expires;
  - completed, payment not confirmed: read the PaymentIntent (the session's in `payment` mode; the invoice's, or
    the subscription's latest invoice's, in `subscription` mode). `requires_payment_method` or `canceled`:
    `unpaid`. Anything else, including a missing one: no change, check again later;
  - expired: `unpaid`;
  - payment confirmed but not issued: start issuance; if that run already ended (in error, or without writing
    the issued stamp), `failed` with a clear reason;
  - Stripe unreachable: no change, try again later.
- `applianceLicenseActions.ts`: return the session's `expires_at`. Make the stamp write at `:168-170`
  conditional, so it cannot replace an existing stamp.
- `licensing/licenseCheckout.ts`: the one reading of a retrieved checkout, used by sweep and script. The
  field paths are those of the pinned API version, `2024-12-18.acacia`.
- `licensing/operatorStripeConfig.ts`: the Stripe client for sweep and script. It honours `STRIPE_API_BASE_URL`
  through the existing `stripeApiOverride`, so the emulator can be used.
- `applianceLicenseIssuanceTemporal.ts`: set `workflowIdReusePolicy: 'REJECT_DUPLICATE'`. The default allows a
  new run once the first has closed, so the "already completed" no-op in the comment does not hold today.
- `appliance-license-activities.ts`: `deliverLicenseEmail` calls the issued transition.

**Webhook** (`packages/integrations/src/webhooks/stripe/payments.ts`)
- Treat all four `checkout.session.*` outcomes with `is_license_order` as license events.
- Issue once payment is confirmed. The reading of a checkout session is shared with sweep and script
  (`packages/integrations/src/lib/licenseCheckoutSession.ts`, marked as a Pro boundary to move later).
- An expired or failed-payment event changes only an `awaiting_payment` row whose stamp names that session.
- After starting issuance, push the next sweep check out by 10 minutes, so it does not race the new run.
- Record the event as processed only after issuance has started or the transition has committed, and answer 503
  on failure. Today the row is written first (`:369-382`) and failure answers 200 (`:229-235`), so a failed
  start is never retried.

**Views and types**
- Status unions: `submissionService.ts:95`, `submissionHistory.ts:24,38,59,121`, `MyRequestsTable.tsx:15`,
  `submissionStatusPresentation.ts`, `ServiceRequestDefinitionEditorPage.tsx:159`. Replace the copies with one type.
- Client: badge, My Requests, detail page, dashboard title (`DashboardActivityTitle.tsx:18`), and the catalog
  banner. The banner treats an unknown status as success (`request-services/page.tsx:103`); make success explicit.
- Staff: submission list and detail labels, and `SubmitOnBehalfPage.tsx:155-180`, which also treats an unknown
  status as success.
- API enum (`serviceRequestsV1.ts:43`) and the generated registries; all locale files.

**Workflow event.** Publish `SERVICE_REQUEST_SUBMITTED` for a license order when the license is issued, not when
the checkout is created. Its schema allows only `succeeded` and `failed`, and its id is fixed per submission, so a
request already announced as failed is not announced again. Keep the rule that requests over 7 days old are not
announced. Ticket and workflow requests are unchanged.

## Existing orders

Rows with `succeeded` and a `stripe_session_` stamp were never issued. Rows with `failed` and a
`license-issued-` stamp were. No migration changes either group. Add an operator script in `ee/` that lists them
with their Stripe state (the default), and with `--apply` corrects them through the same transitions, with a history
entry naming the correction. Cancelled rows are never touched. The script never starts issuance: an order with
confirmed payment and no license becomes `failed` with that reason, an open or unconfirmed checkout becomes
`awaiting_payment`, an expired one or a failed payment `unpaid`, and one Stripe cannot return is left alone. Run it from the
repository root:

`npx tsx --tsconfig server/tsconfig.json ee/server/scripts/reconcile-license-orders.ts [--apply] [--tenant=<id>]`

## Edge cases

- **Issued before the live attempt settles:** the row is already `succeeded`, so the fenced write loses and the
  issued stamp stays.
- **Old pods during rollout:** run migrations first. An old worker writes an issued stamp without a status; the
  awaiting-payment pass turns that into `succeeded`.
- **Lost or unsubscribed webhook:** the awaiting-payment pass covers it. The platform Stripe endpoint still needs the
  three extra `checkout.session` events enabled; the code does not manage that endpoint.
- **Row deleted:** issuance still runs from session metadata, and the transition is a no-op.
- **Delete protection:** based on the stamp, so it also covers both new statuses.

## Regression tests

Real PostgreSQL. Stripe, Temporal start and the license service are stand-ins. "Fails today" means the test fails on
current code; the others guard behaviour that must not change.

| # | Scenario | Expected | Fails today |
| --- | --- | --- | --- |
| 1 | Live order, checkout created | `awaiting_payment`, redirect returned | yes |
| 2 | Stop after checkout saved, before redirect | `awaiting_payment` | yes |
| 3 | Sweep while the session is open, including a row over 7 days old | unchanged, no session created | yes |
| 4 | Order paid normally | `succeeded` only after delivery; one history entry | yes |
| 5 | Failed order, under 7 days, then issued | `succeeded`, reason null, history and search event | yes |
| 6 | Failed order, over 7 days, then issued | as 5; no workflow event | yes |
| 7 | Checkout expired, by webhook and by sweep | `unpaid`; a new order works | yes |
| 8 | Cancelled, then issued | `cancelled`, issued stamp, no success entry | no |
| 9 | Delivery activity retried | one success entry, same stamp | yes |
| 10 | Same webhook twice | one issuance start | no |
| 11 | Different event for an already issued session | no second run | yes |
| 12 | Issuance start fails, webhook redelivered | 503, then issued once | yes |
| 13 | Webhook lost, session paid | sweep starts issuance once | yes |
| 14 | Issued stamp, then a late checkout stamp | issued stamp kept | yes, direct action |
| 15 | Delete an `awaiting_payment` or `unpaid` order | refused | yes, new statuses |
| 16 | Ticket and workflow submit and recovery suites | unchanged | no |
| 17 | Client and staff views, both statuses | correct label, never success | yes |
| 18 | Migration on a populated table, run twice | rows unchanged, new values accepted | yes |
| 19 | Operator script without and with `--apply` | reports only; then corrects with history | yes |

Extend `serviceRequestRecovery.integration.test.ts` (its "with a checkout stamp" case at `:554` expects `failed` and
must change), `licenseOrderWebhook.test.ts` and the portal page tests. Add a database test for the delivery activity
to `vitest.database.config.ts`, and a Community Edition test that the new provider hook is absent and harmless.

## Release

1. Run migrations before the new code.
2. Enable `checkout.session.expired`, `checkout.session.async_payment_succeeded` and
   `checkout.session.async_payment_failed` on the platform Stripe endpoint.
3. Run the operator script in report mode. Applying corrections in production is a separate decision.

## Known limits

- If the webhook for a paid order is lost, the sweep first looks after the checkout's expiry time, so about a day later.
- A lost failed-payment event is covered by the sweep, within about an hour once it is looking at the order. It
  first looks after the checkout's expiry time, so that can be about a day later.
- A second checkout session for an already issued submission (only possible through the direct action) is not
  issued again.
- The awaiting-payment pass announces successes only; a failure it records reaches history and search.
