# Close the old AlgaPay request before a partly paid repayment refund

- Date: 2027-01-01 (UTC)
- Ticket: alga-2027-0003967
- Branch: `codex/seattle-69f86181-a2a5-41d9-92c7-e4844e8d4aae`
- Follows: S19, PR #5232, merge `bfad416076` (on this branch and on `main`)
- Status: plan only, nothing implemented

## Problem

A $500 invoice has $300 paid and its AlgaPay request is still open for $200. Staff submit a $100 repayment refund.

`refund.create` (`packages/billing/src/services/algapay/refundHandlers.ts`) reads the remote request and only continues when it is `paid` or `withdrawn`, with nothing remaining and no active attempt. Otherwise it defers for 60 seconds with `repayment_provider_withdrawal_required`. Nothing closes the request, so this repeats until staff withdraw it by hand. The code is stored only on the outbox command, and no screen shows it.

S19 already withdraws an open request, but only from `payment_request.read_status` while `repayment_hold_adjustment_id` is set. That hold is set when the refund posts, which is after the point where the refund is stuck.

## Outcome

1. Alga closes the old request itself, confirms it is closed, then sends the refund.
2. While the refund waits, the invoice shows the amount, the reason, and whether staff must act.
3. A failed refund does not leave the remaining balance uncollectable.

## Decisions

| # | Decision | Why |
|---|---|---|
| D1 | Close the request inside the `refund.create` handler, not through a second outbox command. | The handler already reads and verifies the request. One command means no ordering between two commands. The existing withdraw command also parks and flags reconciliation if the payer finishes paying first, which is a normal outcome here. |
| D2 | Set the existing `repayment_hold_adjustment_id` before the withdrawal, not only when the refund posts. | It already stops reminders, links, renewals, amendments and automatic debits. Without it, a withdrawn request with $200 still due can be flagged `withdrawn_with_local_balance`. |
| D3 | Never cancel a payment in progress. Wait, then read the request again. | If the payment succeeds, the request is `paid` and the refund continues. If it fails, Alga closes the request. |
| D4 | Derive the wait from the outbox command, attempt and adjustment. No new column or table. | The command already has the reason, start time and next check. **No migration is planned.** |
| D5 | After a confirmed refund failure, keep the hold. Staff either retry or release collection of the unchanged balance. | This matches S19: a new request needs an explicit staff release. |
| D6 | Refuse a new repayment at quote and submit if the connection lacks `payment_requests:read` or `payment_requests:write`. | Alga could never close the request, so the refund would wait indefinitely. |

## Changes

### 1. Close, verify, refund

New file `packages/billing/src/services/algapay/repaymentRequestClosure.ts`, called from the repayment branch of `refundHandlers.ts`. It runs only when no refund acknowledgment is stored yet.

1. Read the remote request. Keep every S19 identity check: request ID, revision, currency, invoice reference and customer reference. On a mismatch, never withdraw.
2. In a short transaction, lock in the existing order (connection sync, invoice, delegation). Re-check the command is `in_flight` and the delegation still points at the same request. Set the hold if none exists, clear `hosted_url`, and raise `pending_local_change_version`. Leave an existing hold from an earlier repayment alone.
3. If the request is already `paid` or `withdrawn`, with nothing remaining and no active attempt, go to step 6.
4. If there is an active remote attempt, `collection_pending`, or a live local reservation, save the remote status and defer.
5. Otherwise call `withdrawPaymentRequest` outside any transaction, with `ifMatch: remote.revision`, the writer generation, and the key `<command key>:close:<revision>`. Check the response as in step 3.
6. Save the verified state with `buildDelegationPatchFromRemoteRequest`. It fills `repayment_remote_status`, which release needs. Only then call `createRefund`.

Error handling:

- Catch a 409 from the withdrawal inside the helper. The refund's `onConflict` parks the command, which is wrong for a close conflict. Read the request again next time: an active attempt waits 60 seconds, a changed revision retries promptly.
- Timeouts and 5xx errors use the engine's normal backoff. If the withdrawal succeeded but the response was lost, the next read shows `withdrawn` and the refund continues.
- A missing grant or a refused withdrawal defers with its own reason. The refund is not sent.

Reason codes, replacing `repayment_provider_withdrawal_required`:

| Code | Meaning | Staff must act |
|---|---|---|
| `repayment_closing_request` | Close requested, not yet confirmed | No |
| `repayment_waiting_active_payment` | A payment is in progress | No |
| `repayment_request_mismatch` | The remote request does not match this invoice | Yes |
| `repayment_close_not_permitted` | The connection lacks permission, or AlgaPay refused | Yes |

Keep reading the old code as "closing", because deferred commands may already hold it. They recover on their next attempt with no backfill.

### 2. Admission

In `adjustmentQuoteForInput.ts`, pass the mode to `cashEligibilityError` and return `missing_request_grant` for a repayment without both request grants. Apply it to retry in `adjustmentRecovery.ts` as well. Add the message in `algapayAdjustmentActions.ts`. Ordinary refunds, credits and splits do not change.

### 3. Recovery after a failed refund

`releaseAlgaPayRepayment` (`repaymentCollection.ts`) currently needs a posted `cash_reversal`. Also allow release when the cash leg's latest attempt is a confirmed `refund_failed` and no cash effect exists. All other checks stay. The new request is for the live balance ($200 in the example).

An unknown or parked refund result must not allow release. A retry after release closes the new request through the same helper.

### 4. Show the wait on the invoice

- Add `repaymentWait` to `AlgaPayInvoiceDelegationSummary` in `algapayDelegationActions.ts`: amount, reason, waiting since, next check, needs attention. Build it in a small read helper that joins the delegation's repayment adjustments, latest cash attempts and commands. Scope it by tenant and keep the existing invoice and client checks.
- Map codes to a fixed list of reasons. Add `queued`, `connection_unavailable`, `refund_failed` and `needs_review` for cases outside the table above. Never show a raw code or provider text.
- Show one alert in `AlgaPayDelegationStatusBanner.tsx` using the standard `Alert`: `info` while Alga is handling it, `warning` when staff must act. Hide the general withdraw and renew buttons during the wait.
- Show the same reason on the cash leg in `AlgaPayAdjustmentReceipt.tsx`.
- Add strings to `msp/invoicing` and `msp/billing` in every locale.

Example text: "A $100.00 refund is waiting. A payment on the old request is still in progress. Alga will close the request and send the refund when that payment finishes."

The client portal does not show the wait. Its payment link is already suppressed by the hold.

### 5. Documentation

Update `alga-pay-adjustments` in `docs/features/feature-flags.md` with the automatic close, the wait reasons and the switch-on conditions below.

## Tests

Extend `server/src/test/integration/algapayMoneyPosting.integration.test.ts`, using the existing $500/$300/$100 fixture and the emulator:

1. Idle open request: one dispatch withdraws, then refunds once. Balance due becomes $300 and the old checkout is refused. This replaces the current T021 case that expects a permanent defer.
2. Active payment succeeds: no withdrawal, and the refund continues from `paid`.
3. Active payment fails: the request closes, then the refund is sent.
4. Lost withdrawal response, lost refund response, and a crash between the two: one withdrawal, one refund.
5. Revision changes between read and withdrawal: read again, and the refund is not parked.
6. Identity mismatch or missing grant: no withdrawal, no refund, correct reason.
7. Hold is set before the withdrawal: no reminder, link, amendment, renewal or automatic debit, and no `withdrawn_with_local_balance`, including when the withdrawal event arrives first.
8. Confirmed failure: retry works; release issues a $200 request; an unknown result refuses release.
9. Second repayment after a release closes the replacement request.
10. Ordinary partial refunds leave the open request alone.
11. A command already deferred with the old code recovers.

Also add unit tests for the closure helper and reason mapping, banner and receipt component tests for each reason, locale coverage, and a tenant and client scope test for the summary. This code is shared by CE and EE, so run the billing suite for both.

## Order of work

1. Closure helper, refund handler and integration tests 1 to 7, 9 to 11.
2. Admission check and failed-refund release, with test 8.
3. Summary, banner, receipt and locales.
4. Documentation, then a browser check of the waiting, needs-action and completed states.

## Before partly paid repayment refunds are switched on

- This work is merged and deployed. `alga-pay-adjustments` stays closed until then. It opens all adjustment modes together, so there is no separate switch for partly paid repayments.
- Live AlgaPay is confirmed to withdraw a partly paid request, and to refund a payment whose request is withdrawn. Only the emulator has shown this so far.
- Staff have a screen for releasing collection. S19 added the server action and assigned the screen to S27 and S28. No screen calls it on this branch.

## Product questions

None blocks Draft Implementation. The plan uses these defaults:

1. **Should Alga reopen collection by itself after a failed refund?** Default: no, staff release it (D5).
2. **Should clients see that a refund is waiting?** Default: no, staff only.

## Out of scope

The staff release screen, ACH refunds, changes to ordinary refunds, and opening the feature flag.
