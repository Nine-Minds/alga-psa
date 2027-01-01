# PRD — Enforce record scope, execution permission and entitlement in RMM and documentation integration actions (RMM, Huntress, Hudu, UniFi)

- Slug: `security-rmm-and-documentation-integration-authz`
- Date: `2026-11-12`
- Status: Draft
- Standards: `docs/AI_coding_standards.md`
- Source findings: `source-findings.md` in this folder (verbatim, lossless; do not edit)

## Summary

Twelve security findings from eleven cards, all high severity and all the same family: an integration-facing server action or REST route checks only a coarse RBAC permission (or a client-capable one, or none) and then acts on a caller-supplied identifier without asking the authorization kernel the per-record question, without the dedicated permission the capability was designed around, or without the tenant entitlement that gates the equivalent interactive path. The affected areas are RMM asset actions (reboot, scripts, remote control, cached telemetry), RMM organization-to-client mappings and signed-in-user listing, the Tactical RMM webhook credential (including rotation of already-disclosed secrets), Huntress access, Hudu credential reveal and writes, and UniFi sync.

Scope note: the plan folder keeps its original slug. The project covers RMM integrations (Tactical, NinjaOne and the other providers that move organization assets, Huntress, UniFi) and the Hudu documentation integration only. The REST asset-group finding (card 8e0df237) was moved to the asset-groups plan (`2026-11-12-security-asset-groups-custody-and-audit-authz`), which already rewrites `ApiAssetGroupController.ts` and `assetGroupAuthorization.ts`; two plans must not edit the same controller, so nothing in this plan touches REST asset groups.

This plan consolidates them into one PR-sized project because they share one mechanism: resolve the target record (asset, mapping, credential) inside a transaction, ask the existing authorization kernel (and the dedicated permission or entitlement) before touching the provider or the data, and make denials look like not-found.

## Problem

- Any user holding coarse `asset:update` can reboot, run scripts on, or open a remote session to any RMM-managed device in the tenant if they know the asset UUID, even when their authorization bundle excludes that asset's client or team. Cached telemetry (logged-in username, LAN/WAN IP, utilization) is similarly readable.
- For NinjaOne and Tactical, the dedicated `rmm:execute_command` (Admin-only by default) is not required at all; only Datto honours it. Technicians and Managers can execute remote commands the catalog says only Admins should.
- A client-scoped settings user can re-point an RMM organization mapping (to a client they can reach) and thereby rewrite `client_id` on every asset in an organization they cannot access, clearing assignees, groups, billing profile and location. The same user can enumerate mapping ids and read signed-in usernames/contacts for assets outside their scope.
- A read-only settings user can read the Tactical webhook secret, which is the sole authentication factor of the public alert webhook, and use it to forge alerts and (via alert rules) tickets. Because the old permission may already have disclosed existing tenant secrets, restricting the read path is not enough: stored secrets must also be rotated or invalidated.
- Huntress actions authenticate and tier-check only; client-portal users can read status/mappings/routing options and default client Admins (client-capable `settings:update`) can replace credentials, change settings and disconnect (deleting the stored API secrets).
- The legacy Hudu "reveal password" action returns plaintext with only `system_settings:read`, bypassing `credential:reveal` and credential client scope that the unified vault enforces. Hudu credential create/update/delete call the external Hudu API without co-managed write admission, so a read-only or not-yet-accepted co-managed workspace can still mutate external passwords.
- UniFi device sync enforces the Advanced Assets entitlement in interactive actions but not in the session-free strategy used by the sync API route and recurring schedules, so a downgraded tenant keeps syncing and writing assets.

Every finding is a judgment with evidence, not proof. The implementer confirms each by reading the code on current main, then either fixes it with a regression test that fails without the fix or records why it is not real (see Acceptance Criteria).

## Goals

1. One transaction-taking RMM asset-record gate used by every function in `assetRmmActions.ts`; commands require read plus update record decisions, telemetry requires read.
2. `rmm:execute_command` required for reboot, script and remote-control for every provider; refresh stays under `asset:update`; UI availability probe matches.
3. One shared RMM organization-mapping mutation authorizer (extracted from the authorize callback that `mapRmmSignedInUserToContact` already uses) used before any asset move, plus record-scoped signed-in-user listing and mapping enumeration.
4. Tactical webhook secret retrievable/generatable only by an authorized secret manager; explicit rotate action; and already-disclosed tenant secrets are rotated or invalidated by a shipped runbook file (`docs/runbooks/tactical-rmm-webhook-secret-rotation.md`) plus an executable rotation script (`scripts/rotate-tactical-webhook-secrets.ts`).
5. Huntress restricted to MSP principals with explicit `system_settings:read` / `system_settings:update` per handler.
6. Hudu legacy reveal delegates to the unified reveal service; Hudu mutators run co-managed write admission before the network call.
7. UniFi sessionless entry points (sync strategy, alert polling) assert `ADVANCED_ASSETS` at the tenant level.

## Non-goals

- Redesigning the authorization kernel, bundle format or permission catalog (reuse `@alga-psa/authorization`, `isAssetActionAllowed`, `authorizeResource`).
- Changing provider adapters or the data model; no new tables.
- Reworking what the RMM UI looks like beyond hiding controls the action would refuse.
- Rotation tooling beyond one explicit rotate action, one operator runbook and one one-time rotation script (no scheduled or automatic rotation, no UI for fleet rotation).
- REST asset groups (moved to the asset-groups plan, `2026-11-12-security-asset-groups-custody-and-audit-authz`).
- Other `withAdvancedAssetsAccess` / RMM-source findings already handled by their own merged fixes (e.g. NinjaOne MSP-principal gate, RMM health alerts).

## Users and Primary Flows

- MSP technician / manager: opens an asset page, sees RMM vitals and (if permitted) reboot / run script / remote control. After this work: only for in-scope assets, and only with `rmm:execute_command`.
- MSP admin: configures Tactical/Huntress/Hudu/UniFi integrations, org mappings, webhook secret. Unchanged for full-scope admins.
- Client-scoped or team-narrowed operator: must not see or act on excluded clients' assets, mappings or credentials.
- Client portal user / client Admin: must have no access to Huntress or any MSP integration management.
- API-key callers of `/api/v1/assets/{id}/rmm/*`: evaluated with the key's own narrowing.

## UX / UI Notes

- Denials for out-of-scope records use the not-found shape ("Asset not found", 404) so UUIDs cannot be probed; permission denials for missing coarse/dedicated permission keep their explicit messages.
- RMM panel: reboot/script/remote-control controls are hidden (existing `getAssetRemoteControlTypes` returns `[]`) when the user lacks `rmm:execute_command` or record access.
- Tactical settings: webhook panel shows a masked/denied state to read-only viewers; authorized users get generate/rotate with a warning that the Tactical-side webhook must be updated.
- Hudu Passwords tab keeps its UX; its reveal button now maps unified reveal states (`ok`, `not_found`, `no_access`, `error`) to its existing states.
- No raw ids in tables; no hardcoded currency (not applicable here).

## Shared mechanism

Three small pieces, composed. Each reuses existing code.

1. **Record gate** (new, thin): `authorizeRmmAssetAccess(trx, tenant, user, assetId, 'read' | 'update')`. In one transaction it loads `asset_id, client_id` plus the RMM fields, builds `createAssetReadContext` from `@alga-psa/authorization/assetReadAuthorization`, and evaluates `isAssetActionAllowed` (update implies read). Only on allow does it return provider coordinates. It returns a not-found-shaped denial. The `AssetAuthUser` it builds includes `apiKeyId` when present so key-specific narrowing applies. It lives beside the RMM adapters (integrations package may import `@alga-psa/authorization`; feature packages may not import each other). It supersedes `loadManagedAsset` and `resolveDevice`.
2. **Mapping authorizer** (extract, do not duplicate): the `authorize` callback built inline in `rmmUserMappingActions.ts` (`mapRmmSignedInUserToContact`, marked `LEVERAGE: pattern rmm-action-record-authorization`) becomes a shared function: integration `rmm_integration:update` for each affected client scope, asset read+update for every asset, contact read, contact/profile same-client. `moveRmmOrganizationAssets` callers invoke it inside the transaction before any write; listing and counting callers use the read variant. Provider actions adopt it instead of re-checking coarse settings only.
3. **Principal / permission / entitlement wrappers**: follow the existing patterns rather than inventing new ones: `isMspPrincipalUserType` + per-handler permission (as `withAdvancedAssetsAccess` for NinjaOne now does, and `withHuduSettingsAccess(permission, handler)`), `assertTenantTierAccess` for sessionless paths (as the Tanium engine does), and `assertCoManagedOperationalWrite` / `withCoManagedOperationalTransaction` for external mutations of operational resources.

Rule of thumb for the implementer: authorize on the same transaction and the same resolved record that the work then uses; never authorize one lookup and act on a second.

## Per-area fix approach

### A. RMM asset-record gate and command permission (F001-F008)

- Tests must separate two fixtures: a read-narrowed bundle (telemetry and commands both denied for the excluded asset, T001) and an update-only-narrowed bundle (telemetry allowed, every command denied, T012). Update implies read, not the reverse.
- Replace `loadManagedAsset`/`resolveDevice` with the record gate; thread the action (`read` for `getAssetRmmData` and, via cached telemetry, nothing else; `update` for refresh, reboot, script, remote control URL and types).
- `canExecuteCommands` becomes provider-independent: `hasPermission(user, 'rmm', 'execute_command')`. Reboot, script, remote-control URL and the types probe require it; refresh does not. Order: coarse asset permission, record gate, then execute permission, then adapter.
- Update `assetRmmActions.dispatch.test.ts` assertions that other providers skip the permission.
- Risk: Technicians/Managers lose reboot/script/remote-control for NinjaOne and Tactical (the catalog default is Admin only). See Open Questions about default grants.

### B. RMM organization mappings and signed-in users (F009-F014)

- `updateTacticalRmmOrganizationMapping`: inside its existing transaction, call the mapping authorizer for existing client, destination client, referenced contact/billing profile, and every id from `findRmmOrganizationAssetIds` (read+update), before the mapping update and before `moveRmmOrganizationAssets`; any denial throws and rolls back everything.
- `listRmmSignedInUsers` / `listSignedInUsersForOrganization`: mandatory (required parameter, type-enforced and runtime-guarded) authorization callback in the shared core (as suggestions and mutations already have); coarse `asset:read`, integration scope, filter assets before reading `current_user`, authorize contacts before returning ids/names.
- `listTacticalRmmOrganizationMappings` and `countRmmOrganizationAssets`: apply the same record-scope filter/deny so mapping ids are not a free enumeration oracle.
- Other providers that change a mapping client (NinjaOne, Datto, Level, Tanium, Huntress, client merge): adopt the authorizer or document why they are not reachable by client-scoped callers.

### C. Tactical webhook secret (F015-F016)

- `getTacticalRmmWebhookInfo` requires `system_settings:update` plus global update authorization on the Tactical RMM integration (a dedicated secret-management permission is acceptable if the implementer finds one exists or adds it to the catalog with the usual migration). Read-only callers get a masked/denied state and never trigger the get-or-create of the secret. A `system_settings:update` holder who is client-scoped or lacks global update authorization on the integration is denied the same way, for both retrieval and rotation (T007).
- Add an explicit rotate action (F016).
- Rotation of already-disclosed secrets is a named deliverable, F023, not prose: (1) the runbook file `docs/runbooks/tactical-rmm-webhook-secret-rotation.md` (operator, pre-checks, exact command, per-tenant re-paste into the Tactical-side webhook, verification, rollback, expected alert gap) and (2) the executable one-time step `scripts/rotate-tactical-webhook-secrets.ts`, which walks every tenant with a stored `TACTICAL_WEBHOOK_SECRET` through the tenant secret provider and either replaces it (rotate, default) or deletes it (invalidate). It defaults to dry-run, applies only with an explicit flag, is idempotent, reports per-tenant failures without aborting the fleet, and never prints a secret value. The secret lives in the tenant secret provider, not the database, so a SQL migration cannot rotate it; the script is the migration-equivalent step. The public webhook route already fails closed when no secret is stored, so invalidation needs no route change; T013 asserts it.
- Risk: rotation breaks the configured Tactical-side webhook until an admin re-pastes the new secret; rotation must be deliberate and announced.

### D. Huntress access (F017-F018)

- `withHuntressAccess(permission, handler)`: reject non-MSP principals (`isMspPrincipalUserType`), keep the tier check, require `system_settings:read` (status, mappings, routing options) or `system_settings:update` (connect, settings, disconnect, mapping update, sync mappings, poll now). Remove the client-capable `settings:update` check.

### E. Hudu reveal and writes (F019-F020)

- `revealHuduPassword` becomes a thin wrapper over the unified reveal: build the Hudu credential id from the client's mapped company and password id and call the shared reveal (`credential:reveal`, bundle client scope, audit). Delete the duplicated implementation.
- `HuduCredentialSource.create/update/remove`: run credential write admission (credentials operational resource) inside the source, immediately before each external mutator and before any network call; keep the existing audit and cache invalidation ordering.
- Risk: the unified path gates on the Credentials tier while the legacy action gated on the Integrations tier; confirm the product intent (Open Questions).

### F. UniFi entitlement (F021-F022)

- `uniFiDeviceSyncStrategy.syncDevicesIncremental` starts with `assertTenantTierAccess(input.tenantId, TIER_FEATURES.ADVANCED_ASSETS)`; the scheduled alert fetcher does the same, or the entitlement moves into the job/API dispatch layer if other sessionless providers share the gap (preferred if the implementer finds that to be true).
- Risk: tenants that have fallen to a lower tier stop syncing; that is the intended behavior but should not crash the job (treat as a skipped/failed-with-reason run, not an infinite retry).

## Data / API / Integrations

- No schema changes expected. Possible catalog addition only if a dedicated webhook-secret-management permission is chosen (migration via `server/migrations/utils/permissions/catalog.cjs`; mind Citus gotchas if any DDL is added).
- REST route surfaces affected: `/api/v1/assets/{id}/rmm/*`, `/api/v1/integrations/rmm/[provider]/sync` (UniFi path), and the public `/api/webhooks/tacticalrmm` route (secret rotation behavior, no code change expected).
- Provider calls (Tactical, NinjaOne, Datto, MeshCentral, Hudu, UniFi) must not occur before the gate passes.

## Security / Permissions

- Dedicated permissions used: `rmm:execute_command` (every provider), `credential:reveal`, `system_settings:read|update`, `asset:read|update` plus kernel per-record decisions, `credential` write admission, `ADVANCED_ASSETS` tier.
- MSP-only: Huntress and the integration-management surfaces named above.
- Denials do not distinguish "exists but not yours" from "does not exist" for record-addressed operations.
- Secrets (webhook secret, Hudu plaintext) are never returned, created or logged on a denied path.

## Observability

Not in scope beyond keeping existing audit rows (Hudu reveal audit, credential audit, asset history) unchanged in shape.

## Rollout / Migration

- Behavior change: Technicians/Managers lose NinjaOne/Tactical command access unless granted `rmm:execute_command`; client Admins lose Huntress; downgraded tenants stop UniFi sync; read-only settings users lose the webhook secret. Call these out in release notes.
- Ordering within the PR: shared helpers first (record gate, mapping authorizer), then actions A, B, then C-G; tests alongside each.
- No schema migration. Rotation of already-disclosed Tactical webhook secrets ships as two artifacts in this PR (F023): the runbook `docs/runbooks/tactical-rmm-webhook-secret-rotation.md` and the script `scripts/rotate-tactical-webhook-secrets.ts`; operators run the script (dry-run first) after the restricted-permission fix is deployed, and tenant admins re-paste the new secret into the Tactical-side webhook. Call the alert gap out in release notes.

## Open Questions

1. Should `rmm:execute_command` also be granted by default to Technician/Manager for non-Datto providers to preserve current workflows, or is Admin-only the intended policy for all providers? (Source finding says require it everywhere; the catalog marks it Admin-only.)
2. Dedicated secret-management permission for the Tactical webhook secret, or `system_settings:update` plus integration update authorization? (Either satisfies the finding.)
3. Hudu legacy reveal: confirm the unified path's Credentials-tier gate replacing the Integrations-tier gate is acceptable.
4. Should the entitlement for sessionless RMM providers be centralized in dispatch rather than per strategy?

## Acceptance Criteria (Definition of Done)

- Every feature in `features.json` is either implemented with a regression test that fails without the fix, or (for `verifyFirst` items or findings found not real) closed with concrete file:line evidence recorded in `SCRATCHPAD.md`; nothing is dropped silently.
- Each `tests.json` entry is implemented; DB-backed integration tests run real queries against the migrated schema and a real authorization kernel with a narrowing bundle.
- For each area, a caller who lacks record scope / dedicated permission / entitlement gets a denial and the provider, secret store, external Hudu API, or database write is provably untouched (mock call counts or DB snapshots).
- Allowed, full-scope callers keep working (happy-path assertions).
- Already-disclosed Tactical webhook secrets are repaired by shipped artifacts, not prose: `docs/runbooks/tactical-rmm-webhook-secret-rotation.md` exists and `scripts/rotate-tactical-webhook-secrets.ts` rotates (or invalidates) every stored tenant secret, dry-run by default, after which the webhook route rejects every previously issued secret (F023; T007, T013).
- Provider callers of `moveRmmOrganizationAssets` are recorded in an explicit per-provider table (call site, path taken: authorizer or unreachable-by-client-scoped-caller with evidence); T005 enforces that every call site is in the table and that each row has an executable assertion.
- Huntress responses withhold raw `sync_error` and tenant-wide counts from callers below `system_settings:read`, and a UniFi entitlement denial is a skipped/failed-with-reason run, never an infinite retry (T008, T011).
- No near-duplicate authorization helpers; shared record gate and mapping authorizer are the only new entry points.

## Source cards

| Card id | Original title | Original PR |
| --- | --- | --- |
| `018e7152-bf1c-5dc8-8bf8-1f7d0d6d3e41` | Security: authz in getAssetRemoteControlUrl | Nine-Minds/alga-psa#4309 |
| `79417265-c34d-5833-a4a5-3132d68c270a` | Security: authz in withHuntressAccess | Nine-Minds/alga-psa#4250 |
| `164e79aa-85bf-5e0a-b5e6-0996530749b5` | Security: authz in loadManagedAsset | Nine-Minds/alga-psa#4098 |
| `143b0d3a-7ec6-5d4f-a8ca-756d50e1a64d` | Security: 2 findings in tacticalRmmActions.ts | Nine-Minds/alga-psa#4175 |
| `f2734bba-2f78-50c2-bf2c-07c1e0b8da67` | Security: authz in listRmmSignedInUsers | Nine-Minds/alga-psa#4175 |
| `f76fd508-485e-5636-a2ff-55a1dff6794e` | Security: authz in resolveDevice | Nine-Minds/alga-psa#4123 |
| `9c177372-9362-5c16-b2ce-e161ae34ca36` | Security: authz in triggerRmmScript | Nine-Minds/alga-psa#4011 |
| `85cf81c1-5487-5b2a-94ce-194b045c707c` | Security: authz in canExecuteCommands | Nine-Minds/alga-psa#4215 |
| `75833b34-0c17-525e-afa1-0cd3cc76c0ac` | Security: authz in revealHuduPassword | Nine-Minds/alga-psa#3802 |
| `33c76d6d-4b45-55b2-8503-beced53beff6` | Security: authz in HuduCredentialSource | Nine-Minds/alga-psa#3802 |
| `6dc0028c-df46-5358-9b49-6e5c44bb27e0` | Security: authz in uniFiDeviceSyncStrategy | Nine-Minds/alga-psa#3711 |

Feature map: F001-F008 RMM asset gate and command permission (cards 018e7152, 164e79aa, f76fd508, 9c177372, 85cf81c1); F009-F012, F014 mappings (143b0d3a, f2734bba); F013 signed-in users (f2734bba); F015-F016 and F023 webhook secret and its fleet rotation deliverable (143b0d3a); F017-F018 Huntress (79417265); F019-F020 Hudu (75833b34, 33c76d6d); F021-F022 UniFi (6dc0028c). Card 8e0df237 (REST asset groups) is owned by the asset-groups plan. Features with a null fingerprint are supporting work the findings call for, not extra scope.
