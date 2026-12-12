# `@alga-psa/emulator-algapay`

Deterministic sandbox simulator for the AlgaPay v1 integration contract (`defaultPort: 4130`), mounted under `/v1`. The `algasim` suite serves it only with `ALGASIM_OPT_IN=algapay` (set in `packages/emulators/compose.yml`).

It imports the frozen v1 schemas, error envelopes, and fixtures directly from `@alga-psa/shared/lib/algapay` (bundled into `dist/` at build time so the standalone `algasim` image requires no monorepo dependencies) and uses `env.clock.now()` / `env.rng()` exclusively.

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
