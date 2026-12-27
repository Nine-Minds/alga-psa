# Scratchpad — Enforce record scope, execution permission and entitlement in RMM and documentation integration actions

- Plan slug: `security-rmm-and-documentation-integration-authz`
- Created: `2026-11-12`

## What This Is

Rolling log of discoveries and decisions. Append as you learn; update earlier notes when a decision changes.

## Status of each finding on main (checked 2026-11-12 at 88c634d5b5, read-only)

Findings were written against earlier merge commits. Status below is from reading current main. "Present" means the described code shape is still there; the implementer must still confirm by reproducing and then fix or refute with evidence.

- F001 getAssetRemoteControlUrl (018e7152): PRESENT. `assetRmmActions.ts:232-249` checks `asset:update`, calls `resolveDevice`, then `canExecuteCommands`; no record decision. Route `server/src/app/api/v1/assets/[id]/rmm/remote-control/route.ts` calls it via `server/src/lib/actions/asset-actions/rmmActions.ts` (re-export).
- F002 loadManagedAsset (164e79aa): PRESENT at `:43-50`; selects by tenant + asset_id only. `getAssetRmmData` `:110-160` returns current_user, LAN/WAN IP, storage after coarse `asset:read` only.
- F003 resolveDevice (f76fd508): PRESENT at `:56-74`.
- F004 triggerRmmScript (9c177372): PRESENT at `:191-211`.
- F005 canExecuteCommands (85cf81c1): PRESENT, now at `:100-103` (`provider !== 'datto'` returns true). The test `server/src/test/unit/assets/assetRmmActions.dispatch.test.ts` still asserts "Other providers keep the asset-update gate only" (two places, near lines 142 and 160); those assertions must change.
- F009 updateTacticalRmmOrganizationMapping (143b0d3a #1): PRESENT at `tacticalRmmActions.ts:681-749`; only `system_settings:update`; `moveRmmOrganizationAssets` (shared/rmm/moveRmmOrganizationAssets.ts:71-155) clears assignee, group membership, billing profile, location and rewrites client_id for every org asset.
- F015 getTacticalRmmWebhookInfo (143b0d3a #2): PRESENT at `:752-812`, `system_settings:read`, get-or-create secret then return it. Public consumer `server/src/app/api/webhooks/tacticalrmm/route.ts:35-52` compares header with `!==` (not constant time; consider `timingSafeEqual` while there, not a source finding).
- F013 listRmmSignedInUsers (f2734bba): PRESENT at `rmmUserMappingActions.ts:54-70`; `listSignedInUsersForOrganization` (shared/rmm/signedInUserMappings.ts:413-481) has no authorize parameter. NEIGHBOR ALREADY FIXED: `mapRmmSignedInUserToContact` (`:73-148`) builds an `authorize` callback (asset read+update, contact read, `rmm_integration:update` per client) and the shared mutators require it (`signedInUserMappings.ts:46-60, 151, 235`). Extract that callback rather than writing another.
- F017 withHuntressAccess (79417265): PRESENT at `huntressActions.ts:75-93`; only auth + INTEGRATIONS tier; `requireSettingsUpdatePermission` uses client-capable `settings:update` (catalog `settings update` row is `msp: true, client: true`; `system_settings` rows are MSP-only, Admin). Reference fix for the same shape on NinjaOne: commit 44b2728eb5 (`isMspPrincipalUserType` in `withAdvancedAssetsAccess`).
- REST asset groups (card 8e0df237) are no longer in this plan: moved on 2026-11-12 to `2026-11-12-security-asset-groups-custody-and-audit-authz`, whose plan already rewrites `ApiAssetGroupController.ts` and `assetGroupAuthorization.ts` (two plans must not edit the same controller). Its status notes live in that plan's SCRATCHPAD.
- F019 revealHuduPassword (75833b34): PRESENT at `huduDataActions.ts:180-240`; `withHuduSettingsAccess('read', ...)` = `system_settings:read` + INTEGRATIONS tier; no `credential:reveal`. Only caller: `ee/server/src/components/integrations/hudu/HuduClientPasswordsTab.tsx:96`. Unified path: `credentialActions.ts revealCredential` (`withCredentialAccess('reveal')`, CREDENTIALS tier) -> `HuduCredentialSource.reveal` (`huduSource.ts:361-430`), which applies `resolveHuduRecordClientId` bundle scope and writes the same `writeHuduPasswordRevealAudit` row.
- F020 HuduCredentialSource (33c76d6d): PRESENT. `huduSource.ts` class at `:209`; `create :445`, `update :475`, `remove :520` call `createAssetPassword/updateAssetPassword/deleteAssetPassword` with no admission. `credentialActions.ts:30,292` already maps `isCoManagedLifecycleError` to `CO_MANAGED_*` codes, so the action layer is ready for the throw. Admission helper: `assertCoManagedOperationalWrite(trx, tenant)` / `withCoManagedOperationalTransaction` in `@alga-psa/licensing/lifecycle` (used by packages/co-managed). Catalog: `packages/db/src/lib/operationalWriteTables.ts:58-61` (credentials, credential_associations, credential_access_grants).
- F021 uniFiDeviceSyncStrategy (6dc0028c): PRESENT. `ee/server/src/lib/integrations/unifi/sync/deviceSyncStrategy.ts:12-40` has no tier check. Tanium reference: `ee/server/src/lib/integrations/tanium/sync/deviceSyncEngine.ts:244` `assertTenantTierAccess(tenant, TIER_FEATURES.ADVANCED_ASSETS)` (import from `server/src/lib/tier-gating/assertTierAccess`). The UniFi alert fetcher (`unifi/alerts/reconciliationFetcher.ts`, registered at `packages/jobs/src/lib/handlers/rmmAlertPollingHandlers.ts:105-113`) has no tier check either (F022). Providers lists: `RMM_ALERT_POLLING_PROVIDERS` `:52`, `RMM_DEVICE_SYNC_PROVIDERS` `:66`.

No finding looks already fixed in full. Partial progress exists only for the neighbor callback noted under F013.

## F011 per-provider call-site table (to be filled by the implementer; enforced by T005)

| Provider / caller | Call site (file:line) | Path taken (authorizer | unreachable-by-client-scoped-caller) | Evidence / test |
| --- | --- | --- | --- |
| NinjaOne | | | |
| Datto (incl. siteClientProvisioning) | | | |
| Level | | | |
| Tanium | | | |
| Huntress | | | |
| Client merge engine | | | |
| Shared asset ingestion | | | |

Every `moveRmmOrganizationAssets` call site must appear here. An "unreachable" row is not enough on its own: T005 requires an executable assertion that the entry action rejects a client-scoped or non-MSP principal before the move.

## Test notes

- T013 (rotation deliverable) needs an in-memory tenant secret provider fixture; the rotation script must take the secret provider as an injectable dependency so the test does not touch real secret storage. Applying the script to a real environment is an operator step governed by the runbook, never done by tests.

## Decisions

- (2026-11-12) One shared record gate for RMM asset actions, one shared mapping authorizer; everything else reuses existing wrappers (`isMspPrincipalUserType`, `assertTenantTierAccess`, `assertCoManagedOperationalWrite`). Rationale: the recurring shape is "coarse check, then act on caller id"; fixing it once per area with a shared helper keeps the next provider from regressing.
- (2026-11-12) `features.json` carries `kind: finding | supporting`; supporting features have `fingerprint: null` and exist because a finding's suggested fix names that work (UI probe, rotation, other providers, alert polling, sibling reads).
- (2026-11-12) Denials on record-addressed operations use not-found shape; coarse/dedicated permission denials keep explicit messages.

## Discoveries / Constraints

- Two copies of the asset authorization module exist: `packages/authorization/src/assetReadAuthorization.ts` (real code) and `packages/assets/src/lib/assetReadAuthorization.ts` (re-export). The integrations package already depends on `@alga-psa/authorization` (package.json) and imports `@alga-psa/authorization/assetReadAuthorization` in `rmmUserMappingActions.ts`; do the same, do not import from `@alga-psa/assets` (feature packages may not import each other).
- `isAssetActionAllowed(trx, tenant, context, asset, action)` already requires read visibility for update; callers must pre-filter with coarse RBAC.
- Server actions in `assetRmmActions.ts` are wrapped with `withAuth`; REST routes call them through `server/src/lib/actions/asset-actions/rmmActions.ts`. Confirm how an API-key request surfaces `apiKeyId` to `withAuth` users before relying on it for key narrowing (open check).
- `rmm:execute_command` default grant is `msp:Admin` only (catalog line ~254); `asset:update` defaults include Technician and Manager.
- Other call sites of `moveRmmOrganizationAssets`: clients merge engine, Datto site provisioning, Level, Tanium, Huntress, NinjaOne actions, shared asset ingestion (F011 verifyFirst).
- Tactical webhook secret lives in the tenant secret provider (`TACTICAL_WEBHOOK_SECRET`), not a DB column.

## Commands / Runbooks

- Locate callers: `grep -rn "assetRmmActions" server packages ee --include='*.ts' --include='*.tsx'` (quote the include globs under zsh).
- Existing tests to extend: `server/src/test/unit/assets/assetRmmActions.dispatch.test.ts`, `packages/integrations/src/actions/integrations/assetRmmActions.remoteControl.test.ts`, `packages/integrations/src/actions/integrations/rmmUserMappingActions.authorization.test.ts`, `packages/assets/src/lib/assetGroupAuthorization.test.ts` and `.realKernel.test.ts`, `ee/server/src/__tests__/unit/huduPermissions.test.ts`, `huduDataActions.test.ts`.
- NinjaOne MSP-principal reference commit: `git show 44b2728eb5`.

## Links / References

- `source-findings.md` (verbatim source cards)
- Standards: `docs/AI_coding_standards.md`
- Authorization kernel: `packages/authorization/src/assetReadAuthorization.ts`, `packages/assets/src/lib/assetGroupAuthorization.ts`
- Permission catalog: `server/migrations/utils/permissions/catalog.cjs`

## Open Questions

- See PRD Open Questions 1-4 (execute_command default grants, webhook-secret permission, Hudu tier gate, centralized sessionless entitlement).
- Does `withAuth` populate `apiKeyId` for API-key REST callers of server actions, so the record gate can pass it to the kernel? Verify before F001-F004 tests assume key narrowing.

- (2026-11-12) Review fixes: T001 is now the read-narrowed fixture, T012 the update-only-narrowed fixture (read allowed, commands denied). T007 gains the client-scoped / no-global-integration-authorization system_settings:update denial for get and rotate. T006 gains a throwing-callback and type-level assertion for the mandatory authorize parameter. PRD title and scope note state that the plan covers RMM, Huntress, Hudu and UniFi; the folder slug is unchanged to keep references stable.
- (2026-11-12) Card 8e0df237 (REST asset groups) moved out to the asset-groups plan; features F019-F021 and tests T009, T010, T014 of the previous numbering were removed and the remaining Hudu and UniFi features and tests renumbered (Hudu F019-F020, UniFi F021-F022; Hudu T009-T010, UniFi T011, update-only fixture T012).
- (2026-11-12) Review fix: the Tactical webhook-secret rotation requirement (card 143b0d3a, finding 2) is now an explicit deliverable, feature F023 and test T013: runbook `docs/runbooks/tactical-rmm-webhook-secret-rotation.md` plus script `scripts/rotate-tactical-webhook-secrets.ts` (dry-run default, rotate or invalidate modes). Decision: the webhook route already returns 401 when no secret is stored (`route.ts:38-42`), so the invalidate mode needs no route change; the rotate mode keeps the settings panel showing a working value, but either mode breaks the Tactical-side webhook until an admin re-pastes the secret, which the runbook and release notes must state.

## Seattle repair, 2026-12-27

Plan `pl-d5216f33` revision 1 for `alga-2026-0003830`. The checkout began clean at `ecd1fe7b1aa18183c29be6270870e53da6ee5051`, equal to the local `origin/main` ref. The branch reflog contained only its initial checkout and the local stash was empty. Available history contains overlapping RMM asset authorization work from PR #5035. The card-specific plan directory, draft implementation commit and both F023 files were absent. This repair adds the tracked plan copy and records the baseline. Application implementation remains open.

The existing `dev-server` registration on `ts:alga-i-930aa3715d191515` reported a running process and HTTP 200 at `http://100.99.139.20:3000/api/readyz` at 21:12 UTC. A direct probe of that Tailscale endpoint returned `ready` with database and Redis checks true. The supervisor showed active prod at the starting revision and an idle build. The board already recorded Wire Up success in run `41cd4d41-5d22-4504-ae37-dceda883f18f` and had advanced to Draft Implementation. Fresh readiness evidence was added to the card. The read-only `alga-workspace-source check` also returned the starting revision with exit 0.

### Findings and feature status at the starting revision

This audit supersedes the November status snapshot above. The inherited record-scope fix addresses the original bypass shape in four findings. Those features remain open because the current plan also requires transaction consistency, compatible denial responses and complete behavioral coverage.

| Features | Evidence and remaining acceptance work |
| --- | --- |
| F001, F003, F004 | The original unscoped remote URL, device resolver and script paths now pass through record read and update before resolving a provider. See `packages/integrations/src/actions/integrations/assetRmmActions.ts:59-72,90-102,113-151` and `packages/integrations/src/lib/rmm/assetRmmApi.ts:50-110`. The row and kernel decision obtain separate database handles, and update-only denial throws an explicit permission error. The transaction and T012 denial contract remain open. |
| F002 | The original tenant-only telemetry lookup now uses the read decision before loading cached vitals. See `packages/integrations/src/actions/integrations/assetRmmActions.ts:54-57` and `packages/integrations/src/lib/rmm/assetRmmApi.ts:71-85,136-157`. The telemetry query still runs outside the authorization transaction required by the plan. |
| F005, F006, F008 | `packages/integrations/src/actions/integrations/assetRmmActions.ts:49-52` checks `rmm:execute_command` for Datto, Xcitium and Action1. Tactical and NinjaOne still need coverage. Reboot, script and both remote-control paths resolve the adapter before that permission check. Refresh retains the asset update gate. The UI already uses the remote-types probe at `packages/assets/src/components/RemoteAccessButton.tsx:55`, while command availability still needs end-to-end validation, including the reboot control at `packages/assets/src/components/AssetDetailHeader.tsx:218`. |
| F007 | `server/src/lib/api/middleware/apiMiddleware.ts:297-301` places the key ID on the request user. `packages/integrations/src/lib/rmm/assetRmmApi.ts:56-62` passes it to the kernel. Both route and direct-action evidence matter because the REST layer also gates assets. |
| F009, F010 | `packages/integrations/src/actions/integrations/tacticalRmmActions.ts:695-742` checks coarse permission and changes the mapping before the move. The existing `resolveMappingBillingProfileId` checks a retained client's profile and clears the profile when the client changes at lines 721–728. The shared move discovers its own asset IDs at `shared/rmm/moveRmmOrganizationAssets.ts:66-74`. The signed-in-user mutation already builds a transaction-scoped authorization callback at `packages/integrations/src/actions/integrations/rmmUserMappingActions.ts:102-169`. The shared mapping authorizer still needs both client scope decisions, contact ownership, billing-profile validation within the gate and an approved asset set. |
| F011 | See the current call-site inventory below. An MSP principal check alone does not establish global record scope for an MSP user with a narrowed authorization bundle. |
| F012, F013, F014 | `packages/integrations/src/actions/integrations/tacticalRmmActions.ts:640-675` still lists mappings after the coarse settings check. `packages/integrations/src/actions/integrations/rmmUserMappingActions.ts:54-70,183-225` still lacks complete scoped listing and counts. The listing core at `shared/rmm/signedInUserMappings.ts:422` still lacks the mandatory authorization callback. |
| F015, F016 | `packages/integrations/src/actions/integrations/tacticalRmmActions.ts:752-799` still checks settings read before accessing the tenant secret. `packages/integrations/src/components/settings/integrations/TacticalRmmIntegrationSettings.tsx:156,943-1001` still consumes and displays the returned value. Global update authorization, the denied UI state and explicit rotation remain open. |
| F017, F018 | `ee/server/src/lib/actions/integrations/huntressActions.ts:75-89` supplies tier and client-capable settings checks. The exported handlers begin at lines 110, 205, 275, 335, 357, 386, 402, 486 and 510. Sensitive status data at line 248 and the asset move at line 471 still need the planned gates. |
| F019 | Legacy reveal still fetches the password through the settings-read wrapper at `ee/server/src/lib/actions/integrations/huduDataActions.ts:73-90,180-226`. The existing unified entry point is `ee/server/src/lib/actions/credentials/credentialActions.ts:388`. Delegation and the legacy entry point regression are open. |
| F020 | `ee/server/src/lib/credentials/huduSource.ts:445-535` still calls the remote mutators without co-managed credential write admission. The lifecycle denial assertions remain open for create, update and remove. |
| F021, F022 | `ee/server/src/lib/integrations/unifi/sync/deviceSyncStrategy.ts:12-27` loads the client and runs sync without tenant entitlement admission. The scheduled fetcher also lacks the tier admission at `ee/server/src/lib/integrations/unifi/alerts/reconciliationFetcher.ts:262-288,363`. The bounded denial outcome remains open in both API and scheduled execution. |
| F023 | `scripts/rotate-tactical-webhook-secrets.ts` and `docs/runbooks/tactical-rmm-webhook-secret-rotation.md` are absent. The webhook's existing denied-secret response is at `server/src/app/api/webhooks/tacticalrmm/route.ts:35-52`. Rotation and invalidation remain unverified. No tenant secret was rotated or invalidated. |

### F011 move-call-site inventory at the starting revision

| Caller | Source | Admission status |
| --- | --- | --- |
| Tactical | `packages/integrations/src/actions/integrations/tacticalRmmActions.ts:736` | Shared mapping authorization open |
| NinjaOne | `ee/server/src/lib/actions/integrations/ninjaoneActions.ts:792` | MSP principal check at line 104. Global or record-scope proof open |
| Datto mapping | `ee/server/src/lib/actions/integrations/dattoRmmActions.ts:717` | Shared mapping authorization open |
| Datto provisioning | `ee/server/src/lib/integrations/datto/siteClientProvisioning.ts:160` | Action entry points at `ee/server/src/lib/actions/integrations/dattoRmmActions.ts:549,766` and incremental sync at `ee/server/src/lib/integrations/datto/deviceSyncStrategy.ts:76`. Admission proof open |
| Level | `ee/server/src/lib/actions/integrations/levelIoActions.ts:537` | Shared mapping authorization open |
| Tanium | `ee/server/src/lib/actions/integrations/taniumActions.ts:462` | Shared mapping authorization open |
| Huntress | `ee/server/src/lib/actions/integrations/huntressActions.ts:471` | Shared mapping authorization open |
| Action1 | `ee/server/src/lib/actions/integrations/action1Actions.ts:252` | Additional direct caller. Shared mapping authorization open |
| Xcitium | `ee/server/src/lib/actions/integrations/xcitiumActions.ts:121` | Additional direct caller. Shared mapping authorization open |
| Client merge | `packages/clients/src/lib/clientMergePlan.ts:489-492`, `packages/clients/src/lib/clientMergeEngine.ts:1384-1424` | Merge has its own write path. `packages/clients/src/actions/clientMergeActions.ts:70-73,102-111` requires MSP client update and delete. The move-helper reference is a preview comment. Record-scope proof remains open |
| Shared ingestion | `shared/rmm/sharedAssetIngestionService.ts:372-411` | Helper reference is a comment. Existing-asset sync updates the record without reassigning its client |
| Existing tests | `shared/rmm/__tests__/moveRmmOrganizationAssets.test.ts:176,266`, `server/src/test/integration/assetAssignmentCheckoutLedger.integration.test.ts:508` | Direct fixture calls. The production call-site inventory guard and per-entry denial tests are outstanding |

NinjaOne also has its own remote-access entry point. `ee/server/src/lib/actions/integrations/ninjaoneActions.ts:1033-1067` uses the inherited record gate before opening the remote link. The dedicated execution permission and same-transaction requirement remain open there. Commit `b02560f5b7` improved the neighboring signed-in-user assignment callback. It did not add the listing admission shown as missing above.

### Baseline regression results at `ecd1fe7b1a`

- Server Vitest, 26 passed across asset dispatch, Tactical webhook authorization and shared RMM sync trigger. Dispatch still asserts the old Tactical permission behavior.
- Integrations package Vitest, 7 passed across asset remote control and signed-in-user mapping authorization.
- Shared Vitest, 5 passed for the organization asset move helper.
- EE server Vitest, 129 passed across Hudu data actions, permissions and write-through, UniFi device strategy and UniFi alert fetcher. These runs used existing provider doubles.
- Filtered workspace DB runner, 22 passed for `server/src/test/integration/authorization/assetRmmActionsAuthorization.db.test.ts`. The runner migrated and seeded an isolated test database on local Postgres and used the real authorization kernel. The existing test checks denied provider resolution and operations with a recording adapter, compares asset and extension state, and exercises allowed actions. Untracked build or plan files appeared in the runner's revision record. Tracked application sources stayed at the same revision.
- Two initial Vitest invocations used the wrong working directory or config path and did not collect tests. Both suites subsequently passed from their own package directories.

### T001–T013 acceptance reconciliation

| Requirement | Executed evidence and outstanding cases |
| --- | --- |
| T001 | Inherited DB read-narrowed fixture passed for all six actions, API adapters and in-scope calls. Denials were checked against missing assets and provider calls stayed empty. Planned transactional boundary remains open. |
| T002 | Baseline dispatch passed. It retains old expectations for Tactical. The planned all-provider dedicated-permission denial, zero adapter resolution on refusal and combined record/permission cases still need their acceptance regression. |
| T003 | Inherited DB tests passed for direct actions under a key-specific bundle and the REST reboot and refresh routes. REST script and remote-control coverage is missing from that suite. |
| T004 | Acceptance regression absent and unexecuted. The shared move unit passed with fixtures. Full mapping, asset, ownership and history rollback under real record denial is unverified. |
| T005 | Acceptance guard and denial matrix absent and unexecuted. Source inventory above includes all direct production calls found in TypeScript and distinguishes comments in merge and ingestion. |
| T006 | Neighboring mapping authorization unit passed. Mandatory listing admission, database query exclusion, filtered counts and contact visibility acceptance cases are absent and unexecuted. |
| T007 | Existing webhook route tests passed for a missing header and an invalid secret. Global-update authorization, zero secret-provider access on denial, allowed retrieval, rotate, old-secret rejection and masked settings UI acceptance are absent and unexecuted. |
| T008 | Acceptance matrix absent and unexecuted for the nine exported Huntress handlers, including denial before DB or secret access and the shared mapping gate. |
| T009 | Existing Hudu data-action and source tests passed, including legacy audit and scoped source reveal. Unified legacy delegation, pre-provider permission denial and the combined scoped reveal and exactly-one-audit regression are absent and unexecuted. |
| T010 | Existing Hudu source write-through tests passed for mocked external writes and ownership denial. Co-managed read-only and pending-acceptance denial before any external access and active-workspace audit acceptance are absent and unexecuted. |
| T011 | Existing UniFi strategy, fetcher and generic API service tests passed. Entitlement denials at the API and scheduler, no provider or writes, and bounded attempt count are absent and unexecuted. |
| T012 | Inherited DB update-only team fixture passed, including cached telemetry, denied updates without provider calls or DB writes, and allowed updates after team assignment. The planned client-narrowed fixture and missing-record-shaped update denial remain open. |
| T013 | Acceptance regression absent and unexecuted. Both operator artifacts and the server rotation action are missing. The dry-run, rotation, invalidation, safe rerun, failure isolation, secret-free logs and runbook contract have no passing evidence. |

All plan completion flags remain open. Begin review with the inherited RMM gate and the F011 inventory. Tactical webhook access and rotation still need both operator files and isolated secret-provider coverage.

### Build and typecheck

- The workspace supervisor already had a successful production build at the starting revision. Its build finished at 02:24 UTC. This is historical evidence for the deployed baseline.
- The independent `npm run build:ee` check uses a separate Next.js output directory. It does not start or publish the application.
- Initial `npm --prefix server run typecheck` and `npm --prefix ee/server run typecheck` checks each exited 134 after exhausting an 8 GiB V8 heap. They did not reach a TypeScript verdict.
- Server typecheck retry with `NODE_OPTIONS=--max-old-space-size=14336` passed with exit 0.
- EE server typecheck retry with `NODE_OPTIONS=--max-old-space-size=12288` passed with exit 0.
- The first independent EE build exited 1 when the webpack build worker exhausted its 8 GiB V8 heap and aborted. AssemblyScript compilation succeeded on that attempt. The retry uses prebuilt dependencies, two Next.js build CPUs and a 16 GiB worker heap, matching the workspace build settings.
- The offline EE build retry passed with exit 0. Webpack compilation completed, 78 static pages generated and build trace collection finished. Next.js skipped built-in validation as configured. The separate server and EE typechecks above supplied type validation.
