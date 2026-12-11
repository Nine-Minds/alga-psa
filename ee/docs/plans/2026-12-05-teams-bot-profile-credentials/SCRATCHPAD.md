# Scratchpad — Teams bot credentials from the tenant's Microsoft profile

- Plan slug: `teams-bot-profile-credentials`
- Created: `2026-12-05`
- Ticket: alga-2026-0003532

## What This Is

Working notes for moving Teams bot credential resolution off env-only so the appliance works from the in-app setup, without changing hosted.

## Decisions

- (2026-12-05) Derive credentials from the Teams-selected Microsoft profile rather than add a credentials form. The setup guide already requires one app registration for profile, Azure Bot and env vars on single-tenant installs, so the env vars duplicate stored data.
- (2026-12-05) Env vars win whenever all three are set, on every deployment. Hosted takes the existing path with no extra reads.
- (2026-12-05) Gate the profile fallback on a deployment capability, not on "env is unset". A hosted deployment that loses a variable must keep failing closed, not start authenticating as tenant-owned apps.
- (2026-12-05) Capability name `teamsBot.credentialSource`, modeled on the existing `microsoftOAuth.sharedApp` split (hosted shared app vs appliance customer-owned app).
- (2026-12-05) No opt-in flag for the profile source outside the appliance profile. Teams is Enterprise-only and self-hosted Enterprise ships as the appliance; the Compose EE stack is a dev environment and keeps using the variables. A flag would be a second switch that hosted has to be protected from.
- (2026-12-05) Rejected: appliance Manage-page form + chart `secretKeyRef optional` wiring. Works, but appliance-only, double data entry, keeps the bot-ID mismatch failure.
- (2026-12-05) Rejected: deployment-wide app secret editable in Settings. On hosted it would expose a credential shared by all tenants to one tenant's admin.
- (2026-12-05, review round) `bot_id_consistency` keeps comparing in profile mode. The plan's "passes by construction" short-circuit was wrong: the manifest records the client ID that was current when the package was generated, and `microsoftActions.ts` updates `microsoft_profiles.client_id` in place without clearing `teams_integrations.bot_id` / `package_metadata`, so the two can drift and the step that exists to catch it would have denied the drift. Pass now names the shared profile only when the ids match; drift fails with regenerate-the-package guidance.
- (2026-12-05, review round) Every recommendation the diagnostics panel can show in profile mode goes through `t()` with a key in all 9 shipped locales plus pseudo-locales (`recommendation.botProfile`, `recommendation.botProfileManifest`), pinned by the banner/guidance contract test. Step `detail` text stays raw English for every step, as it already was.
- (2026-12-05, review round) T013 (route-level profile-mode test against the msgraph emulator) is left unimplemented rather than claimed: no runtime environment was provisioned for this card and the emulator harness runs env-mode only. The DB-backed tests in the plan are implemented against faked `@alga-psa/db` / secret-provider seams, and the ledger now says so.
- (2026-12-05, review round) Inbound audience matching stays case-insensitive for the lookup and exact for `jwtVerify`, as pinned by `teamsInboundAuthProfileMode.test.ts`. Accepting a case-different audience would change inbound verification semantics beyond this plan; a profile whose `client_id` casing differs from Entra's is a separate sharp edge that env mode has always had.

## Discoveries / Constraints

- (2026-12-05) `readBotCredentialsFromEnv()` is sync and module-global; the token cache (`cachedToken`, `inFlightTokenRequest`) in `teamsBotConnector.ts` is a single slot. Both must become identity-aware.
- (2026-12-05) There are three independent env readers: `ee/packages/microsoft-teams/.../teamsBotConnector.ts`, `ee/packages/workflows/src/runtime/actions/teamsWorkflowRuntimeSupport.ts` (own copy, own token handling), and `packages/integrations/src/lib/teamsBotConnector.ts` (CE mirror, deliberately env-only to avoid importing EE).
- (2026-12-05) Sync callers of `isBotConnectorConfigured()`: `teamsActions.ts` (two status builders), `teamsDiagnosticsActions.ts`, `handleTeamsAuthCallback.ts`, `teamsBotHandler.ts:2617`. All are already inside async functions.
- (2026-12-05) Inbound verification (`teamsBotJwtVerifier.ts`) needs the audience before a PSA tenant is known. Tenant resolution happens later in `resolveTeamsTenantContext` from the activity's Microsoft tenant id, via `getAdminConnection()` + `tenantDb(...).unscoped(...)` with a written justification. Reuse that pattern for the audience lookup.
- (2026-12-05) Selected profile lives at `teams_integrations.selected_profile_id` -> `microsoft_profiles` (`client_id`, `tenant_id`, `client_secret_ref`); secret read via `getTenantSecret(tenant, client_secret_ref)`. See `teamsMicrosoftProviderResolution.ts` and `microsoftActions.ts`.
- (2026-12-05) Server chart: `helm/templates/deployment.yaml` injects `TEAMS_BOT_APP_*` only under `if .Values.secrets.TEAMS_BOT_APP_*`; `helm/templates/secret.yaml` preserves existing keys via `lookup`. The Secret can hold the keys while the pod never sees them.
- (2026-12-05) Appliance values ConfigMaps (`appliance-values-*`) are rendered by `host-service/setup-engine.mjs` from the release manifest's `profileValues` and rebuilt on app update (`update-engine.mjs`); only app hostname, DNS and image tags are carried over. Hand edits do not survive an update.
- (2026-12-05) Appliance `alga-core` sets `deploymentProfile: appliance` and `sharedTenantSecrets.enabled: true` (hostPath `/var/lib/alga-appliance/tenant-secrets`, shared with email-service and temporal-worker). The workflow-worker values file sets neither a deployment profile nor a secret-store mount; its chart has `extraEnv`, `extraVolumes`, `extraVolumeMounts` to add them.
- (2026-12-05) `ee/helm/workflow-worker` has no `TEAMS_BOT_*` wiring at all, so Teams workflow actions are broken on any chart-based install that relies on that worker, independent of this plan.
- (2026-12-05) `deploymentProfile.ts` is dependency-free and imported by Edge middleware and the workflow worker; keep it that way.

## Commands / Runbooks

- Find every reader:
  `grep -rnE "TEAMS_BOT_APP|readBotCredentialsFromEnv|isBotConnectorConfigured" --include='*.ts' --include='*.tsx' ee/packages packages server/src | grep -vE "test|emulators|/dist/"`
- Existing suites to extend: `server/src/test/unit/lib/teams/**`, `server/src/test/unit/integrations/teamsBotCredentialsBannerAndChannels.contract.test.ts`, `packages/emulators/msgraph/tests/teamsBotAdapters.test.ts`, `ee/appliance/host-service/tests/control-plane-manifests.test.mjs`.
- Tests of server-tree code go under `server/src/test` (EE vitest has no `@/` fallback).
- i18n: `generate-pseudo-locales.cjs` + `validate-translations.cjs`.

## Links / References

- Setup guide: `docs/integrations/teams-setup.md` (section 3 and the troubleshooting table).
- Capability model: `shared/core/deploymentProfile.ts`.
- Appliance values: `ee/appliance/flux/profiles/single-node/values/*.yaml`.
- Related plans: `ee/docs/plans/2026-07-03-teams-production-readiness/`, `ee/docs/plans/2026-05-29-teams-diagnostics-test-message/`.

## Resolved Questions

- (2026-12-05) Which appliance process runs Teams workflow actions? The workflow-worker. Action steps run in the `executeWorkflowRuntimeV2ActionStep` activity, hosted by `services/workflow-worker/src/v2/WorkflowRuntimeV2TemporalWorker.ts` on the workflow-runtime-v2 queue. The appliance temporal-worker polls only `tenant-workflows,email-domain-workflows`, and already has `deploymentProfile: appliance` and `sharedTenantSecrets.enabled`.
- (2026-12-05) Workflow-worker uid: `services/workflow-worker/Dockerfile` ends with `USER 1000:1000` and the chart sets `runAsUser: 1000`, matching the shared tenant-secret store's owner. The chart has no `DEPLOYMENT_PROFILE` env of its own; use `extraEnv`.
- (2026-12-05) Citus and the audience lookup: `queryTeamsIntegrationRows` already runs an unscoped `teams_integrations` x `microsoft_profiles` tenant join on every inbound request in production. `teams_integrations` is distributed on `tenant` and colocated with `microsoft_profiles`; primary key is `tenant` alone, so one row per tenant. Same query with a `client_id` filter; no index needed.
- (2026-12-05) `install_status` rules already in the code: inbound tenant resolution, notifications, meetings and the diagnostics test message require `active`; Microsoft provider resolution and package generation accept anything but `not_configured`. Plan follows both: inbound audience lookup requires `active`, the resolver for outbound/validation accepts anything but `not_configured`.
