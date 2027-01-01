# Scratchpad: Stripe restricted API keys

## Context
- Source: ticket alga-2026-0002833. Earlier roadmap items for the same request exist (May 2026 and Sept 2026); at least three customers asked.
- Researched 2026-11-12 against origin/main. No PR, branch or board card existed for rk_ support.

## Key facts
- Prefix check is client-side only: PaymentSettings.tsx (`!secretKey.startsWith('sk_')`) and StripeConnectionSettings.tsx. `connectStripeAction` checks only `pk_` on the publishable key.
- Tenant key secret name: `stripe_payment_secret_key`. Read only in payment-actions.ts, StripePaymentProvider.ts, stripeWebhookEvents.ts. Webhook signing secret is separate (`stripe_payment_webhook_secret`).
- connectStripeAction swallows webhook errors (logs a warning, still stores the key). With a restricted key missing webhook_write this connects but never reconciles payments.
- Connect path reuses an existing webhook endpoint when a signing secret is stored (updates events), and preserves settings (alga-2026-0002724). The connected UI state has only Disconnect, which deletes the webhook.
- Errors mapped only for `StripeAuthenticationError` at three sites in payment-actions.ts (connect, test connection, one more).
- Existing tests to extend: `ee/server/src/__tests__/unit/payments/connectStripeAction.reconnect.test.ts` (mocks stripe, secrets, db), `paymentSettingsValidation.test.ts`. A Stripe emulator exists in packages/emulators/stripe but cannot tell us what real Stripe enforces for restricted keys.
- Locales with the strings: de en es fr it nl pl pt sv (xx, yy pseudo-locales have none). Keys: billing-settings `invalidSecretKey`, `secretKeyPlaceholder`; integrations `secretKeyPlaceholder`, `secretKeyFormat`.

## Stripe documentation (read 2026-11-12)
- Restricted keys start `rk_live_` / `rk_test_`; per-resource None / Read / Write; write implies read; GET = read, POST/DELETE = write. Drop-in replacement for sk_ in server code.
- Stripe doc says a missing permission returns an invalid-request error whose message says which permission to add (SDK type/code not documented; spike).
- Permission ids (API permissions reference): checkout_session_read/write, customer_read/write, payment_intent_read/write, payment_method_read/write, setup_intent_read/write, charge_read/write, webhook_read/write. `customers/{id}/payment_methods` needs payment_method_read. customers/search needs customer_read.
- The reference table fetched did not list `GET /v1/account` or `POST /v1/payment_intents`; it was a partial fetch. Confirm against the Dashboard resource list or a real key.

## Decisions
- Single permission manifest drives checks, errors, UI help, docs and a drift test (general mechanism rather than hard-coding the list in docs).
- Connect fails on missing webhooks/core-payments permissions, warns on auto-pay/import ones.
- Replace key in place (Update API keys) reusing the connect path, instead of disconnect then connect.
- No feature flag: additive, sk_ behaviour unchanged.

## Commands
- Run unit tests from `ee/server`: `npx vitest run src/__tests__/unit/payments`.
- Create the test key: Stripe Dashboard (test mode / sandbox) → Developers → API keys → Create restricted key.

## Draft Implementation evidence (2026-11-20)

### Stripe authorization observations
- The implementation environment had no Stripe credential available (no `STRIPE`-named environment variables), and no authorized `rk_test_` was supplied through another channel. No request was sent to Stripe. The Stripe emulator was not used to infer authorization behavior.
- `accounts.retrieve()` access under a restricted key is **not verified**. The connect flow now requires a successful `webhookEndpoints.list({ limit: 1 })` manifest read for key validation and treats account lookup as best-effort.
- No write probe was run, and no Stripe object was created or modified by a probe. Every write permission stays `checked on first use`; its reason is included in the manifest and UI help.
- The Stripe SDK error type/code/message for permission denial is **not verified live**. Mocked regression coverage uses the expected invalid-request shape (`StripeInvalidRequestError`, `parameter_invalid_empty`, message naming the permission). Authentication and other errors do not parse as permission denials.

### Implementation
- Added `stripePermissionManifest.ts` as the tenant-key permission source for `webhooks`, `core-payments`, `saved-cards-auto-pay`, and `customer-import`, including shared permissions and write-implies-read annotations.
- Shared strict secret-key validation accepts `sk_live_`, `sk_test_`, `rk_live_`, and `rk_test_` formats and runs in both forms and the server action before constructing a Stripe client.
- Connect checks manifest list reads with `limit: 1`; required read denials fail before writes. Webhook endpoint permission errors fail connect and are translated by capability and permission id before storing the replacement API secret. Optional read denials return unavailable capability/permission details. Account retrieval is best-effort.
- Added in-place **Update API keys** UI. The existing connect path retains the endpoint and signing-secret path for same-account replacement and merges saved payment settings. Failed webhook replacement is covered by a test that asserts no vault writes and no provider-row changes.
- Both key forms show collapsed capability-grouped permission help, with first-use checks marked. Test connection reports capability statuses. Updated all requested locale files.
- Corrected both documentation sources. The nm-store source is isolated in worktree `/tmp/nm-store-stripe-restricted-keys` on branch `docs/stripe-restricted-tenant-keys`; its local commit is recorded separately.
- The repo test compares every docs-table capability, permission id, access level and covered operation to the manifest. Set `STRIPE_PUBLISHED_DOC_PATH` to verify the separate published source; the test does not hardcode Robert's checkout path. SDK drift scanning covers all calls in the three designated files, and a synthetic `stripe.refunds.create()` call is detected as uncovered.

### Verification completed
- `npx vitest run src/__tests__/unit/payments` plus `src/components/settings/integrations/__tests__/StripeConnectionSettings.restrictedKey.test.tsx`: **15 files, 116 tests passed**. The published docs parity path was supplied with `STRIPE_PUBLISHED_DOC_PATH`.
- `NODE_OPTIONS='--max-old-space-size=24576' npm run typecheck`: **passed**. The default 4 GB heap and an 8 GB retry both ran out of memory; 24 GB completed.
- `npm run build`: outcome to be recorded after completion.
- The app server was not started. The pre-existing root `package-lock.json` modification remains excluded from implementation changes.

### T012 manual coverage and remaining live checks
- Mocked only: key format rejection before first Stripe call; equivalent success results for fake `sk_test_` and `rk_test_`; denied `customer_read` core preflight; denied `setup_intent_read` optional warning; `webhook_write` denial during actual existing-endpoint update; failed replacement preserves provider config, endpoint id, signing-secret path, and settings without writing vault secrets.
- Not exercised against Stripe: Checkout payment and webhook invoice reconciliation; saved-card setup; auto-pay charge; customer import; removing each of `webhook_write`, `checkout_session_write`, `payment_intent_write`, and `customer_read`; any write permission probe; `accounts.retrieve()` restricted-key behavior. These remain reviewer live checks when a restricted test key is available.
- No same-account enforcement was added, per scope. A restricted key for another Stripe account remains an open risk from the original plan.
- Initial production build failed because workspace package `@alga-psa/jobs` did not have generated `dist` outputs for its declared `./fanout` and `./runner` exports. `npm run build --workspace=@alga-psa/jobs` generated the workspace outputs successfully (ignored build artifacts); the application build was rerun afterward.
- Separate nm-store documentation commit: `382767c9d7526967298f404b923a3da377e7d531` on local branch `docs/stripe-restricted-tenant-keys` (worktree clean; original nm-store worktree and branch were left untouched).

## Reviewer repair evidence (2026-11-20)
- Permission parsing recognizes SDK `StripePermissionError` errors and falls back to the manifest operation when a 403 message omits the permission ID. Non-permission authentication and connection errors stay on their existing error paths. Webhook setup and retry carry the failing operation into translation; the Stripe payment provider wraps deferred SDK operations so first-use denials are translated at the operation boundary. Test Connection includes per-capability status data even when a required permission is denied, and both forms render those results.
- Added `checkout.sessions.list`, `charges.list`, and `paymentMethods.list` as read probes. The nested Checkout operation is resolved segment by segment, and each probe uses `{ limit: 1 }`. `setup_intent_read` is shared by `saved-cards-auto-pay` and `customer-import`; optional denial permits connect and reports both unavailable capabilities.
- A connected tenant's saved webhook endpoint ID now takes precedence over URL matching. Replacement does not choose a duplicate legacy URL, and a failed provider-row update restores the previous API secret in the vault. Standard `sk_` initial connect retains partial success for non-permission webhook failures; permission failures remain blocking, and replacement failures retain the active connection.
- Added behavioral coverage for duplicate endpoint URLs, post-vault-write database failure, standard-key partial success, SDK `StripePermissionError` preflight and actual webhook update, shared optional capability warnings, and Test Connection required-denial status payload.
- Corrected both docs tables to match manifest operations and shared capabilities. The published source repair was committed separately as `a2f24d27eae322979f91491be69848a15e2b2371` on `docs/stripe-restricted-tenant-keys` in the isolated nm-store worktree.
- Final verification after deferred-error translation: from `ee/server`, `npx vitest run src/__tests__/unit/payments` passed (14 files, 120 tests). `STRIPE_PUBLISHED_DOC_PATH=/tmp/nm-store-stripe-restricted-keys/packages/nm-store/src/site/content/docs/online-payments.md npx vitest run src/__tests__/unit/payments/stripePermissionManifest.test.ts src/components/settings/integrations/__tests__/StripeConnectionSettings.restrictedKey.test.tsx` passed (2 files, 16 tests), including manifest/docs parity for both sources and SDK drift detection. `NODE_OPTIONS='--max-old-space-size=24576' npm run typecheck` passed. Default-heap `npm run build` exited 134 on Node heap OOM; `NODE_OPTIONS='--max-old-space-size=24576' npm run build` passed on final code (existing Next/Webpack warnings and dynamic-route diagnostics). A detached dev server was already running for this checkout at inspection and was stopped; no app server was started for verification.
- No authorized Stripe test key was supplied; this remains a mocked spike, not live Stripe evidence. No write permission behavior, `accounts.retrieve()` authorization, Checkout payment/webhook reconciliation, saved-card setup, auto-pay charge, customer import, or removal of `webhook_write`, `checkout_session_write`, `payment_intent_write`, and `customer_read` was exercised live. T012 and the live write-probe observations remain outstanding for a reviewer with an authorized Stripe test account.

## Follow-up reviewer repairs (2026-11-20)
- Preserved Stripe's augmented paginated list promise in the permission-aware SDK wrapper. It now proxies the original list promise instead of returning its `.catch()` result, retaining `autoPagingToArray` and translating permission errors raised while fetching later pages using the original operation's manifest entry.
- Added `setupIntents.retrieve` to `setup_intent_read` and `paymentMethods.update` to `payment_method_write`; updated both docs tables. The drift check now scans both local `stripe.*` calls and `(await this.getStripe()).*` calls, with a synthetic uncovered call test for the latter syntax.
- Webhook retry now displays its translated permission error. Payment Settings again displays the localized `connectPartialSuccess` message when a standard-key connection succeeds but webhook setup does not. Component tests cover both UI outcomes.
- Credential storage and provider-row commit now run under a tenant-scoped PostgreSQL transaction advisory lock. The previous secret is read while holding the lock, and rollback restores it only if the current vault value still equals this request's replacement. A concurrent rotation regression confirms that a failed first request cannot undo a later successful replacement.
- Provider tests use the installed Stripe SDK with a stubbed HTTP transport to exercise `listCustomersForImport`, `getCustomerImportSnapshot`, retained pagination methods, and a 403 permission failure on a later page. This is still mock-transport coverage, not a live Stripe check.
- Durable workflow fact `261aa12f-9648-4f32-b2a9-70188b346c6f` records the SDK pagination behavior, added operation coverage, drift roots, and serialized rollback finding.
- Outstanding live Stripe evidence is unchanged: no authorized key was supplied, so all write-permission probes, `accounts.retrieve()` behavior, Checkout/reconciliation, saved-card setup, auto-pay, customer import, and four permission-removal cases remain unchecked. T012 remains open.
- Follow-up published-content docs commit: `0b31f7fc74c7e215a2d16e2427a56ccd533e22b6` on the isolated `docs/stripe-restricted-tenant-keys` worktree.

### Follow-up verification (2026-11-20)
- From `ee/server`, `npx vitest run src/__tests__/unit/payments` passed: 15 files, 124 tests.
- `STRIPE_PUBLISHED_DOC_PATH=/tmp/nm-store-stripe-restricted-keys/packages/nm-store/src/site/content/docs/online-payments.md npx vitest run src/__tests__/unit/payments/stripePermissionManifest.test.ts src/components/settings/integrations/__tests__/StripeConnectionSettings.restrictedKey.test.tsx src/components/settings/billing/__tests__/PaymentSettings.restrictedKey.test.tsx` passed: 3 files, 18 tests. This covers both docs tables against the manifest, local SDK operations including a synthetic uncovered `getStripe()` call, retry permission messaging, and standard-key partial-success messaging.
- `NODE_OPTIONS='--max-old-space-size=24576' npm run typecheck` passed. `NODE_OPTIONS='--max-old-space-size=24576' npm run build` passed on final code with existing Next/Webpack warnings and dynamic-route diagnostics. The app server was not started for these checks.
- Provider transport tests exercised actual Stripe SDK pagination over a stubbed HTTP transport; they are mocked coverage, not live Stripe behavior. All live checks and T012 listed above remain pending authorized credentials.

### Exact verification commands
Run from `ee/server` unless noted:

```bash
export NM_STORE_ROOT=/path/to/nm-store-worktree
STRIPE_PUBLISHED_DOC_PATH="$NM_STORE_ROOT/packages/nm-store/src/site/content/docs/online-payments.md" npx vitest run src/__tests__/unit/payments src/components/settings/integrations/__tests__/StripeConnectionSettings.restrictedKey.test.tsx
NODE_OPTIONS='--max-old-space-size=24576' npm run typecheck
NODE_OPTIONS='--max-old-space-size=24576' npm run build
```

The docs parity test uses the provided path and the repo-local guide; no Robert-specific checkout path is embedded in the test. The recorded suite result was 15 files / 117 tests passed. Typecheck passed with exit 0. The final build rerun outcome is recorded below when it exits.
- Final `NODE_OPTIONS='--max-old-space-size=24576' npm run build` completed successfully after the jobs workspace build. Next compiled, completed TypeScript, generated all 30 static pages, and emitted the route summary. It logged existing Next config deprecation/route export warnings, webpack dynamic-dependency warnings, and expected dynamic-cookie prerender diagnostics; there was no build error.
- After the final UI summary-id adjustment, its focused component test passed (1 file / 1 test), and `NODE_OPTIONS='--max-old-space-size=24576' npm run typecheck` passed with exit 0.

## Takeover verification (2026-11-20)

- Rotation now writes the new API key to the inactive one of two tenant vault slots. PostgreSQL activates it by committing the provider row's `credentials_vault_path`. Readers take a shared row lock while resolving the path. Writers serialize per tenant and re-read the committed path before clearing the unused slot. Legacy configurations use the original `stripe_payment_secret_key` slot. Deploy the updated payment readers before rotating keys.
- Verified two failure cases against an isolated PostgreSQL 16 database using the actual connect action, a deferred constraint trigger, and stubbed Stripe and vault services. When PostgreSQL rejected the final commit, the original key and publishable key remained selected. With a second rotation overlapping that failure, the successful key remained selected, the old slot was cleared, and the endpoint ID and signing secret were preserved.
- Customer import stamps both customer and payment-method metadata. Both write permissions now belong to the import capability in the manifest and the local and published guides. The published-content draft is `3a71c44b492cff1d148a6a920b04421300f30b3d` in nm-store.
- The installed SDK's paginated results support both direct await of the first page and later-page retrieval. The provider regression tests use a stubbed HTTP transport. Live write probes, exact live error shapes, account lookup, and T012 still require an authorized restricted test key. The application server was not started.
- Final checks in `ee/server`: 130 tests across 17 payment and settings test files passed with `STRIPE_PUBLISHED_DOC_PATH` set to the separate nm-store guide. Typecheck and the production build passed with `NODE_OPTIONS=--max-old-space-size=24576`. The build emitted framework and webpack warnings and generated all 30 static pages.

## Repair follow-up (2026-12-24)

- The Checkout `resource_missing` result is no longer treated as evidence of `checkout_session_write`. The manifest and both docs tables mark it “Checked on first use”; no write request is sent as a permission preflight.
- Restricted-key `customer_write` and `checkout_session_write` remain unverified without safe live evidence, so Connect reports both as checked on first use and allows setup after required reads and webhook configuration succeed. Standard `sk_` writes are granted by key class while read probes and the authentication health check still run.
- `payment_intent_write` remains checked on first use. Optional auto-pay capability results name the permission and both settings screens distinguish deferred verification from an explicit denial that makes auto-pay unavailable.
- The denied-webhook-update regression tests the still-active credential. Customer and PaymentIntent write denials are translated at their actual SDK operation boundaries. Mocked Stripe denials cover app translation only; they do not establish Stripe authorization ordering.
- No Stripe credentials were available. T012, all live write-permission ordering, Checkout payment/reconciliation, auto-pay, and customer import remain open. Website publication was not performed.

## Restricted core-write and retry-lock repair (2026-12-24)

- Connect now blocks a restricted key before acquiring the configuration writer lock, storing a candidate vault key, or changing a webhook when `checkout_session_write` or `customer_write` is denied or unverified. No authorized restricted test key or verified safe write discriminator was available; therefore a correctly scoped restricted key cannot yet be activated. Standard `sk_` write behavior remains unchanged. Test Connection reports denied and unchecked results separately; optional `payment_intent_write` remains unverified and first-use failures identify that permission.
- Retry Configuration now holds the per-tenant Stripe writer lock from the active config/key lookup through webhook endpoint changes and signing-secret/config persistence. The PostgreSQL suite covers all four retry-first/retry-second orderings against Update API keys and Disconnect. Each ordering passed; retained endpoint signature checks passed when enabled, and completed disconnect left no endpoint or secret.
- Verification: from `ee/server`, payment and settings suite: 17 files / 152 tests passed; manifest, both settings surfaces, nine locales and both docs table parity: 3 files / 25 tests passed; race integration on PostgreSQL port 5474: 9 tests passed; client portal payment action and invoice payment-method tests: 2 files / 15 tests passed; `NODE_OPTIONS='--max-old-space-size=24576' npm run typecheck` passed; `NODE_OPTIONS='--max-old-space-size=24576' npm run build` passed and generated all 30 static pages. Build logged existing Next configuration, webpack dynamic dependency, and dynamic-cookie prerender warnings. App server stayed stopped.
- The nm-store source parity test read `/tmp/nm-store-stripe-restricted-keys/packages/nm-store/src/site/content/docs/online-payments.md`; this verifies source parity only, not website publication. Live Stripe T012 remains outstanding. The walkthrough fixtures remain unrecorded and belong to Prepare Human Review.
- First review action: replay on the pushed repair revision in the isolated review environment, capture standard-to-restricted replacement and confirm it is blocked before any endpoint/vault/config mutation while core writes are unverified. Then inspect the four PostgreSQL race results and retained signature checks. Do not represent emulator behavior as live Stripe T012 evidence.

## Confirm-to-activate repair (2027-01-01)

- Reverses the 2026-12-24 policy that Connect blocks a restricted key while `checkout_session_write` or `customer_write` is unverified. That policy is superseded, not layered: `decideStripeActivation` in `stripePermissionManifest.ts` is the only decision, and Connect, Update API keys and Test Connection all call it. Outcomes (`verified`, `not_verified`, `refused`, `inconclusive`) derive from the probe status and access level, not from per-permission cases.
- Refused permissions and required reads that are missing or inconclusive block. Unverified writes in required capabilities activate only when `connectStripeAction` receives `confirmUnverifiedWrites === true`; the check runs inside the writer lock before any webhook or vault mutation. `webhook_write` is treated as exercised by Connect's own endpoint operation. Optional capabilities remain advisory only for results that are not verified or inconclusive; any refused permission blocks whatever its capability (corrected after review, so a refused `setup_intent_read` or `payment_method_read` now blocks and is named).
- Both screens render the server's `activation` report through `StripeActivationConfirmation`. The form reveals the confirmation after the server asks for it, keeps Connect disabled until ticked, and clears it when either key is edited. Replacement copy says payments may fail and that AlgaPSA does not keep the previous key (the inactive vault slot is deleted after commit), so the way back is Update API keys with the previous secret and publishable keys.
- Main added `stripe.mandates.retrieve`; the drift test required a manifest entry, so `mandate_read` (Stripe permissions reference: `GET /v1/mandates/{id}`) was added as an unprobed read in saved cards and auto-pay.
- **Not done:** no live check against Stripe with real restricted keys. There is no authorized `rk_test_` key, so T012 is still outstanding. Stripe's ordering of authorization versus existence for a probe on a nonexistent Checkout Session ID is still unverified live. The nm-store page is updated on the `docs/stripe-restricted-tenant-keys` branch but not published.


## Merge onto main's credential design (2027-01-01, second repair round)

- **Supersedes** the entries above about the per-tenant advisory writer lock, the alternate credential slot, restoring the previous vault secret on rollback, and the Retry-vs-Update-vs-Disconnect ordering suite. Those lived in `stripeTenantCredentials.ts`, which was removed when main's design was adopted: each connect writes the API key under a new unique secret name (`configuration.stripe_secret_key_name`), the configuration row is locked `FOR UPDATE` and compared with the version read before staging, and a loser fails without changing the row (a staged secret or endpoint is discarded).
- **Replace key in place is kept.** When the tenant is connected, the new key belongs to the bound account, the stored signing secret is readable, and the stored endpoint still exists in Stripe at this tenant's URL, `connectStripeAction` reuses it: it calls `webhookEndpoints.update` (resetting `enabled_events`) as the proof of `webhook_write`, keeps `webhook_endpoint_id` and `webhook_secret_vault_path`, and stages nothing. A 403 on that update is refused with the named permission and changes nothing. The kept endpoint is never deleted; superseded-endpoint cleanup skips it.
- **When the endpoint is not kept** (first connect, a reconnect after Disconnect, a different account, or a stored endpoint that is gone or at another URL) Connect stages a new endpoint and signing secret as main does, and the previous endpoint is removed after publication. Only then do events sent to the old endpoint stop being retried. The docs say so.
- The previous API key is not deleted from the vault on replacement but is not usable from the UI; the recovery copy (paste the previous secret and publishable key into Update API keys) stays accurate.
- Confirm-to-activate: the check runs before any vault or webhook mutation, and again inside the configuration row lock; both settings screens (StripeConnectionSettings and PaymentSettings "Update API keys") send `confirmUnverifiedWrites: true` only after the ticked confirmation, through the same `connectStripeAction`.
- Tests: `connectStripeAction.reconnect.test.ts` (in-place keep, refused update leaves key/vault path/endpoint unchanged, stale or other-URL endpoint and disabled connection stage a new one), `restrictedStripeKey.activation.test.ts`, and the rewritten PostgreSQL suite.
- **Open:** `verifyNonPlatformStripeAccount` (main) requires `accounts.retrieve()` for every key; whether a restricted key may call it is unproven (T012). The nm-store page is unpublished.
