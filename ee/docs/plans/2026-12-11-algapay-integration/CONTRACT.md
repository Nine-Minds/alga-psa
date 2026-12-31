# AlgaPay integration contract v1 · proposal for both teams

Freeze examples and error responses in a versioned contract fixture suite before the first dependent slice. Paths below are relative to https://api.algapay.com/v1. For local and sandbox tests use an isolated endpoint. Never mix live and sandbox identities.

## Identity and scope
1. PSA starts POST /connections with an installation reference and opaque tenant reference. Return a single-use approval URL, expiring poll handle and expiry. A merchant administrator approves access in the browser. PSA polls outbound, exchanges approval once for a scoped connection and stores renewable credentials via the installation secret store. Abandoned and expired flows can restart. No appliance callback or processor keys.
2. GET /connections/current gives the authorized merchant, permissions, verification state, enabled capabilities, fee schedule when available, active terms reference and connection health. Each connection binds one installation tenant to one merchant. Multiple mappings in either direction are valid. Require reauthorization on transfer, rotate the active writer generation and fence stale copies. Never trust a client-supplied tier, merchant or scope.
3. Gate operations on grants, capability, consent and local permissions. Remove access immediately on revoke. Preserve financial history. Suspend new attempts and resolve pending money through authorized reconciliation. Never silently move a live request to another merchant, provider or deployment.

## First exchange retry in sandbox

For a first sandbox connection, the installation can generate a random 32-byte verifier, encoded as unpadded base64url, and send its SHA-256 digest as the lowercase hex `exchange_challenge` on `POST /connections`. Persist the verifier with the returned poll handle in the installation secret store before polling. Send `exchange_verifier` with `poll_handle` on every `POST /connections/exchange`. Both fields are confidential in transit and must be excluded from telemetry. The browser approval link carries neither field.

The service binds the challenge to the original onboarding record, including its installation and tenant. A missing or incorrect verifier on a bound handle returns 404, including after exchange. Pending polls have no side effects. The first approved exchange commits one connection and credential set. Until the original approval expires, the same handle and verifier can retrieve the committed credentials and current connection snapshot as long as the credentials remain current and the connection is still authorized. The retry cannot approve a browser link again, repeat the grant, renew credentials, or return credentials for a revoked, rotated or transferred connection. Unbound requests keep the existing single-exchange behavior. Recovery and transfer use their existing protocols.

Deploy this v1 extension on the sandbox service before using it from Billing. An approval already consumed without a challenge cannot gain the retry binding retroactively.

## Connection fees and revocation · v1 decision, 2026-12-13

This section is adopted for v1. Its rules govern the PSA client, sandbox simulator and AlgaPay service. Use the same versioned fixtures in all three.

### Fee review

`GET /connections/current` returns the current merchant's applicable `fee_schedule` when available. The field is optional and nullable on `ConnectionCurrent`. On each successful snapshot, replace the previous schedule. Omission and null both clear it and mean “fees unavailable”. Only explicit zeros mean zero fees. A failed sync leaves the last successful snapshot and its timestamp intact. Display it as stale. The service determines the schedule. PSA exposes it for review and uses actual transaction fees for accounting.

Example schedule in a sandbox response

```json
{
  "fee_schedule": {
    "version": "v1-demo-2",
    "reference": "fees_demo_2",
    "currency": "USD",
    "effective_at": "2026-12-13T00:00:00Z",
    "card": { "percentage_basis_points": 290, "fixed_amount": 30 },
    "ach_debit": { "flat_amount": 100 },
    "return_fee": 500,
    "dispute_fee": 1500
  }
}
```

When present, the object requires every field shown. Use a nonempty version (up to 64 characters), an opaque reference (1–128 characters), an uppercase three-letter currency code and an ISO 8601 timestamp. Monetary amounts are nonnegative integers in that currency's minor units. The card percentage is an integer from 0 through 10,000 basis points (290 means 2.90%). A changed schedule gets a new version. The example values are synthetic.

### Connection revocation

1. **Disconnect locally first.** After checking the feature flag, permission and tenant, PSA atomically blocks new attempts and ordinary credential use, preserves history, and records `remote_revoke_pending` for an established remote connection. Persist the target identity, reason, optional initiator reference and one idempotency key before network I/O. Keep credentials in the installation secret store for this revocation only. Stop polling an abandoned activation that never created a connection. Missing secrets alone cannot establish that no connection exists.
2. **Revoke once at AlgaPay.** Send `POST /connections/current/revoke` with `Idempotency-Key` and a JSON body such as `{"reason":"merchant_disconnect"}`. Require a reason of 1–500 characters and allow an optional opaque `initiator_reference`. The provider verifies the caller and binding, ends access and new attempts, and durably records one revocation timestamp and result. Return HTTP 200 with `{"connection": <ConnectionCurrent>}` for both first success and an authenticated repeat for that same revoked connection. Preserve the original `revoked_at`. Replay the same key and body without repeating effects. Reject changed bodies under that key with 409. Allow authenticated retrieval of the same revoke result after access ends, without restoring any other rights. A key alone never authorizes a replay.
3. **Verify the result.** PSA accepts only a schema-valid HTTP 200 from the revoke endpoint with the expected remote `connection_id`, environment, installation and tenant binding, `status` equal to `revoked` and a valid non-null `revoked_at`. A token refresh cannot establish revocation. A 404, a 403 or 409 carrying `connection_revoked`, any other error, a malformed or mismatched payload, or a 200 showing an active connection leaves the outcome unconfirmed.
4. **Recover safely.** While unconfirmed, keep the local block, retry credentials and visible pending state. Retry transient failures with the original key and body under the backoff rules below. For missing credentials, ambiguous identity, permanent errors or exhausted retries, surface the pending connection for authorized reconciliation. Never silently mark it complete or direct a retry at a replacement connection. Record verified confirmation durably before deleting credentials. Retry interrupted cleanup without another remote mutation. Clear the pending flag only after cleanup succeeds. Preserve in-flight financial results for reconciliation.

### Shared acceptance cases

- Round-trip a populated schedule, a version change, explicit zero fees, and both null and omitted schedules after a populated snapshot. Verify that stale rates disappear on a successful empty snapshot.
- Drop the first successful revoke response, restart PSA, and replay the persisted intent. Verify one revocation, the same timestamp, no renewed access and no duplicate effects. Exercise an authenticated repeat and a changed body under the original key.
- Exercise a 404 from refresh before any revoke request, a revoke 404, a 403/409 with `connection_revoked`, a timeout, a wrong binding, an active 200 and a missing timestamp. Each must leave access blocked and revocation pending. No secret may be deleted on these outcomes.
- Interrupt cleanup before and after secret deletion. Verify recovery from the saved confirmation, including an already absent secret. Without confirmation, a missing secret requires reconciliation. Check that unrelated connections and financial history remain unchanged.

## Handoff and concurrency
POST /customers upserts an external billing profile reference within the connection. POST /payment-requests carries the external invoice reference, revision, billing profile reference, invoice display number, balance in integer minor units, currency code, due calendar date, billing timezone, methods, collection policy, authorization reference when applicable, communication owners and delegation expiry. Use opaque stable references, never raw database rows. Optional contact, summary and PDF transfer depend on sharing policy. No structured line items. Return request ID, revision, state, authority expiry, hosted URL and delivery status. The URL resolves current state with a revocable access token. No credentials or personal information in URLs or telemetry.

Example publish body for a synthetic sandbox invoice

    {"external_reference":"demo-invoice","revision":1,"customer_reference":"demo-profile","display_reference":"Demo","amount":345000,"currency":"USD","due_date":"2027-01-15","time_zone":"America/New_York","allowed_methods":["ach_debit","card"],"collection":{"mode":"manual","authority_until":"2027-01-02T12:00:00Z"},"delivery":{"original":"psa","reminders":"algapay","receipts":"algapay"}}

GET /payment-requests/{id} reads canonical state. PATCH with If-Match advances the revision. POST subresources /renew and /withdraw require that same precondition. Use /deliveries with a stable send reference per intentional send. Query its status before retrying an ambiguous response. All mutations carry an Idempotency-Key, scoped by connection and operation. Replaying the same key and body returns the same result. Reject altered reuse or stale revisions with 409 and current state. Validation failures require correction. On timeout, 429 or 5xx retry the same intent with bounded exponential backoff and jitter, honoring Retry-After. Reconcile uncertain processor outcomes before any new attempt.

One active collection attempt per request. Serialize against amendment, withdrawal and payer checkout. Recheck version and authority on submission, including pre-existing checkout sessions. Standard authority for guest payments lasts up to 24 hours from successful sync. Renew only after local changes and incoming events reconcile. At expiry allow status reads and completion of in-flight work only. Automatic debit needs fresh confirmation every attempt. AlgaPay emits collection.confirmation_requested with attempt, revision and deadline. PSA reserves the balance transactionally and posts a short-lived, single-use /confirmations response bound to attempt, amount, currency and revision. If stale, offline, changed, paid or revoked, defer and reconcile. Resolve a reservation with the remote outcome before releasing it. Completed external payments are always recorded, even when they create a conflict.

## Results and recovery
GET /events?after={cursor}&limit={n} supports bounded long polling. Per connection, deliver ordered, at-least-once envelopes with immutable event ID, sequence, schema version, occurred_at, type, external reference, request ID, revision and typed payload. Money events carry transaction and allocation IDs, integer amounts and currency. Corrections name the original transaction. Event families include connection/capability, request/authority, confirmation, delivery, authorization, payment processing/success/failure/return, refund, dispute and payout. Suppress retries and dunning while pending. A browser redirect, scheduled attempt or processor submission never settles receivables.

Apply events and advance the cursor in one local transaction. Deduplicate financial effects by transaction and allocation even across different events. Stop on gaps or unknown financial versions. Recover via paginated GET /snapshot with a consistent high-water cursor, reconcile open requests, transactions and history including reversals, then resume after that cursor. Use the same flow after restore or cursor expiry. Read GET /payments and /payouts for detail. POST /refunds references a payment, amount and reason. Never rewrite financial history. Quarantine currency, identity, balance and overpayment conflicts for operator review.

Contract gates include an offline guest checkout, a stale automatic attempt, a credit racing checkout, an ambiguous delivery acknowledgement, duplicated and reordered results, a restored appliance and a late return. Prove both consumer and provider against the same fixtures.
