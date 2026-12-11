# PRD — Microsoft 365 Inbound Email Polling Fallback & Manual Setup Redirect URIs

- Slug: `2026-12-09-microsoft-email-polling-fallback-and-setup-uris`
- Date: `2026-12-09`
- Status: Draft
- Ticket: `#alga-2026-0003521`

## Summary

Fix three related gaps in Microsoft 365 inbound email setup and webhook maintenance that block self-hosted/private deployments and shared mailboxes from completing OAuth and operating in polling mode:

1. **OAuth token rollback on unreachable webhook `400 InvalidRequest`:** Broaden Microsoft Graph subscription error classification and add a shared non-public webhook URL pre-check so private/firewalled deployments fall back cleanly to polling delivery instead of rolling back newly exchanged OAuth tokens.
2. **Shared/delegated mailbox subscription fallback:** Route verified shared/delegated mailboxes directly to polling delivery after mailbox read access is confirmed, avoiding delegated `POST /subscriptions` denials (`403 ErrorAccessDenied`) and unnecessary webhook rollbacks or daily probe failures.
3. **Manual Entra app setup redirect URI omission (`AADSTS50011`):** Display both required Entra redirect URIs (`/api/auth/microsoft/callback` and `/api/auth/microsoft/email-setup/callback`) with copy buttons in the manual setup dialog so administrators do not hit `AADSTS50011` on the immediate admin-consent step.

## Problem

Self-hosted and appliance deployments frequently operate on private networks without public inbound HTTPS exposure. AlgaPSA's architecture and documentation already support polling-only Microsoft 365 inbound email delivery (every 3 minutes over outbound HTTPS to `graph.microsoft.com`), and the OAuth callback is designed to fall back to polling when Microsoft Graph cannot validate the webhook endpoint.

In practice, three gaps break this flow:

1. **Narrow subscription error classification causes OAuth token rollback:**
   During `GET /api/auth/microsoft/callback`, `persistMicrosoftEmailOAuthResult` saves the fresh OAuth tokens and then calls `MicrosoftGraphAdapter.registerWebhookSubscription()` (`POST /subscriptions`). When Microsoft Graph cannot reach or validate a private/internal `notificationUrl` (e.g., private DNS resolution failure, private IP, untrusted/self-signed TLS, or connection refusal), Graph frequently returns HTTP `400` with `code: "InvalidRequest"` whose error message does not match the five hardcoded substrings in `classifySubscriptionError()` (`validation`, `notification url`, `notificationurl`, `validation token`, `endpoint` + `respond`). `classifySubscriptionError()` returns `'other'` instead of `'validation'`, causing the callback to re-throw and `persistMicrosoftEmailOAuthResult` to roll back the provider row to its prior state (wiping the tokens). Subsequent initialization fails with `Microsoft OAuth tokens not found. Please complete authorization.`
2. **Inconsistent URL pre-checks and shared-mailbox handling across setup, Test Connection, and maintenance:**
   - `EmailWebhookMaintenanceService` skips Graph when `webhook_notification_url` is `localhost` or non-HTTPS, but the OAuth callback (`server/src/app/api/auth/microsoft/callback/route.ts`), `EmailProviderService.initializeProviderWebhook`, and `EmailProviderLifecycleService.establishProviderDelivery` lack this pre-check, and none detect RFC1918/loopback/private-TLD hostnames.
   - Even if tokens were persisted in polling mode, Test Connection (`testEmailProviderConnection`) and the 24-hour recovery probe (`probeSubscription`) depend on `errorKind === 'validation'` and mark the provider `error` on the same `400 InvalidRequest`.
   - Microsoft Graph does not support delegated change-notification subscriptions (`POST /subscriptions`) on shared/delegated mailboxes using `Mail.Read.Shared`. When `adapter.connect()` confirms mailbox read access on a shared mailbox (`/users/{mailbox}`), attempting `POST /subscriptions` risks a `403 ErrorAccessDenied` that `classifySubscriptionError()` treats as `'authentication'`, rolling back valid OAuth tokens or failing maintenance probes.
3. **Manual Entra setup dialog omits the setup callback URI:**
   `getMicrosoftEmailSetupOptions` returns both `callbackUri` (`/api/auth/microsoft/callback`) and `setupCallbackUri` (`/api/auth/microsoft/email-setup/callback`), and submitting the manual form immediately generates an admin-consent URL pointing to `/api/auth/microsoft/email-setup/callback`. However, `MicrosoftEmailSetupDialog.tsx` only displays `callbackUri` in the manual setup step, causing `AADSTS50011` on first admin consent.

## Goals

- Ensure Microsoft 365 mailbox OAuth succeeds and falls back to `delivery_mode = 'polling'` (retaining OAuth tokens and `status = 'connected'`) whenever the webhook endpoint is non-public or Microsoft Graph rejects `POST /subscriptions` with an endpoint/validation/reachability `400` (`ValidationError`, `InvalidRequest`, DNS/TLS/timeout/network failure).
- Preserve all existing rollback guardrails: genuine OAuth/mailbox auth failures (`401`, or `403` during `connect()` / personal-mailbox permission failure) and local DB persistence failures after Graph subscription creation must continue to fail and run compensation/rollback as before.
- Route verified shared/delegated mailboxes directly to polling delivery after `connect()` confirms folder read access, both at OAuth callback time and during Test Connection / maintenance probes.
- Keep `Test Connection`, `recreateSubscription`, `probeSubscription`, `initializeProviderWebhook`, and `establishProviderDelivery` consistent with OAuth callback fallback behavior so polling-mode providers stay healthy.
- Show both required Entra redirect URIs with copy controls in the manual setup step of `MicrosoftEmailSetupDialog.tsx` and update the setup guide to match.

## Non-goals

- Adding a new UI toggle or configuration knob for manual delivery-mode selection (`Webhooks: Auto / Off` remains out of scope; auto-detection continues to manage delivery mode).
- Changing Gmail / Pub/Sub watch behavior or calendar webhook flows.
- Adding database migrations or changing the `microsoft_email_provider_config` schema.
- Changing the 3-minute polling cadence or Temporal schedule wiring.

## Users and Primary Flows

1. **Self-hosted / private-network administrator setting up Entra manually:**
   - Opens **Settings → Integrations → Providers → Set up Microsoft → Enter an existing app manually**.
   - Sees both required Web redirect URIs (`/api/auth/microsoft/callback` and `/api/auth/microsoft/email-setup/callback`) with copy buttons, adds both in Entra, saves, and completes admin consent without `AADSTS50011`.
2. **Self-hosted / private-network administrator authorizing a licensed user mailbox:**
   - Opens **Settings → Email → Inbound Email**, adds a Microsoft 365 provider, and clicks **Authorize Access**.
   - OAuth token exchange and `adapter.connect()` succeed over outbound HTTPS.
   - Either the non-public URL pre-check or `classifySubscriptionError` (`'validation'`) routes the provider into `delivery_mode = 'polling'` via `usePollingDelivery()`.
   - OAuth tokens are retained, provider status is `connected`, card displays polling delivery, and subsequent **Test Connection** and 24-hour probes keep the provider healthy in polling mode.
3. **Administrator authorizing a shared/delegated mailbox (hosted or self-hosted):**
   - Authorizes with a licensed user who has Exchange Full Access and `Mail.Read.Shared`.
   - `adapter.connect()` confirms `/me` (distinct from configured mailbox) and verifies read access on `/users/{mailbox}/mailFolders/{folder}`.
   - Setup skips `POST /subscriptions`, enters `delivery_mode = 'polling'`, retains OAuth tokens, and stays healthy across **Test Connection** and maintenance cycles.
4. **Hosted deployment with reachable public HTTPS webhook (regression guard):**
   - Personal/user mailbox authorization still registers a Graph webhook subscription and sets `delivery_mode = 'webhook'`.
   - A DB persistence failure after Graph subscription creation still throws `kind: 'other'`, triggers Graph subscription deletion compensation, and restores prior state.
   - A `401` token failure or `403` failure during `connect()` / personal-mailbox subscription still surfaces as an auth error and does not mask broken permissions behind polling.

## UX / UI Notes

- In `packages/integrations/src/components/settings/integrations/MicrosoftEmailSetupDialog.tsx` (`step === 'manual'`):
  - Display two read-only inputs (each with a Copy button), using existing locale patterns (`integrations.microsoft.emailSetup.*`):
    1. **Mailbox redirect URI** (`options?.callbackUri` — `https://<host>/api/auth/microsoft/callback`)
    2. **Admin consent / setup redirect URI** (`options?.setupCallbackUri` — `https://<host>/api/auth/microsoft/email-setup/callback`)
  - Add brief helper copy clarifying that both Web redirect URIs must be registered in the Entra app before continuing.
- No changes to `EmailProviderCard.tsx` delivery-mode rendering (it already renders `delivery_mode === 'polling'` as healthy `"Polling every 3 minutes"`).

## Requirements

### Functional Requirements

1. **Shared non-public webhook URL pre-check (`F001`, `F002`, `F003`):**
   - Add a shared helper (e.g., in `shared/services/email/webhookBaseUrl.ts`) such as `getNonPublicWebhookUrlReason(url: string | undefined): string | null`.
   - Return a human-readable reason when the URL is empty, malformed, non-`https:`, targets `localhost` or loopback (`127.0.0.0/8`, `::1`), targets private/link-local/ULA IP literals (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `169.254.0.0/16`, `fc00::/7`, `fe80::/10`), or uses a non-public hostname (single-label host without a dot, or `.local`, `.internal`, `.lan`, `.home`, `.localhost`, `.invalid`).
   - Call this pre-check before `registerWebhookSubscription()` / `initializeWebhook()` in:
     - `server/src/app/api/auth/microsoft/callback/route.ts` (`setupWebhook`)
     - `shared/services/email/EmailWebhookMaintenanceService.ts` (`recreateSubscription` and `probeSubscription`)
     - `packages/integrations/src/services/email/EmailProviderService.ts` (`initializeProviderWebhook`)
     - `shared/services/email/EmailProviderLifecycleService.ts` (`establishProviderDelivery`)
   - When a non-public reason is returned, call `usePollingDelivery()` with that reason and return cleanly without calling Graph `POST /subscriptions` or rolling back tokens.

2. **Broadened Graph subscription validation classification (`F004`):**
   - Update `classifySubscriptionError(error)` in `shared/services/email/providers/MicrosoftGraphAdapter.ts`:
     - Keep `status === 401 || status === 403 || code === 'ErrorAccessDenied'` mapped to `'authentication'`.
     - Keep local/non-HTTP errors (e.g., DB persistence errors where `status` is undefined and `code` is not a timeout/network validation code) mapped to `'other'` so Graph compensation and rollback remain intact.
     - Map to `'validation'`:
       - `code === 'ValidationError'` or `code === 'ECONNABORTED'`
       - Existing message matches (`validation`, `notification url`, `notificationurl`, `validation token`, `endpoint` + `respond`)
       - Additional endpoint-reachability / TLS / DNS / scheme message patterns: `could not be resolved`, `name resolution`, `no such host`, `dns`, `unable to connect`, `connection refused`, `connection attempt failed`, `connection was closed`, `ssl`, `tls`, `certificate`, `trust relationship`, `not reachable`, `unreachable`, `timed out`, `timeout`, `must use https`, `scheme`, `private ip`, `loopback`, `localhost`
       - HTTP `400` from Graph `POST /subscriptions` with `code === 'InvalidRequest'` (when an HTTP response is present, i.e., `error?.response?.status === 400`), since `connect()` and `buildFolderResourcePath()` have already succeeded and Alga constructs fixed `changeType`/`expirationDateTime`/`clientState` fields. (Do not classify `ErrorInvalidParameter` or `401`/`403`/`5xx` as `'validation'`.)

3. **Shared/delegated mailbox polling path (`F005`):**
   - Expose a helper on `MicrosoftGraphAdapter` (e.g., `isSharedOrDelegatedMailbox(): boolean`) that returns `true` only when both `this.authenticatedUserEmail` and `this.config.mailbox` are non-empty and differ case-insensitively (matching `getMailboxBasePath()`).
   - In `callback/route.ts` (`setupWebhook`), after `await adapter.connect()` has confirmed delegated read access to the configured mailbox/folder, if `adapter.isSharedOrDelegatedMailbox()` is `true`, call `usePollingDelivery()` with a clear reason (`"Shared or delegated mailbox uses polling delivery"`) and return without calling `registerWebhookSubscription()`.
   - In `EmailWebhookMaintenanceService.probeSubscription` (and `recreateSubscription`), ensure `connect()` / mailbox detection runs or handle shared mailboxes cleanly so Test Connection and the 24-hour probe do not fail with `403 ErrorAccessDenied` on shared mailboxes that are already healthy in polling mode.

4. **Manual Entra setup dialog & docs (`F006`, `F007`):**
   - Update `packages/integrations/src/components/settings/integrations/MicrosoftEmailSetupDialog.tsx` (`step === 'manual'`) to render both `options?.callbackUri` and `options?.setupCallbackUri` with separate labels, read-only inputs, and copy buttons.
   - Update `docs/inbound-email/setup/microsoft.md` so the **Before you authorize** checklist mentions both `/api/auth/microsoft/callback` and `/api/auth/microsoft/email-setup/callback` when using the manual setup wizard, and the shared-mailbox section reflects that shared mailboxes enter polling mode cleanly after mailbox access verification.

### Non-functional Requirements

- Zero regressions to hosted webhook registration, orphan cleanup, or Graph compensation rollback on DB errors.
- No secrets or tokens logged in any new info/warn log messages.
- CE/EE boundary respected: changes are in existing shared/CE email and integrations paths with no EE-only leaks into CE.

## Data / API / Integrations

- **No database schema changes or migrations required.** Uses existing `microsoft_email_provider_config.delivery_mode`, `next_subscription_probe_at`, `webhook_subscription_id`, and `email_provider_health` columns.
- **No external API contract changes.** Only adjusts client-side error classification, pre-call URL/shared-mailbox checks, and setup dialog UI display.

## Security / Permissions

- Do **not** mask `401` token errors, `403` mailbox-read errors during `connect()`, or `403` personal-mailbox subscription errors behind polling mode; those must still surface as authentication failures.
- Keep `webhook_verification_token` generation/persistence intact for webhook-eligible providers.
- Preserve Graph subscription compensation on DB persistence failure (`kind: 'other'`).

## Observability

- Emit clear info-level logs when skipping Graph subscription creation due to a non-public webhook URL or a verified shared/delegated mailbox, including `tenant`, `providerId`, and reason (never tokens or secrets).
- Record the reason in `email_provider_health.failure_reason` via `usePollingDelivery()` while keeping `is_healthy: true` and `subscription_status: 'polling'`.

## Rollout / Migration

- Additive, backward-compatible bugfix; no migration or feature flag required.
- Safe to ship in a single PR targeting `main` and include in the next hosted + appliance release.

## Open Questions

- None blocking implementation. (Capturing an example `responseBody` from a private-network `400 InvalidRequest` log if available later can add another fixture to `MicrosoftGraphAdapter.subscription.test.ts`, but the classification rules cover both known Graph messages and opaque `400 InvalidRequest` responses.)

## Acceptance Criteria (Definition of Done)

1. Authorizing a Microsoft 365 user mailbox when `PUBLIC_WEBHOOK_BASE_URL` is non-public (e.g., `http://...`, `localhost`, RFC1918 IP, `.local`) or when Graph returns `400 InvalidRequest` during `POST /subscriptions` retains the OAuth tokens, sets `delivery_mode = 'polling'` and `status = 'connected'`, and completes without rollback.
2. Authorizing a Microsoft 365 shared/delegated mailbox after `connect()` verifies folder read access retains the OAuth tokens, enters `delivery_mode = 'polling'`, and completes without calling `POST /subscriptions` or rolling back.
3. `Test Connection` and `EmailWebhookMaintenanceService` (`recreateSubscription` / `probeSubscription`) keep polling-mode providers healthy (`status = 'connected'`, `delivery_mode = 'polling'`) under non-public URLs, `400 InvalidRequest`, and shared mailboxes.
4. `401` / `403` auth failures and DB persistence failures after Graph subscription creation still fail, run Graph compensation, and restore prior state.
5. The manual setup step of `MicrosoftEmailSetupDialog` displays both `/api/auth/microsoft/callback` and `/api/auth/microsoft/email-setup/callback` with copy buttons.
6. All unit, component, and DB-backed integration tests in `tests.json` pass, along with existing Microsoft email test suites.
