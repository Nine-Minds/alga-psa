# AlgaPay operator runbook

Use this runbook to roll out AlgaPay behind the `alga-pay` feature flag, certify installations against the pinned v1 contract, recover from outages on hosted and outbound-only appliance deployments, transfer write authority during installation replacement, and drain obligations safely during rollback.

## 1. Opt-in rollout with `alga-pay`

### Default-dark posture

AlgaPay ships dark in both Essentials (CE) and Pro (EE):

- The `alga-pay` feature flag (`ALGAPAY_FEATURE_FLAG` in `packages/billing/src/services/algapay/connectionConfig.ts` and `ALGA_PAY_FEATURE_FLAG` in `server/src/lib/feature-flags/rootFeatureFlagBootstrap.ts`) defaults to `false` in `packages/core/src/lib/featureFlagRuntime.ts`.
- With `alga-pay` off, the Billing -> Payments navigation item stays hidden, invoice finalization creates zero delegation or outbox rows, and every staff and client-portal AlgaPay server action refuses before opening a connection.
- On unconfigured installations, the background sync job `algapay-sync` (cron `*/1 * * * *`, `server/src/lib/jobs/handlers/algapaySyncHandler.ts`) checks `isAlgaPayConfigured()` and returns immediately with `skipped: true, reason: 'not_configured'`. It runs zero database queries and reads zero secrets.
- On configured installations, the maintenance fan-out selector `tenantsWithActiveAlgaPayConnections` (`server/src/lib/jobs/handlers/algapaySyncHandler.ts`) queries `algapay_connections` for rows where `status != 'disconnected'`. Tenants without an active connection are never woken.

### Server environment and secret storage

Set these environment variables on the AlgaPSA server before enabling `alga-pay` for a pilot tenant:

| Variable | Required | Purpose |
| --- | --- | --- |
| `ALGAPAY_ENVIRONMENT` | Yes | Target environment: `sandbox` or `live`. |
| `ALGAPAY_INSTALLATION_ID` | Yes | Stable, server-owned installation identifier used to derive HMAC installation and tenant references (`deriveInstallationRef`, `deriveTenantRef`). Never client-supplied. |
| `ALGAPAY_BASE_URL` | No | Overrides the default base URL (`https://sandbox.api.algapay.com/v1` for `sandbox`, `https://api.algapay.com/v1` for `live`). Validated by `validateAlgaPayEnvironmentConfig` so live and sandbox identities never mix. |
| `FEATURE_FLAG_TENANTS__ALGA_PAY` | No | Server-only comma-separated tenant UUID allowlist evaluated by `resolveFlagTargeting` (`packages/core/src/lib/featureFlagTargeting.ts`). Authoritative over PostHog and `DISABLE_FEATURE_FLAGS`. Leave unset until pilot sign-off, or set an explicit list of approved tenant UUIDs. |

AlgaPSA keeps OAuth credentials and onboarding poll handles out of business tables. `createAlgaPaySecretStore` (`packages/billing/src/services/algapay/outboundServerFactory.ts`) stores them in the installation tenant secret provider under:

- `algapay_credentials_<connectionId>` (`algaPayCredentialsSecretName`)
- `algapay_poll_handle_<connectionId>` (`algaPayPollHandleSecretName`)

Never copy credentials into `algapay_connections` or any other SQL table.

### Edition boundaries

AlgaPay runtime services, migrations, server actions, and `algapay-sync` live in the shared CE codebase with zero `ee/` or `@enterprise/` imports:

- Essentials (CE) runs `algapay-sync` on the `pg-boss` maintenance scheduler (`CE_SHARED_MAINTENANCE_JOBS`).
- Pro (EE) runs the exact same `algapay-sync` handler on the Temporal maintenance fan-out schedule (`MAINTENANCE_FANOUT_SCHEDULES`).
- Existing Pro direct Stripe checkout, saved cards, direct autopay, and accounting sync stay under `ee/`. Enabling AlgaPay does not force migration, enroll tenants automatically, or publish historical invoices retroactively.

### Permissions and per-tenant opt-in checklist

Migration `server/migrations/20261212120100_add_algapay_permissions.cjs` provisions three RBAC permissions:

| Permission | Default roles | Governs |
| --- | --- | --- |
| `algapay:manage_connection` | `msp:Admin` | Starting onboarding, polling/refreshing status, reauthorizing, changing default merchant, initiating/reconciling installation transfer, and revoking a connection. |
| `algapay:refund` | `msp:Admin`, `msp:Finance` | Submitting permissioned refunds (`refundAlgaPayPaymentAction`). |
| `algapay:withdraw` | `msp:Admin`, `msp:Finance` | Withdrawing delegated payment requests (`withdrawAlgaPayInvoiceDelegationAction`). |

Before enabling a tenant:

1. Confirm `alga-pay` remains `false` by default and target only approved pilot tenants through PostHog tenant targeting or `FEATURE_FLAG_TENANTS__ALGA_PAY`.
2. Verify `ALGAPAY_ENVIRONMENT`, `ALGAPAY_INSTALLATION_ID`, and (when targeting a non-default endpoint) `ALGAPAY_BASE_URL` pass `loadAlgaPayServerConfig` without `configuration_error`.
3. Have a user with `algapay:manage_connection` open Billing -> Payments, start hosted onboarding (`POST /v1/connections`), complete merchant approval in the browser, and confirm the connection reaches `ready` (`GET /v1/connections/current`).
4. Review the advertised `fee_schedule` and active terms reference (`terms_ref`) returned by `GET /v1/connections/current`. Omitted or `null` fee schedules mean fees are unavailable. Only explicit zeroes mean zero fees.
5. Verify sharing consent defaults in `default_billing_settings.algapay_preferences` and billing profiles. AlgaPSA defaults to the minimum invoice summary (`share_contact: false`, `share_description: false`, `share_pdf: false`) and never transmits structured line items. PDF transfer requires both explicit opt-in and remote `pdf_transfer` capability.
6. Confirm offline payment methods (`check`, `bank_transfer`) and any existing direct Stripe mandates remain intact. Online `ach_debit` is separate from offline `bank_transfer`.

## 2. Sandbox certification pinned to the v1 contract

### Contract version pinning

Pin every sandbox test and pre-pilot certification run to the same wire contract constants exported from `shared/lib/algapay/v1/constants.ts`:

- `ALGAPAY_CONTRACT_VERSION = 'v1'`
- `ALGAPAY_SCHEMA_VERSION = '1.0'`
- `ALGAPAY_SUPPORTED_FINANCIAL_SCHEMA_VERSIONS = ['1.0']`

Frozen v1 request, response, event, and error fixtures live under `@alga-psa/shared/lib/algapay` (`shared/lib/algapay/v1/fixtures.ts`). Keep the PSA client, the local simulator, and the private AlgaPay sandbox service aligned on the same `v1` / `1.0` contract before advancing any tenant to pilot.

### Local simulator certification

The deterministic AlgaPay simulator (`@alga-psa/emulator-algapay`) is opt-in in the `algasim` suite. Start it with `ALGASIM_OPT_IN=algapay`; it listens on port `4130` under `/v1` (`http://127.0.0.1:4130/v1`, configured in `packages/emulators/compose.yml` and `packages/emulators/README.md`).

Run the contract and two-edition certification suites against real migrated PostgreSQL before certifying against the remote sandbox:

```sh
# Simulator v1 contract and fixture verification
npx vitest run --root server ../packages/emulators/algapay/tests/contract.test.ts

# Background job registration, CE/EE schedule parity, and dark-mode no-op
npx vitest run --root server src/test/unit/jobs/algapaySyncSchedule.unit.test.ts

# Two-edition (Pro CE+EE and Essentials CE-only) connected sandbox certification
# On a Seattle workspace VM where PostgreSQL listens on 127.0.0.1:5432, pass DB_PORT=5432 TEST_DB_PORT=5432 REQUIRE_DB=1
DB_PORT=5432 TEST_DB_PORT=5432 REQUIRE_DB=1 \
  npx vitest run --root server src/test/integration/algapayTwoEditionSandboxCertification.integration.test.ts
```

Use the simulator suites to verify the full v1 contract failure gates locally:

- Offline guest checkout within the 24-hour `authority_until` window, followed by authority expiry (`algapaySyncEngine.integration.test.ts`).
- Stale automatic debit confirmation rejection and single-use reservation locking (`algapayAutomaticConfirmation.integration.test.ts`).
- Credit, manual check, or void racing an active checkout or scheduled debit (`algapayDelegationConsistency.integration.test.ts`).
- Ambiguous delivery acknowledgement with `GET /v1/deliveries/{sendReference}` status check before retry (`algapayInvoiceDelivery.integration.test.ts`).
- Duplicated and reordered payment events, accounting sync echo suppression, and late ACH returns (`algapayMoneyPosting.integration.test.ts`).
- Restored appliance fencing and installation writer transfer (`algapayConnectionLifecycle.integration.test.ts`).

### Private AlgaPay sandbox service certification

Passing the local simulator suite validates AlgaPSA client logic, migrations, and CE/EE isolation, not live service deployment. Before enabling any pilot merchant, run the same pinned `v1` / `1.0` journey against the private AlgaPay sandbox service (`ALGAPAY_ENVIRONMENT=sandbox`, `ALGAPAY_BASE_URL=https://sandbox.api.algapay.com/v1` or the assigned private sandbox URL):

1. Activate one Pro (EE) tenant and one Essentials (CE) outbound-only installation with no public origin configured.
2. Finalize an eligible invoice, verify the published `hosted_url` works without a client portal session, and settle a sandbox payment.
3. Verify gross AR allocation, separate fee recording in `algapay_fee_records`, single workflow event emission, and accounting echo suppression (on Pro).
4. Execute the safe drain rollback sequence (Section 5) and confirm direct Stripe and offline invoicing stay unaffected.

## 3. Outage and outbound-only appliance recovery

### Outbound-only architecture and offline behavior

Hosted and on-prem appliance installations use one integration path over outbound HTTPS only. You do not configure a public PSA origin, inbound webhooks, or payment processor keys.

When an appliance loses connectivity to AlgaPay:

- Existing hosted pay links (`hosted_url`) remain usable by payers for guest checkout within the delegation's 24-hour `authority_until` window (`ALGAPAY_DEFAULT_AUTHORITY_MS`).
- In-flight card and ACH settlements continue completing on the AlgaPay side and queue in the per-connection event stream.
- Automatic debit confirmations (`automatic_debit` category in `evaluateCommandDispatchGate`, `packages/billing/src/services/algapay/syncPolicy.ts`) defer immediately while `status` is `offline` or `repair_required` is set, even before `authority_expires_at`.
- Once `authority_expires_at <= now`, `evaluateCommandDispatchGate` blocks new collection commands with `authority_expired`. Status reads (`read_reconcile`) and in-flight settlement ingestion stay allowed.
- Authority renewal (`POST /v1/payment-requests/{id}/renew`) is blocked with `renewal_blocked_offline` or `renewal_blocked_until_synced` until events or a snapshot reconcile cleanly.

### AlgaPay hosted checkout after credit or rollback

**Bridge `d622c61a` blocks release for existing customers.** The captain's human signoff `d88895a6-7f1b-497c-9a0e-028327e1c0c0` is also required before merge.

- **In PSA:** [The delegation mutation guard](../../packages/billing/src/services/algapay/delegationMutationGuard.ts) records the new balance and clears the stored hosted URL. [The hosted link resolver](../../packages/billing/src/services/algapay/hostedLinkResolver.ts) withholds new links and payment reminders for zero due or unresolved collection. [The automatic confirmation handler](../../packages/billing/src/services/algapay/confirmationHandlers.ts) checks and reserves the current balance before approving a scheduled debit. A browser already on the provider's page submits directly to AlgaPay.
- **Across the API:** [The outbox handlers](../../packages/billing/src/services/algapay/delegationMutationHandlers.ts) send `PATCH /v1/payment-requests/{id}` for partial credit or `POST /v1/payment-requests/{id}/withdraw` for full credit. Both carry `If-Match` and a stable `Idempotency-Key`. `GET /v1/payment-requests/{id}` reads canonical state for reconciliation. The [v1 client](../../shared/lib/algapay/v1/client.ts) has no checkout-session cancellation operation. Request amendment and withdrawal can return `409 active_collection_attempt` while a submitted payment is unresolved.
- **In AlgaPay:** Service revision `b84534856a13ee01c9e9fac69e0d873356df6c70` routes `POST /r/{token}/submit` through `server/checkout/service.ts` and `server/attempts/gate.ts`. Before contacting the processor, the gate binds the attempt to the current **provider** authority window, request revision, currency and ledger-verified collectible amount. The T010 case in `tests/checkout-and-inbox.test.ts` opens $150 tabs before the remote change. It asserts `stale_revision` after an acknowledged amendment to $100, `request_withdrawn` after acknowledged withdrawal, zero processor intents for both stale submissions, and a successful new $100 approval. Its race permits the $150 authorization when submission wins before the remote amendment. See the [AlgaPay service source and tests](https://github.com/Nine-Minds/alga-pay/tree/b84534856a13ee01c9e9fac69e0d873356df6c70).


At that same revision, `server/checkout/http.ts` resolves provider configuration on every submission. T010 verifies that an already-open tab receives HTTP 404 when the provider's checkout flag is disabled. In `server/config.ts`, either `ALGAPAY_FEATURE_ALGA_PAY=1` (or `true`) or an `alga-pay` entry in the comma-separated `ALGAPAY_FEATURE_FLAGS` enables the flag. This provider-wide gate applies to the AlgaPay service processing the submission. A PSA-only rollback leaves that provider configuration in place. The test establishes behavior for the disabled provider configuration. Existing-customer isolation in deployed environments and protection while an outbox update is pending still require evidence. [Submission handler](https://github.com/Nine-Minds/alga-pay/blob/b84534856a13ee01c9e9fac69e0d873356df6c70/server/checkout/http.ts#L47-L55) · [Provider configuration](https://github.com/Nine-Minds/alga-pay/blob/b84534856a13ee01c9e9fac69e0d873356df6c70/server/config.ts#L306-L326) · [T010 rollback case](https://github.com/Nine-Minds/alga-pay/blob/b84534856a13ee01c9e9fac69e0d873356df6c70/tests/checkout-and-inbox.test.ts#L1673-L1690)

Until the provider applies the change, the request can still have valid authority for the old amount. A PSA-only flag rollback stops admission through PSA and leaves provider authority in place. [The PSA delegation integration suite](../../server/src/test/integration/algapayDelegationConsistency.integration.test.ts) records this window with the emulator. It starts a $150 attempt, applies $50 or $150 credit with rollback before or after credit, observes pending amendment or withdrawal and a suppressed PSA link, then completes the original $150 attempt. That completion represents a payment already submitted to the provider. Continue ingesting that outcome against the original request. If PSA has recorded a pending payment or the remote settlement has yet to post to the invoice ledger, wait for the matching outcome or reconcile before accepting new credit or collection.

Before clearing the bridge, obtain a provider-backed way to close previously opened, unsubmitted sessions before a local balance or authority change takes effect, or enforce current authority, revision and collectible amount at authorization with a fence that covers the pending outbox interval and PSA flag rollback. Confirm which deployed provider revisions serve existing customers and exercise tabs opened before deployment. In a provider-backed test environment, submit an old $150 tab after partial credit ($100 due) and full credit ($0 due), while the corresponding outbox operation is pending and again after acknowledgment. Repeat across rollback. Retain redacted provider submission decisions and processor records showing zero stale authorizations, successful authorization of the genuine remainder, and reconciliation of any payment submitted before the change.

With `alga-pay` enabled, a direct debit stays on hold when Stripe reports success and PSA has yet to post the payment. If a Stripe intent lookup has no result, continue reconciling the original attempt. A lookup with no result does not establish that the debit failed.

An uncertain direct Stripe Checkout create request stays held across flag rollback. The local payment link UUID is sent in Checkout metadata. A verified expiry for that exact session can resolve the hold. An unpaid, completed asynchronous Checkout remains held until the matching payment is recorded or Stripe confirms definitive failure. When PSA cannot verify an expiry or asynchronous failure for a held Checkout, it returns HTTP 503 and keeps the event unprocessed. Stripe can redeliver the original event after the provider read recovers. Existing Stripe endpoints can use the payment settings webhook reconciliation to subscribe to `checkout.session.async_payment_failed` and `checkout.session.async_payment_succeeded`.

Stripe Checkout links created under the collection guard retain that ownership when `alga-pay` is disabled, including links with a reservation in Stripe metadata and no local guard marker. For a legacy link without a local marker, Stripe must verify the exact unpaid session, tenant, invoice, amount and currency, with no reservation or PaymentIntent. PSA confirms provider closure before applying credit. Uncertain expiry or a processing payment keeps credit held. A guarded successful session records its exact PaymentIntent. For older confirmed links missing the intent, a Checkout retry or refund delivery checks Stripe's session and the posted payment before repairing the reference. A missing or unrelated payment leaves collection held.

Stripe reports cumulative refunds. PSA records the guarded refund hold before attempting to post it. A temporary posting failure leaves the event retryable and the hold in place, including across rollback. If the matching payment settles first, PSA applies the verified refund before publishing the new balance. Subsequent snapshots for the same payment keep using the cumulative policy and post only the additional verified refund.

### Collect a restored balance after AlgaPay confirms withdrawal

A withdrawn request is terminal. AlgaPay v1 has no supported reopen or replace operation that ties a fresh collection request to the same PSA invoice, fences the previous checkout, and preserves correlation for late payments. PSA keeps the original request for reconciliation. Collect the restored receivable offline against the same invoice.

1. Open the invoice's AlgaPay status and refresh it. In AlgaPay, verify that the original request is **Withdrawn** and that it has no active checkout, pending payment, or unrecorded settlement. Compare its payment history with the PSA invoice. If any payment is unresolved, wait for the outcome and reconcile it before collecting.
2. Check the remaining balance in PSA after the reversal. Request the exact remaining amount by an offline method, such as a check. Send the invoice or remittance instructions without the retired AlgaPay link.
3. When the payment arrives, open **Billing → Invoicing → Finalized**, then choose **Record Payment** on the original invoice. Enter the received amount and the remittance reference. Verify that the reference appears once in the payment history and the remaining balance is zero.
4. In the invoice’s AlgaPay status, mark the discrepancy reconciled and note the verified withdrawal and offline payment reference. The hosted request stays withdrawn.

### Payer-data-free observability

Inspect sync health through Billing -> Payments (`AlgaPaySyncHealthBanner`) or by calling `getAlgaPaySyncObservability` / `getServerAlgaPaySyncObservability` (`packages/billing/src/services/algapay/syncObservability.ts` and `packages/billing/src/services/algapay/serverFactory.ts`). The report derives strictly from non-secret local tables and emits zero payer PII, credentials, or tokens:

| Metric | Meaning |
| --- | --- |
| `oldestPendingCommandAgeMs` | Age in milliseconds of the oldest `pending` or `in_flight` row in `algapay_command_outbox`. |
| `commands.pending`, `inFlight`, `parkedForCorrection` | Outbox backlog counts. `parkedForCorrection` counts `status = 'failed'` rows that require operator action rather than blind retry. |
| `lastCursor`, `lastSequence`, `lastPolledAt`, `lastSyncAt` | Current `algapay_event_cursors` position and last successful sync timestamp. |
| `authorityExpiry` | `activeDelegations`, `nearestExpiresAt`, `expiredCount`, and `expiringSoonCount` (within 4 hours by default). |
| `stuckConfirmations` | Active `algapay_attempt_reservations` past `expires_at` (or optional age threshold) and `oldestAgeMs`. |
| `reconciliationDiscrepancies` | Breakdown of `quarantinedEvents`, `parkedCommands`, `snapshotDiscrepancies`, `openReviewDiscrepancies`, `repairRequired`, `unknownFinancialSchemaBlocked`, `writerFenced`, and `remoteRevokeNeedsReconciliation`. |

### Recovery procedures

#### Outbox retry and backoff

`AlgaPaySyncEngine.dispatchOutbox` (`packages/billing/src/services/algapay/syncEngine.ts`) classifies every remote failure through `classifyOutboxCommandError`:

- **Transient failures** (transport timeouts, 5xx `AlgaPayServerError`, 429 `AlgaPayRateLimitError`): replayed with the original `Idempotency-Key` under bounded exponential backoff with jitter (`baseDelayMs: 1_000`, `maxDelayMs: 300_000`, `jitterRatio: 0.25`), honoring `Retry-After` up to `maxRetryAfterMs: 600_000`.
- **409 conflicts** (`revision_conflict`, `idempotency_conflict`, `active_collection_attempt`, `confirmation_conflict`): never blindly retried with stale payloads. The engine reads canonical remote state (`GET /v1/payment-requests/{id}`) and resolves or defers safely.
- **Validation or permanent errors** (400/422 `validation_error`, 404 `not_found`, `missing_grant`, `capability_disabled`): parked as `status = 'failed'` with a sanitized `last_error_code` (`sanitizeSyncErrorCode`). Fix the underlying invoice or permission issue before retrying.
- **Auth rejection** (`401` / `credentials_rejected`): connection moves to `offline` and marks `repair_required`. Run `reauthorizeAlgaPayConnectionAction` (with `algapay:manage_connection`) to refresh authorization.

#### Ordered event replay and paginated snapshot repair

`AlgaPaySyncEngine.pollEvents` fetches ordered envelopes via `GET /v1/events?after={cursor}&limit={n}` and applies each page plus the cursor update in a single local transaction. Financial effects deduplicate by `(transaction_id, allocation_id)` across events.

Snapshot repair via paginated `GET /v1/snapshot` (pinned to a consistent `high_water_cursor`) runs automatically when `autoRepair` is enabled, or on the next `runConnectionSync` cycle whenever `capabilities.sync.repair_required` is set. Trigger conditions:

- **`410 cursor_expired`**: `pollEvents` marks `repair_required` with reason `cursor_expired` and calls `repairFromSnapshot` to rebuild open delegations, transactions, reversals, and the high-water cursor before resuming event polling.
- **Sequence gap or reordered event stream**: `pollEvents` stops advancing the cursor, flags `repair_required`, and reconciles via `GET /v1/snapshot`.
- **Unknown financial schema version** (for example `schema_version: "2.0"` not in `ALGAPAY_SUPPORTED_FINANCIAL_SCHEMA_VERSIONS`): `pollEvents` quarantines the event in `algapay_event_inbox` (`_quarantine_reason: 'unknown_financial_schema_version'`), sets `capabilities.sync.unknown_financial_schema`, and halts cursor advancement. Upgrade AlgaPSA to a release supporting the new financial schema version, then let `repairFromSnapshot` catch up.
- **Database backup restore**: if the restored database has a lagging cursor or missing local state, mark the connection for snapshot repair (or run installation transfer if the node identity changed; see Section 4) so `GET /v1/snapshot` reconciles remote settlements before renewing authority.

#### Uncertain adjustment refunds

A refund acknowledgment confirms acceptance. AlgaPSA keeps the entitlement reserved until an authoritative financial event or snapshot establishes the outcome. Timeouts, interrupted sync and absent records leave that reservation held.

AlgaPay v1 provides no dedicated refund lookup endpoint and returns no echoed local correlation key. After a lost acknowledgment, the worker can replay the dispatched `POST /v1/refunds` with the persisted idempotency key and payload while an identity review holds new refunds, conversion and release. Authoritative snapshot evidence can also establish the outcome when it independently identifies the original attempt. A plausible match by amount and currency alone leaves the attempt unresolved.

A refund snapshot carries a provider reversal ID that remains the same when the reported transaction, allocation or routing details change. If those details conflict with local evidence, Finance can review the observation without another cash reversal. A newer snapshot that verifies the same reversal against the original refund command can clear its identity hold. Other unresolved observations still block compensation.

A definitively failed refund stays a possible owner of a later success on the same settlement. AlgaPSA records a separate refund, such as one issued in AlgaPay itself, once a complete snapshot lists the failed refund with status `failed`, matching its recorded transaction, allocation, payment, amount and currency, on a different row that shares no reversal, transaction or allocation ID with any other refund. Every failed attempt on the settlement needs this. A success reported by event alone waits for the next such snapshot. A success ever reported under the failed refund's refund ID stays held.

If a success is also pending against that failed refund, the failure has to be confirmed first. A snapshot that is newer than the pending success, fully routed and listing the failed refund and the outside refund as separate rows does both. It can take one further snapshot. Older or equal snapshots, and snapshots without the failed refund's request and reference, keep the hold.

If AlgaPay later reports the failed refund as succeeded, AlgaPSA posts it and opens a late-payment review. An outside refund on the same settlement posts once a complete snapshot lists the late success as `succeeded` under its own IDs, on a separate row. The late-payment review stays open and still blocks new adjustments. A refund that shares an ID with the late success, or was ever reported under its refund ID, stays held.

AlgaPSA keeps holding when the snapshot omits the failed refund, because a missing record does not prove failure. The AlgaPay v1 contract does not say whether snapshot history lists failed refunds. If AlgaPay omits them, these outside refunds stay unposted with no automatic exit, and Finance closing the review does not release them. The invoice still shows that money as paid during this time and has no outside-refund hold, so check AlgaPay for the real position. Escalate such a hold to AlgaPay to confirm what its snapshot reports.

**When an outside refund posts, and what Finance sees.** Two kinds of review are involved, and closing one does not close the other.

| Stage | Posted? | Review Finance sees | Collection hold from the outside refund |
| --- | --- | --- | --- |
| The refund could still be an Alga refund, including a failed one not yet listed by a snapshot | No | The refund identity review (`identity` kind), when one applies | Not started |
| AlgaPSA establishes that no Alga command made it, and posts it | Yes, once | An `other` item, "Refund made outside Alga" (`external_refund:<transaction_id>`) | Starts with the posting, if `alga-pay` is on |

A refund with no such uncertainty posts at once from its event or snapshot row, and goes straight to the second stage. The second stage applies the same way whether the refund posts directly, from a snapshot that releases an identity hold, or after being held from an event: see "Refunds made outside Alga" below. The posting and its review are written in one transaction, so neither exists without the other. The identity review that a snapshot verifies is resolved by that verification. A late-payment review stays open.

After a lost acknowledgment, replaying the command settles only that command's own refund. Any other refund held with it waits for a complete snapshot. A command that had not been sent stays unsent (`refund_reconciliation_required`) while the outside refund is unclassified, until a complete snapshot lists that refund.

**A failed Alga refund followed by an outside refund reported by event** does not post from the event. The event carries no proof about the failed refund, and unfamiliar IDs could be that same refund succeeding late. Until a complete snapshot arrives, the refund is not in the AR ledger, the identity review is the item to work, and no "Refund made outside Alga" item or hold exists. Both begin when it posts.

A conflicting observation can put several settlements under review. Matched financial evidence resolves the part of the review it covers and preserves the detection history. A linked settlement whose candidate commands were all still unsent can resume once the observation is accounted for. A settlement with a possible payment stays held until evidence covers it. Staff closure alone does not supply that proof.

Abandonment requires a current failed attempt, persisted proof that the effect did not occur, and a finance resolution. If verified cash later moves despite that failure, AlgaPSA records the reversal and opens a reconciliation item for the source settlement. The original failure, release history, and issued credit stay in the ledger.

When an ordinary refund succeeds late and its successor is an unsent retry or unissued replacement credit, AlgaPSA applies the original price correction to the invoice and excludes the redundant reservation from refundable capacity. Closing the review leaves the paid entitlement permanently ineligible for another refund or credit. A retry that may already have reached AlgaPay keeps its reservation until authoritative evidence establishes its outcome. Review the cash and credit already posted before taking any collection or accounting action.

#### Manual review queue and conflict triage

Completed external payments are always preserved in AR even when they conflict with local changes during an outage (for example, a payer completes a guest checkout while the appliance is offline and staff records a check or voids the invoice). AlgaPSA never auto-refunds, auto-writes-off, or double-debits a conflicting payment.

Quarantined conflicts appear in `algapay_reconciliation_discrepancies` and the Billing -> Payments review queue (`AlgaPayReviewQueuePanel`, `getAlgaPayOperationsOverviewAction`) with conflict kinds `currency`, `identity`, `balance`, `overpayment`, `non_payable_invoice`, `reversal_mismatch`, `payout_failed`, `dispute_opened`, and `other`:

1. Open Billing -> Payments -> Review Queue and filter by `open` discrepancies.
2. Inspect the linked invoice timeline (`AlgaPayInvoiceTimelinePanel` / `getAlgaPayInvoiceTimelineAction`) to verify the local AR ledger, effective vs. pending balance, and remote payment/return IDs.
3. Take the appropriate financial action manually (issue a permissioned refund via `refundAlgaPayPaymentAction` if the customer double-paid, apply a credit memo, or reconcile in accounting).
4. Record the resolution note via `resolveAlgaPayReviewDiscrepancyAction` (appends to immutable discrepancy `history` with actor and timestamp).
5. If an invoice delegation still carries an unresolved outside-settlement mismatch blocking authority renewal, record acknowledgement via `acknowledgeAlgaPayDelegationReconciliationAction` after confirming AR matches reality.

#### Repayment exceptions in Xero

A repayment refund leaves the original invoice owed again. Alga writes nothing to Xero for it: the accounting operation stays `blocked` with `xero_repayment_reversal_unsupported`. Xero payments can only be created or deleted, so an automatic correction would delete payment history and could stop halfway. A person with `algapay:refund`, `credit:create` and `accounting_integrations:remote_mutate`, and access to the adjustment, closes it:

1. Agree the treatment with the bookkeeper first. A locked period, a batch payment or a bank-reconciled line must be handled in Xero. Do not move a lock date to get past it without their approval. Never use a credit note, revenue credit or tax change, and do not refund again through the processor.
2. Find the operation (`accounting_sync_operations`, `operation = 'algapay_repayment_reversal'`). Its `alga_entity_id` is the repayment reference.
3. In Xero, remove the original payment from the invoice.
4. If the client kept paying part of it, record that retained amount (original payment less every repayment of it) against the same invoice, into the same account, with **Reference** `algapay:<alga_entity_id>`. Set the reference before saving. **Without it, polling imports the entry as a new payment and the invoice shows paid in Alga.** To recover, see **If the Reference was left off** below.
5. Close with `manuallyReconcileAlgaPayAccountingAction`: the reference is the new payment's Xero PaymentID, or `<original PaymentID>:removed` when nothing was retained. Give a reason.

The close is refused unless Xero shows the removed original and, for a part repayment, the named payment, on the original invoice and contact, with the same currency, sale total, tax and account, and an amount due equal to Alga's. Polling also reports that the removed payment could not be reversed locally (`linked_adjustment_payment`). That is expected, since Alga posted the repayment already: dismiss the task.

**Other adjustments on the same payment.** An ordinary refund or a split on the payment depends on it too. From step 3 until the repayment is closed, their operations show `review` (`provider_evidence_unavailable_or_conflicting`), or `blocked` (`xero_refund_account_unavailable`) if the refund is not yet exported. This is expected: close the repayment, and they recover on the next sync without writing anything twice. A refund made later leaves the account the removed payment was received into, which must still be active, able to take payments and in the same currency. A payment removed without a closed repayment behind it keeps them held.

A closed exception returns to `review` when Xero stops matching, or when the invoice balance later changes (for example the client pays again). Once Xero and Alga agree again, close it with the same reference.

These cases stay open:

- The retained payment recorded for a closed repayment is later deleted. The closure is bound to that PaymentID.
- One payment is partly repaid twice. Only the later repayment can be closed, on a payment carrying its reference. The earlier one stays in `review`, even if it was closed before. Closing the later one is enough to release the other adjustments on the payment.
- A repayment that cannot be closed at all (none was ever closed for the payment) also leaves the other adjustments on that payment held.

**If the Reference was left off.** Polling has imported the re-recorded payment as new money, so Alga shows too much received. Use this only while the repayment has not been closed. It was shown on the Xero emulator, not on real Xero. To run the accounting sync, press **Sync now** on the **Xero sync activity** card in Settings -> Integrations.

1. In Xero, delete the re-recorded payment, the one without the Reference. The original payment is already removed. Note the PaymentID of the one you delete.
2. Run the accounting sync. Confirm Alga reversed the imported payment: the invoice's payments show a negative entry for the retained amount with reference `reversal:<PaymentID>`, using the PaymentID from step 1. Xero and Alga do not agree yet, because the retained amount is not in Xero.
3. Record the retained amount again against the same invoice and into the same account, with **Reference** `algapay:<alga_entity_id>`. Set the reference before saving.
4. Run the accounting sync again. It should import no new payment.
5. Confirm the amount due is the same in Xero and Alga.
6. Close with `manuallyReconcileAlgaPayAccountingAction`, using the **new** payment's PaymentID, not the deleted one's. Give a reason.

#### Refunds made outside Alga

A refund issued in AlgaPay, not from Alga, appears once it is posted as an `other` item whose detail starts "Refund made outside Alga". It is posted at once unless it could still be a refund Alga requested, in which case it waits as described under "Uncertain adjustment refunds" and no item or hold exists yet. The money has already been posted as a payment reversal, so the invoice shows a balance again. No price reduction, credit note or credit was applied. While the item is unresolved, Alga does not ask for that balance (no payment link, checkout, reminder, autopay or publish, amend or renew sent to AlgaPay). Queued publish, amend and renew commands stay deferred with `external_refund_held`. Releasing an agreed repayment is refused as `reconciliation_required`, and a release already queued but not yet sent is parked as `repayment_release_reconciliation_required`; request it again once the item is resolved. The hold cannot stop AlgaPay from acting on a request it already has, so check the request there if that matters.

To classify and release:

1. Confirm why the refund was issued.
2. If the client still owes the amount, change nothing on the invoice.
3. If the client does not owe it, correct the invoice or apply credit so the balance is right.
4. Resolve the item with a note saying which you did. Resolving releases this refund's hold only; an invoice with two such refunds stays held until both are resolved. Replaying the same refund does not bring the hold back. Resolving it leaves any refund identity or late-payment review open, with its own restrictions on new adjustments, and resolving or verifying those leaves this item and its hold in place.

After finance resolves the last open outside-refund review item on a collectible invoice with a positive balance, AlgaPSA queues one durable `payment_request.resume_after_external_refund` outbox command (and dispatches it best-effort after commit; the background sync worker is the fallback). The handler reads the live remaining `balance_due` under lock, verifies the current remote request against posted AlgaPay payments, adopts the remote request if AlgaPay already shows it live and unexpired for that exact balance, or otherwise closes any live request for a different amount and issues a new **manual** payment request (no automatic charge, no automatic email on release) while retiring the old request ID. If finance applied credit while the hold was open, the resumed request reflects the net balance; if credited to zero, resolving the hold withdraws any still-live remote payment request (`payment_request.withdraw`) and queues nothing when the remote request is already terminal (`paid` or `withdrawn`). If collection cannot resume cleanly (for example another open review item, an active or lost dispute, a returned payment, an unreconciled outside settlement, a deliberate staff withdrawal, or a definitive AlgaPay rejection), the command parks as `external_refund_resume_reconciliation_required` (or `external_refund_replacement_rejected`) and the invoice remains uncollectible until staff resolves the blocker and acknowledges reconciliation (`acknowledgeAlgaPayDelegationReconciliationAction`), which re-queues the resume (and also recovers invoices whose outside-refund review item was released before automatic resume shipped). Deliberate staff withdrawals are never undone. System releases for Alga's own refunds (`matched_refund_command`) do not trigger resume.

Resolving needs `alga-pay` enabled. Holds survive the flag being turned off.

**Refunds requested in Alga.** A refund is recognised as Alga's by the IDs AlgaPay returns when it acknowledges the command. If the refund arrives before that acknowledgement, one dispatched, unacknowledged command with the same source payment, payment ID, amount and currency claims one matching refund, which is posted without a hold. The claim is settled when the command's outcome is known:

- Acknowledged with that refund: nothing is held.
- Acknowledged with a different refund: the claimed one gets a review item and is held.
- Ended as `failed` or `cancelled` without an acknowledgement, for any reason (rejection, 404, missing grant or capability, publish gate, conflict): the claimed refund is held, in the same transaction as the status change. It may be the refund Alga asked for if AlgaPay's response was lost. If the command is later retried and acknowledged with it, that review item resolves itself.

A claimed refund stays unheld while its command has no outcome and remains `pending` or `in_flight`: transient errors still being retried (there is no attempt limit), a connection that is offline, disconnected, revoked, rejecting credentials, writer-fenced or transferring, or outbound dispatch not running. A dashboard refund that looks exactly like such a command's refund is therefore collectible during that time. To find claims, check `metadata->>'legacy_refund_command_id'` in `algapay_transaction_identities` and compare the command's status in `algapay_command_outbox`.

Claims are only made while `alga-pay` is on, but they are settled regardless of the flag. A refund claimed with the flag on can gain a review item and hold after the flag is turned off; it can be resolved once the flag is on again.

**Feature flag lookup outages.** When a flag lookup fails during sync, Alga distinguishes the outage from `alga-pay` being evaluated off or PostHog being intentionally unconfigured (`not_configured`). Unmatched and provisional-legacy succeeded refunds are deferred without posting the payment reversal, so invoice balances do not reopen unheld while the flag state is unknown. Deferred refunds wait without a time limit, and sync logs a warning once any refund has waited at least 1 hour. When flag evaluation recovers, `algapay-sync` (`runConnectionSync` via `replayRefundsAwaitingFlag`) replays waiting refunds before dispatching queued outbox commands so each refund is recorded once, with a review item and collection hold when `alga-pay` is on or normally when it is off. Installations where PostHog is not configured (`not_configured`) are unaffected and post refunds immediately without deferral.

To inspect refunds waiting on a flag lookup, query `algapay_transaction_identities` where `transaction_kind = 'refund_awaiting_identity'`, `applied_at IS NULL`, and `metadata->'deferred_refund'->>'awaiting' = 'flag'`. During a prolonged PostHog outage, set `FEATURE_FLAG_TENANTS__ALGA_PAY` to resolve the flag locally so the next sync cycle replays waiting refunds without waiting on PostHog.

A `reversal_mismatch` item saying that reversals, refund credit and outstanding refunds exceeded the original payment means the source is over-committed. An entitlement counts once: a failed one that was released, or whose refund later succeeded, is no longer outstanding, unless a retry may already have reached AlgaPay. Issued refund credit always counts. Credit already issued or used is not changed, new refunds and adjustments on that source are refused, and requests already accepted can still execute. Review pending adjustment legs and refund commands on that payment.

## 4. Installation replacement and writer transfer

Every active AlgaPay merchant mapping tracks a monotonic `writer_generation` (`algapay_merchant_mappings.writer_generation`). Every outbound write through `AlgaPayPublishGate` sends the `X-Writer-Generation` header (`ALGAPAY_HEADERS.writerGeneration`).

### Transferring write authority to a replacement installation

Do not point a second active node at the same AlgaPay connection credentials without running an authorized transfer. Never move live payment requests across merchants, providers, or deployments silently.

To replace an installation or rotate the active writer:

1. Deploy the replacement installation with its own `ALGAPAY_INSTALLATION_ID` and the same `ALGAPAY_ENVIRONMENT` (restoring the tenant database backup so existing `algapay_connections`, `algapay_merchant_mappings`, and `algapay_invoice_delegations` rows are present).
2. As an administrator with `algapay:manage_connection`, initiate the transfer via `initiateAlgaPayTransferAction` (`AlgaPayConnectionService.initiateTransfer`, passing `reason: 'transfer'` or `'writer_rotation'`). This immediately sets active merchant mappings to `status = 'transferring'`, fencing all outbound publishes, and calls `POST /v1/connections/current/reauthorize` with the new installation's derived `installation_reference`.
3. Have the merchant administrator approve the transfer at the returned single-use `approval_url`.
4. Complete the exchange by polling (`pollAlgaPayConnectionAction` / `completeTransferExchange`). AlgaPay rotates credentials and increments `writer_generation`. The connection enters `capabilities.transfer.state = 'reconciliation_pending'` and keeps writes blocked.
5. Run `reconcileAlgaPayTransferAction` (`AlgaPayConnectionService.reconcileTransfer`) on the target installation. It verifies `row.installation_ref` matches the target installation, verifies `writer_generation` strictly advanced, fetches a complete `GET /v1/snapshot`, reconciles all existing `algapay_invoice_delegations` without mutating pinned routing fields (`connection_id`, `mapping_id`, `merchant_ref`, `provider`), advances `algapay_event_cursors`, and atomically unblocks mappings back to `status = 'active'`.

If snapshot reconciliation fails for any reason, the transaction rolls back and the new writer stays fenced. Fix the discrepancy and rerun `reconcileAlgaPayTransferAction`.

### Handling a restored backup or old node

If an older node or restored backup comes back online with a superseded `writer_generation`:

- AlgaPay rejects its requests with HTTP `403 stale_writer_generation`.
- `AlgaPayPublishGate` and `AlgaPaySyncEngine` immediately fence the stale installation locally: they set `capabilities.writer_fenced = { reason: 'stale_writer_generation', ... }`, retire local mappings, and stop all polling and outbox dispatch on that node (`skipReason: 'stale_writer_generation'`).
- Do not force writes from the old node or manually clear `writer_fenced` in the database. Decommission the old node, or if the restored backup is the intended active server, run the authorized transfer and snapshot reconciliation flow above (`initiateTransfer` -> approval -> `poll` -> `reconcileTransfer`).

## 5. Safe drain on rollback

### Feature flag gates during rollback

Every server action and background path checks `alga-pay` differently. Check this matrix before flipping the flag so you do not lock yourself out of staff withdrawal or revocation controls prematurely:

| Component | File | Requires `alga-pay` flag ON? | Behavior when `alga-pay` is OFF |
| --- | --- | --- | --- |
| Invoice finalization delegation | `packages/billing/src/actions/invoiceModification.ts` | Yes (`isAlgaPayConfigured() && featureFlags.isEnabled('alga-pay')`) | Finalization commits normally with zero new `algapay_invoice_delegations` or `payment_request.publish` outbox commands. |
| Background sync & AR posting | `server/src/lib/jobs/handlers/algapaySyncHandler.ts` | **No** (checks `isAlgaPayConfigured()` and `tenantsWithActiveAlgaPayConnections` only) | Continues polling events, running snapshot repair, and posting in-flight settlements, fees, refunds, returns, disputes, and payouts to AR as long as env vars, credentials, and a non-disconnected connection remain intact. |
| Connection management actions | `packages/billing/src/actions/algapayConnectionActions.ts` | Yes (`gate()` checks `alga-pay` first, then `algapay:manage_connection`) | Refuses with `notEnabled`. Includes `revokeAlgaPayConnectionAction` and `retryAlgaPayRemoteRevokeAction`. |
| Delegation withdrawal & renew actions | `packages/billing/src/actions/algapayDelegationActions.ts` | Yes (`gateFlagAndActor()` checks `alga-pay` first) | Refuses with `notEnabled`. Includes `withdrawAlgaPayInvoiceDelegationAction` and `acknowledgeAlgaPayDelegationReconciliationAction`. |
| Staff operations & refund actions | `packages/billing/src/actions/algapayOperationsActions.ts` | Yes (checks `alga-pay` first) | Refuses with `notEnabled`. Includes `getAlgaPayOperationsOverviewAction`, `resolveAlgaPayReviewDiscrepancyAction`, and `refundAlgaPayPaymentAction`. |
| Billing profile & client portal actions | `packages/clients/src/actions/algapayBillingProfileActions.ts`, `packages/client-portal/src/actions/client-portal-actions/clientAlgaPayActions.ts` | Yes (checks `alga-pay` first) | Refuses with `notEnabled`. |

### Ordered rollback procedure

Follow these five steps in order. Do not skip directly to deleting secrets or revoking the connection while payments are still in flight.

#### Step 1: Stop new delegations

Choose one of two mechanisms depending on whether staff still need the Billing -> Payments UI to withdraw open requests and review discrepancies:

- **Controlled drain (recommended when open requests must be withdrawn via UI):** Set `enabled: false` in `default_billing_settings.algapay_preferences` (and clear any client/profile overrides that force `enabled: true`) while keeping `alga-pay` enabled for billing staff. New finalized invoices evaluate to `disabled_by_preference` and create zero delegations or outbox rows, while staff keep access to Billing -> Payments to withdraw open requests, process refunds, resolve review items, and revoke the connection.
- **Immediate dark cutoff:** Remove the tenant from `FEATURE_FLAG_TENANTS__ALGA_PAY` (or disable `alga-pay` in PostHog). New finalized invoices immediately stop creating delegations and all AlgaPay UI and server actions refuse. Background `algapay-sync` keeps reconciling existing obligations automatically. Re-enable `alga-pay` briefly for the tenant only when you are ready to run staff withdrawal, discrepancy resolution, or connection revocation actions (or run `AlgaPayConnectionService` / withdrawal operations through an authorized admin workflow).

Verify that newly finalized invoices produce zero new rows in `algapay_invoice_delegations` and `algapay_command_outbox`.

#### Step 2: Keep processing outcomes

Leave `ALGAPAY_ENVIRONMENT`, `ALGAPAY_INSTALLATION_ID`, `ALGAPAY_BASE_URL` (if set), the tenant secret store entries (`algapay_credentials_<connectionId>`), the active `algapay_connections` row, and the `algapay-sync` schedule running throughout the drain window.

Wait for all pending ACH debits, in-flight card attempts, refunds, disputes, returns, and payouts to settle and post to AR. Remember that `AlgaPaySyncEngine.runTenantSync` skips `disconnected` connections, so do not revoke the connection until in-flight outcomes finish reconciling.

#### Step 3: Drain or withdraw open requests before changing providers

Before switching the default payment provider or revoking the connection, check `getAlgaPaySyncObservability` and `algapay_*` tables for the tenant and confirm:

1. Zero active rows in `algapay_attempt_reservations` (`status IN ('reserved', 'confirmed')`).
2. Zero `pending` or `in_flight` rows in `algapay_command_outbox`.
3. Zero delegations with pending ACH or in-flight payment attempts (`collection_pending` / `payment.processing`).
4. Zero unresolved items in `algapay_reconciliation_discrepancies` (`resolved_at IS NULL`).
5. Every open, uncollected delegated invoice (`state NOT IN ('paid', 'withdrawn')`) is withdrawn through `withdrawAlgaPayInvoiceDelegationAction` (requires `algapay:withdraw` and `alga-pay` enabled) and its `payment_request.withdraw` outbox command completes (`state = 'withdrawn'`).

#### Step 4: Revoke the connection safely

Once drain and withdrawals are complete, disconnect via `revokeAlgaPayConnectionAction` (`confirm: true`, requires `algapay:manage_connection` and `alga-pay` enabled) or `AlgaPayConnectionService.revoke`:

1. **Local cut first:** AlgaPSA atomically sets `status = 'disconnected'`, `health = 'revoked'`, sets `revoked_at`, retires merchant mappings (`status = 'retired'`, `is_default = false`), deletes `algapay_poll_handle_<connectionId>`, and persists `capabilities.remote_revoke_pending` with the target remote `connection_id`, reason, and one `Idempotency-Key`. Credentials stay in the secret store strictly to complete remote revocation.
2. **Idempotent remote revoke:** AlgaPSA sends `POST /v1/connections/current/revoke` with the persisted `Idempotency-Key` and request body.
3. **Verified confirmation before secret deletion:** `checkRevokeConfirmation` accepts only a schema-valid HTTP 200 matching the expected `connection_id`, environment, installation/tenant binding, `status: 'revoked'`, and a non-null `revoked_at`. Only after persisting `remote_revoke_confirmation` does AlgaPSA delete `algapay_credentials_<connectionId>` and clear `remote_revoke_pending`.
4. **Recovering unconfirmed revokes:** If remote revoke returns a transient error (`remote_revoke_failed`) or an ambiguous/permanent answer (`needs_reconciliation` on 404, 403/409 `connection_revoked`, mismatched binding, missing `revoked_at`, missing credentials, or exhausted retries), credentials are NOT deleted and the connection remains locally blocked. Retry transient failures with `retryAlgaPayRemoteRevokeAction` (replays the exact stored `Idempotency-Key` and body). For `needs_reconciliation`, verify revocation status directly in the AlgaPay merchant console before clearing anything. If credential deletion itself failed after confirmation (`cleanup_pending`), calling `retryAlgaPayRemoteRevokeAction` repeats only secret deletion with zero remote calls.

After revocation confirms, disable `alga-pay` for the tenant if it was kept enabled during controlled drain.

#### Step 5: Preserve audit history and verify non-AlgaPay billing

Never delete or truncate `algapay_*` tables, `invoice_payments`, allocations, `algapay_fee_records`, `algapay_reconciliation_discrepancies`, or `audit_logs` during or after rollback. All 16 AlgaPay tables retain historical records for accounting, dispute, and audit continuity:

- `algapay_connections`, `algapay_merchant_mappings`, `algapay_invoice_delegations`
- `algapay_command_outbox`, `algapay_event_inbox`, `algapay_event_cursors`
- `algapay_delivery_records`, `algapay_attempt_reservations`
- `algapay_transaction_identities`, `algapay_allocation_identities`, `algapay_fee_records`
- `algapay_payouts`, `algapay_disputes`, `algapay_reconciliation_discrepancies`
- `algapay_billing_profile_authorizations`, `algapay_invoice_cap_approvals`

Confirm after rollback that:

- On Pro (EE), pre-existing direct Stripe checkout and autopay profiles keep routing through direct Stripe (`autopayBridge` / `resolveInvoiceCollectionOwner`) without interference.
- On both Pro and Essentials, offline invoices (`check`, `bank_transfer`) finalize and accept manual payment entry (`recordManualInvoicePayment`) normally.

## 6. Pre-pilot handoff boundary

Keep `alga-pay` off for customer tenants until service owners and leadership sign off on these open pre-pilot decisions:

- **Launch currencies:** Confirm the launch currency set (for example US/USD pilot) through merchant capability configuration. Do not hardcode currency assumptions in AlgaPSA.
- **Collection authority duration:** Confirm the production default for `authority_until` (currently 24 hours in `ALGAPAY_DEFAULT_AUTHORITY_MS`).
- **Event retention window:** Confirm how long AlgaPay retains events before returning `410 cursor_expired` and requiring snapshot repair.
- **Customer messaging:** Approve final payer-facing email, reminder, receipt, and portal copy.
- **PDF retention policy:** Confirm how long AlgaPay retains opt-in transferred invoice PDFs.
- **Merchant terms:** Finalize legal merchant terms and `terms_ref` versioning.
- **Saved-method migration:** Obtain separate approval before planning any migration of existing direct Stripe saved payment methods or mandates.
