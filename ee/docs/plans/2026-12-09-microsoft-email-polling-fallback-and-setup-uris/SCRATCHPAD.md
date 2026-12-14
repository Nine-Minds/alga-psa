# Scratchpad — Microsoft 365 Inbound Email Polling Fallback & Manual Setup Redirect URIs

- Plan slug: `2026-12-09-microsoft-email-polling-fallback-and-setup-uris`
- Created: `2026-12-09`
- Triggering ticket: `#alga-2026-0003521`

## Decisions

- (2026-12-09) Keep polling mode auto-detected (no new UI toggle) to align with `docs/plans/2026-07-20-webhook-optional-inbound-email-plan.md`, and close the two fallback gaps: (a) shared non-public URL pre-check across all setup/maintenance entry points and (b) broadened `classifySubscriptionError` for Graph `400 InvalidRequest` and DNS/TLS/reachability failures.
- (2026-12-09) Route verified shared/delegated mailboxes directly to polling mode after `adapter.connect()` confirms read access on `/users/{mailbox}/mailFolders/{folder}`, because Microsoft Graph does not support delegated change-notification subscriptions with `Mail.Read.Shared`. Only treat a mailbox as shared/delegated when `authenticatedUserEmail` was actually loaded from `/me` and differs case-insensitively from `config.mailbox`.
- (2026-12-09) Keep local/non-HTTP errors (no `error.response.status`) classified as `'other'` in `classifySubscriptionError` so `MicrosoftGraphAdapter.subscription.test.ts` DB-persistence rollback + Graph compensation behavior remains untouched.

## Discoveries / Constraints

- (2026-12-09) `server/src/app/api/auth/microsoft/callback/route.ts:696` only invokes `usePollingDelivery()` when `subErr instanceof MicrosoftSubscriptionError && subErr.kind === 'validation'`. Any other `kind` re-throws into `persistMicrosoftEmailOAuthResult`, which restores `microsoft_email_provider_config` and `email_providers` to their pre-OAuth snapshot (wiping freshly exchanged tokens).
- (2026-12-09) `shared/services/email/providers/MicrosoftGraphAdapter.ts:134-158` (`classifySubscriptionError`) only checks `code === 'ValidationError'`, `code === 'ECONNABORTED'`, and 5 message substrings (`validation`, `notification url`, `notificationurl`, `validation token`, `endpoint` + `respond`). Graph `400 InvalidRequest` responses on private/unreachable/TLS-untrusted endpoints miss this check and classify as `'other'`.
- (2026-12-09) `EmailWebhookMaintenanceService.ts:524,564` checks `localhost` / `!startsWith('https://')`, but `callback/route.ts:611`, `EmailProviderService.ts:443`, and `EmailProviderLifecycleService.ts:466` do not have a URL pre-check.
- (2026-12-09) `MicrosoftGraphAdapter.connect()` (`MicrosoftGraphAdapter.ts:668-689`) calls `loadCredentials()`, `loadAuthenticatedUserEmail()`, and `testConnection()` (which probes `${mailboxBase}/mailFolders/{folder}`), proving live delegated read access before webhook setup runs.
- (2026-12-09) `packages/integrations/src/actions/integrations/microsoftEmailSetupActions.ts:282-283` already returns both `callbackUri` and `setupCallbackUri`, and `configureMicrosoftEmailManualApplication` (:436) builds `adminConsentUrl` with `metadata.setupRedirectUri` (`/api/auth/microsoft/email-setup/callback`), but `MicrosoftEmailSetupDialog.tsx:407-423` only renders `options?.callbackUri`.

## Key Files

- `shared/services/email/webhookBaseUrl.ts`
- `shared/services/email/providers/MicrosoftGraphAdapter.ts`
- `shared/services/email/EmailWebhookMaintenanceService.ts`
- `shared/services/email/EmailProviderLifecycleService.ts`
- `packages/integrations/src/services/email/EmailProviderService.ts`
- `server/src/app/api/auth/microsoft/callback/route.ts`
- `server/src/services/email/MicrosoftEmailOAuthResultPersistence.ts`
- `packages/integrations/src/components/settings/integrations/MicrosoftEmailSetupDialog.tsx`
- `docs/inbound-email/setup/microsoft.md`
- `server/src/test/unit/email/MicrosoftGraphAdapter.subscription.test.ts`
- `server/src/test/unit/email/EmailWebhookMaintenanceService.test.ts`
- `server/src/test/integration/microsoftEmailOAuthCallbackRoute.integration.test.ts`
- `packages/integrations/src/components/settings/integrations/MicrosoftIntegrationSettings.contract.test.tsx`

## Commands / Runbooks

- Validate plan:
  `python3 ~/.agents/skills/alga-plan/scripts/validate_plan.py ee/docs/plans/2026-12-09-microsoft-email-polling-fallback-and-setup-uris`
- Relevant unit & contract tests:
  - `MicrosoftGraphAdapter.subscription.test.ts`
  - `EmailWebhookMaintenanceService.test.ts`
  - `MicrosoftIntegrationSettings.contract.test.tsx`
- Relevant DB-backed integration test:
  - `microsoftEmailOAuthCallbackRoute.integration.test.ts`
