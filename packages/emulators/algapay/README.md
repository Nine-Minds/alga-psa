# `@alga-psa/emulator-algapay`

Deterministic sandbox simulator for the AlgaPay v1 integration contract (`defaultPort: 4130`), mounted under `/v1`. The `algasim` suite serves it only with `ALGASIM_OPT_IN=algapay` (set in `packages/emulators/compose.yml`).

It imports the frozen v1 schemas, error envelopes, and fixtures directly from `@alga-psa/shared/lib/algapay` (bundled into `dist/` at build time so the standalone `algasim` image requires no monorepo dependencies) and uses `env.clock.now()` / `env.rng()` for deterministic protocol fixtures. The optional browser journey uses random approval and session identifiers.

## Vendor surface (`/v1`)

| Route | Behaviour |
| --- | --- |
| `POST /v1/connections` | Starts onboarding; returns single-use `approval_url`, expiring `poll_handle`, and `expires_at` |
| `POST /v1/connections/exchange` | Polls/exchanges an approved `poll_handle` once for a scoped connection and renewable bearer/refresh credentials |
| `POST /v1/connections/credentials/refresh` | Rotates credentials for an active connection using a valid `refresh_token` |
| `GET /v1/connections/current` | Returns canonical merchant, grants, verification state, capabilities, terms, health, `writer_generation`, and `environment` |
| `POST /v1/connections/current/revoke` | Revokes the connection immediately (blocks future writes, preserves financial history) |
| `POST /v1/connections/current/reauthorize` | Starts a transfer/writer-rotation onboarding flow that increments `writer_generation` upon exchange |
| `POST /v1/customers` | Upserts an opaque `external_reference` billing profile (with optional consented contact) |
| `POST /v1/payment-requests`, `GET /v1/payment-requests/:id` | Creates and reads payment requests; enforces capability/grant gates and 24h `authority_until` |
| `PATCH /v1/payment-requests/:id`, `POST /v1/payment-requests/:id/{renew,withdraw}` | Enforces `If-Match` revision, `Idempotency-Key`, and active collection attempt serialization (`409` with `current_state`) |
| `POST /v1/payment-requests/:id/deliveries`, `GET /v1/deliveries/:sendReference` | Records deliveries keyed by `send_reference` and supports status lookup after ambiguous responses |
| `POST /v1/confirmations` | Validates single-use `attempt_id`, deadline, authority, and exact request binding for `approve` or `defer` |
| `GET /v1/events` | Ordered per-connection event feed (`after`, `limit`, bounded `wait_seconds`); answers `410 cursor_expired` below retention floor |
| `GET /v1/snapshot` | Frozen paginated recovery snapshot carrying consistent `high_water_cursor`, open requests, transactions, and reversals |
| `GET /v1/payments`, `GET /v1/payments/:id`, `GET /v1/payouts`, `GET /v1/payouts/:id`, `POST /v1/refunds` | Read financial records and create immutable refunds referencing `original_transaction_id` |

## Controls

- **Seeders:** `connection`, `fixture-dataset`
- **Actions:** `approve-onboarding`, `abandon-onboarding`, `revoke-connection`, `rotate-writer-generation`, `start-guest-checkout`, `complete-collection-attempt`, `fail-collection-attempt`, `request-confirmation`, `return-payment`, `emit-payout`, `emit-delivery-feedback`, `expire-event-cursor`, `emit-unknown-schema-event`
- **Faults:** `lost-response` (commits server-side then drops socket or sends 502), `operation-fault` (409/429/5xx with optional `Retry-After` seconds or HTTP-date and `currentState`), `event-anomaly` (`gap`, `reorder`, `duplicate`), plus inherited `transport:latency`, `transport:error`, `transport:connection-reset`
- **State views:** `connections`, `customers`, `payment-requests`, `deliveries`, `confirmations`, `events`, `payments`, `payouts`, `refunds`, `faults`

## Hosted merchant onboarding sandbox

Set `ALGASIM_ALGAPAY_HOSTED_ORIGIN=http://127.0.0.1:4130` on the emulator process to turn on the browser journey for new sandbox connections. Use the same loopback host and port that the browser uses. On a local PSA instance, enable the AlgaPay feature and use `ALGAPAY_ENVIRONMENT=sandbox` and `ALGAPAY_BASE_URL=http://127.0.0.1:4130/v1` with an installation ID reserved for the demo.

1. In Billing → Payments, start hosted onboarding and select **Open AlgaPay approval**.
2. Create a sandbox account, simulate identity verification and enter a fictional business name. Review fees, permissions and sandbox terms before approving.
3. Open the sandbox provider and choose **Complete sandbox verification**. Return to the original AlgaPSA tab and select **Check status**, or **Refresh status** if AlgaPSA has already exchanged the approval.
4. To demonstrate an interruption, approve and check status in AlgaPSA before completing provider verification. Select **Resume verification**, then **Open AlgaPay approval** to start a fresh provider session for the same merchant. Exchange the recovery in Billing and refresh status after submitting a provider outcome. Recovery preserves the original grant, terms acceptance, PDF sharing decision and writer generation. Provider sessions expire after 10 minutes. Submit a pending review to exercise the AlgaPSA review state. The `resolve-hosted-verification` control action takes the onboarding ID and a decision of `ready` or `restricted`.

Approval redirects to a browser-bound merchant status page. Once Billing exchanges the approval, reopening the initial link shows recovery instructions even in the same browser. Use the status page to continue verification.

To check the consent outage paths, arm an `operation-fault` with operation `hosted-pricing` or `hosted-terms`, status 503 and remaining 1 before submitting approval. The retry retains the PDF choice for that review only and requires fresh terms acceptance. Changing the business or switching accounts invalidates the previous review.

Keep automatic approval disabled when demonstrating the hosted journey. The hosted UI uses synthetic identities, fixture fees and terms, and simulated provider outcomes. It never connects to a payment processor. Start a new approval from Billing → Payments if the original request expires or the browser session is lost before approval.

The HTTP tests run with `npm run test -w @alga-psa/emulator-algapay`. With Playwright Chromium installed, run the separate T006 keyboard, viewport and recovery suite with `npm run test:browser -w @alga-psa/emulator-algapay`.
