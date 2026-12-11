# PRD — Teams bot credentials from the tenant's Microsoft profile

- Slug: `teams-bot-profile-credentials`
- Date: `2026-12-05`
- Status: Draft
- Ticket: alga-2026-0003532

## Summary

On customer-owned, single-tenant deployments (the EE appliance), resolve the Teams bot's Bot Framework credentials from the Microsoft profile the admin already selected for Teams, instead of requiring three deployment-level environment variables. Deployments that set `TEAMS_BOT_APP_ID` / `TEAMS_BOT_APP_TENANT_ID` / `TEAMS_BOT_APP_PASSWORD` keep today's behavior unchanged; the hosted cloud never uses the profile path.

## Problem

The Teams bot reads its credentials only from `process.env` (`readBotCredentialsFromEnv()`), with no secret-provider or database source and no settings UI.

- The appliance has no supported way to set those variables. Its Helm values are rebuilt from the release's baked template on every app update, which re-applies only the hostname, DNS and image tags. An operator who edits the values ConfigMap by hand gets a working bot until the next update removes the edit.
- The server chart injects the variables only when `.Values.secrets.TEAMS_BOT_APP_*` is set. The chart's Secret template preserves existing keys across upgrades, but the Deployment does not reference them without the values, so patching the Secret directly does nothing.
- The workflow-worker chart does not wire the variables at all, so Teams workflow actions cannot authenticate on an appliance even when the server can.
- The setup guide already requires a single-tenant install to use one app registration for the tenant's Microsoft profile, the Azure Bot and the three variables. The profile's client ID, directory ID and client secret are entered in `Settings -> Integrations -> Microsoft` and stored in the tenant secret store. The environment variables are therefore a second copy of data the product already holds, and a mismatch between the two copies is a documented failure mode (`bot_id_consistency`).

Result: an appliance admin completes the in-app Teams setup, sees "The Teams bot cannot reply: bot connector credentials … are not configured on the server", and has no durable way to fix it.

## Goals

1. An appliance admin gets a working Teams bot (inbound commands, message extension, quick actions, replies, proactive notifications, workflow actions) using only the in-app Teams setup. No environment variables, ConfigMap edits or kubectl.
2. The configuration survives app updates and Flux reconciles, because it lives in the database and tenant secret store.
3. Hosted behavior is unchanged: same credentials, same code path, same fail-closed behavior when the variables are missing.
4. All credential readers go through one resolver, including the workflow runtime and the CE-side "is the bot configured" predicates.
5. Diagnostics, the settings banner and the setup guide describe the mode the deployment is actually in.

## Non-goals

- A new credentials form, in the app or on the appliance Manage page.
- Changing the hosted model (one shared bot app registration for all tenants).
- Supporting a bot app registration that differs from the Teams-selected Microsoft profile on a profile-mode deployment. Operators who need that keep using the environment variables.
- Per-tenant bots on the hosted cloud.
- Enabling the profile source outside the appliance profile. Teams is an Enterprise feature and self-hosted Enterprise ships as the appliance.
- Changes to Graph (plane 1) authentication, meetings, recordings or activity notifications.
- New metrics, audit logging or feature flags.

## Users and Primary Flows

**Appliance admin (primary).**
1. Creates the Entra app registration and Azure Bot per the setup guide.
2. Creates a Microsoft profile in `Settings -> Integrations -> Microsoft` with client ID, directory ID and client secret.
3. Selects that profile for Teams, activates the integration, uploads the app package.
4. Runs diagnostics: `bot_connector` passes, reporting that credentials come from the selected profile.
5. Messages the bot in Teams and gets a reply. Later rotates the client secret by editing the profile; the bot keeps working without a restart.
6. Applies an appliance app update; the bot still works.

**Hosting operator (must not regress).** Sets the three variables through the existing secret pipeline. Nothing changes. If a variable goes missing, inbound Teams traffic is rejected and outbound sends are skipped, exactly as today.

**Developer on the Compose EE stack.** Not a supported production shape; keeps setting the three variables as today.

## UX / UI Notes

No new screens or fields.

- **Settings banner** (`TeamsIntegrationSettings.tsx`). Env mode: unchanged copy. Profile mode: shown only when the selected profile cannot supply credentials, with copy that points at the profile ("select a Microsoft profile with a client secret") instead of naming environment variables.
- **Diagnostics.**
  - `bot_connector`: passes in profile mode when the selected profile has client ID, directory ID and a readable client secret; the detail states the source (`environment` or `Microsoft profile`).
  - `bot_id_consistency`: in profile mode the manifest bot ID and the runtime bot ID are the same value by construction; the step passes and says so. Env mode unchanged.
  - Credential-rejection guidance in setup validation (`AADSTS…` handling) names the profile fields in profile mode and the variables in env mode.
- All new copy goes through `t()` with keys in `msp/integrations.json` for every shipped locale.

## Requirements

### Functional Requirements

**Capability**

- FR1. `DeploymentCapabilities` gains `teamsBot.credentialSource: 'env' | 'env_then_profile'`. Hosted profile: `'env'`. Appliance profile: `'env_then_profile'`.
- FR2. The capability is set only by the deployment profile. There is no separate flag to enable the profile source.

**Resolver**

- FR3. One async resolver returns `{ appId, tenantId, password, source }` or `null`, given an optional PSA tenant.
- FR4. If all three environment variables are set, the resolver returns them with `source: 'env'` on every deployment, without touching the database or secret store.
- FR5. Otherwise, if the capability is `'env'`, it returns `null`.
- FR6. Otherwise it loads the tenant's `teams_integrations` row and its selected, non-archived `microsoft_profiles` row, reads the client secret via the secret provider (`client_secret_ref`), and returns `source: 'profile'` when all three values are present and the integration is not `not_configured` (the rule `teamsMicrosoftProviderResolution.ts` uses, so diagnostics and an `install_pending` setup work before activation). Missing tenant, row, profile or secret returns `null`. The guided wizard's Bot Framework check runs before Activate — and Deactivate returns the row to `not_configured` — so setup validation opts in to that state (`includeUnconfigured`) and is answered about the profile instead of the install state; credentials resolved that way are never cached, so senders still fail closed until Teams is configured.
- FR7. Partially set environment variables (one or two of three) count as unset and are logged once as a misconfiguration; they never mix with profile values.

**Outbound**

- FR8. Every outbound Bot Framework call (replies, proactive sends, welcome card, auth-callback confirmation, diagnostics test message, workflow actions) obtains credentials from the resolver for the PSA tenant it is acting for.
- FR9. The Bot Framework token cache and in-flight request de-duplication are keyed by app ID and directory ID, so two identities never share a token.
- FR10. A token cached for a profile is discarded when the token endpoint rejects the secret, so a rotated profile secret takes effect on the next send.
- FR11. `createChannelConversation` sets `bot.id` from the resolved app ID.

**Inbound**

- FR12. Env mode: `verifyTeamsBotRequest` is unchanged.
- FR13. Profile mode: the verifier reads the token's `aud` claim, resolves the set of PSA tenants whose Teams integration has `install_status = 'active'` (the rule inbound tenant resolution already applies) and selects a non-archived Microsoft profile with that client ID, and rejects when the set is empty. It then verifies signature, issuer and that audience against the Bot Framework keys. No request is processed on the unverified claim alone.
- FR14. In profile mode the PSA tenant resolved for the activity must be one of the tenants matched in FR13; otherwise the request is rejected.
- FR15. When no credentials can be resolved for any tenant, inbound requests return the existing `unconfigured` result (HTTP 403). Fail-closed is preserved in both modes.

**Readers**

- FR16. All readers in `ee/packages/microsoft-teams` use the resolver: connector, JWT verifier, bot handler, auth callback, Teams actions, setup validation, diagnostics.
- FR17. `ee/packages/workflows` (`teamsWorkflowRuntimeSupport.ts`) uses the same resolution rules for the workflow's tenant.
- FR18. The CE-side predicate in `packages/integrations` (settings status and integration-health alerts) reports "configured" using the same rules, without importing EE code.

**Appliance**

- FR19. The appliance workflow-worker, which executes workflow action steps, gets `DEPLOYMENT_PROFILE=appliance` and the shared tenant secret store (hostPath mount plus `SECRET_FS_BASE_PATH`). The appliance temporal-worker already has both and does not poll the workflow-runtime queue.

**Surfaces**

- FR20. Banner, diagnostics and setup-validation messages follow the UX notes above.
- FR21. `docs/integrations/teams-setup.md` documents both sources, states that hosted uses the variables and the appliance uses the profile, and drops the "set the variables" step for the appliance.

### Non-functional Requirements

- NFR1. On a deployment with the three variables set, no additional database or secret-store reads occur on any Teams request path.
- NFR2. Profile-mode inbound verification adds at most one indexed lookup per request; resolved credentials may be cached in-process for a short TTL.
- NFR3. No schema migration.

## Data / API / Integrations

- Tables read: `teams_integrations` (`tenant`, `selected_profile_id`, `install_status`), `microsoft_profiles` (`tenant`, `profile_id`, `client_id`, `tenant_id`, `client_secret_ref`). All joins include `tenant`.
- The inbound audience lookup runs before a PSA tenant is known. It reuses the query `resolveTeamsTenantContext` already runs on every inbound request (admin connection, justified unscoped `teams_integrations` joined to `microsoft_profiles` on tenant and profile ID), filtering on `profiles.client_id` instead of `profiles.tenant_id`. The two tables are colocated on `tenant` and hold at most one integration row per tenant, so no new index is needed. This query runs only in profile mode.
- Secrets: `getSecretProviderInstance().getTenantSecret(tenant, client_secret_ref)`. No new secret names.
- External: unchanged endpoints (`login.microsoftonline.com/<directory>/oauth2/v2.0/token`, Bot Framework OpenID metadata and service URLs). Emulator overrides keep working.
- Capability resolver lives in `shared/core/deploymentProfile.ts` and stays dependency-free.

## Security / Permissions

- The hosted cloud resolves `'env'` and never reads a tenant profile as a bot identity, even if the variables are missing. A missing variable there keeps failing closed rather than switching identities.
- Profile mode pins the accepted audience to a client ID stored in an active Teams integration and still verifies the signature and issuer against Microsoft's keys. A token for an unknown audience is rejected before any tenant work.
- FR14 prevents a token minted for one tenant's bot from being used to act in another tenant, should an appliance ever hold more than one tenant.
- The client secret is read server-side only and never returned to the browser; diagnostics report the source and presence, not the value.
- Who can change the bot identity: in profile mode, anyone who can edit Microsoft profiles and Teams settings (`system_settings` update). This is the same permission that already controls the manifest bot ID.

## Observability

No new instrumentation. Existing log lines that name the environment variables are reworded to name the active source.

## Rollout / Migration

- No data migration. Existing appliance installs that completed in-app Teams setup start working after the app update that ships this change.
- Appliances that hand-edited the values ConfigMap keep working: while the edit is present the variables win; after an update removes it, the profile path takes over, provided the profile is the same app registration (which the setup guide requires).
- Appliance values and release changes for the workflow-worker ship in the same release as the code.
- Hosted: no configuration change.

## Open Questions

None. The four questions raised while drafting were answered from the code; see `SCRATCHPAD.md`.

## Acceptance Criteria (Definition of Done)

- On an appliance with no `TEAMS_BOT_APP_*` variables and a completed in-app Teams setup, the bot answers a command in Teams, the diagnostics test message is delivered, and a Teams workflow action sends a message.
- The same appliance still passes those checks after an app update.
- Editing the profile's client secret to a new valid value takes effect without restarting any pod.
- On a deployment with the three variables set, behavior and request counts to the database and secret store on Teams paths are identical to before.
- On a hosted-profile deployment with the variables unset, inbound Teams requests get 403 and outbound sends are skipped with `teams_bot_credentials_not_configured`.
- In profile mode, a correctly signed Bot Framework token whose audience is not a selected profile's client ID is rejected.
- The setup guide, banner and diagnostics no longer tell an appliance admin to set environment variables.
