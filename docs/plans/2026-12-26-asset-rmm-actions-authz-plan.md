# Per-asset authorization for asset RMM actions

- **Ticket:** alga-2026-0003771. **Card:** d09c900e (security review of PR 4340, finding f2, high).
- **Fingerprint:** `packages/integrations/src/actions/integrations/assetRmmActions.ts#getAssetRemoteControlUrl`
- **Read against:** `origin/main` at `0e32eb5133`, which contains the reviewed merge `dc5fe02e5f14`.
- **Status:** design plan for this change. The regression tests in section 4 are the runtime proof.

## 1. Defect and audit

`getAssetRemoteControlUrl` checks the tenant-wide `asset:update` permission, then calls `resolveDevice(tenant, assetId)`. That helper loads any asset in the tenant by id and never sees the user. A technician whose authorization bundle excludes a client can pass that client's asset id and receive a live remote session URL.

The code has moved since the finding was written. `resolveDevice` and `loadManagedAsset` are now in `packages/integrations/src/lib/rmm/assetRmmApi.ts:40-71`, and the cited action starts at `assetRmmActions.ts:133`.

### Exported entry points

None of these evaluates the asset record.

| Entry point | Current gate | Effect for an excluded asset |
| --- | --- | --- |
| `getAssetRemoteControlUrl` (`assetRmmActions.ts:133`) | `asset:update` | Live remote session URL |
| `getAssetRemoteControlTypes` (`:113`) | `asset:read` and `asset:update` | Provider call; lists session types |
| `triggerRmmReboot` (`:68`) | `asset:update` | Reboots the device |
| `triggerRmmScript` (`:90`) | `asset:update` | Runs a script on the device |
| `refreshAssetRmmData` (`:60`) | `asset:update` | Provider call and asset row writes; returns vitals |
| `getAssetRmmData` (`:54`) | `asset:read` | User name, IP addresses, disks, uptime |
| `getAssetRmmDataForApi` (`assetRmmApi.ts:151`) | `asset:read` | Same data; its only caller, the REST route, gates first |
| `refreshAssetRmmDataForApi` (`assetRmmApi.ts:157`) | `asset:update` and `asset:read` | Same as refresh; its only caller, the REST route, gates first |

Remote control, reboot and script also need `rmm:execute_command` for Datto, Xcitium and Action1 only. The seat-authority check (`isOperationClosed`) is about the user, not the asset.

**REST is partly protected.** The five `/api/v1/assets/[id]/rmm/*` routes call `readAssetGateForRequest`, so an asset the caller cannot read answers 404. That gate evaluates only `read`. A bundle that allows reading but narrows `asset:update` is still ignored for reboot, script, refresh and remote control. The fix below closes that too.

### Provider adapters

| Provider | Device-action adapter | Result |
| --- | --- | --- |
| Tactical, NinjaOne, Datto, Xcitium, Action1 | Yes, through `resolveRmmAssetDeviceActions` | Covered by one fix in `resolveDevice`; no adapter edits |

`getNinjaOneRemoteAccessUrl` in `ee/server/src/lib/actions/integrations/ninjaoneActions.ts` is a second path to a remote session by asset id. It gets the same `update` decision, the coarse `asset:update` check and the `remote_access` closure.

## 2. Fix

Put the decision in the shared loader, so no caller can reach an adapter without it.

1. Replace the exported `loadManagedAsset(tenant, assetId)` with a private `loadAuthorizedManagedAsset(user, tenant, assetId, action)`. It selects the existing columns plus `client_id`, builds `createAssetReadContext`, and requires `isAssetActionAllowed(..., action)`.
2. Change `resolveDevice` to `(user, tenant, assetId)`. It always asks for `update`, before `resolveRmmAssetDeviceActions`.
3. Change `loadAssetRmmData` to `(user, tenant, assetId)`. It asks for `read`, before the extension-table query.
4. Pass `user` from all eight entry points.

`user` is a required argument, so a missed caller fails to compile. An `update` decision already requires `read`: the kernel evaluates prerequisites first (`kernel/actionAliases.ts`).

| Case | Result |
| --- | --- |
| Asset missing, or not readable by the user | `Asset not found`, identical for both, so ids cannot be probed. `getAssetRmmData` returns null and type discovery returns `[]`, as they do today for a missing asset. |
| Readable, but `update` is denied | `Permission denied: Cannot update assets`. The user can already see the asset, and REST maps this to 403. Type discovery returns `[]`. |
| Asset in an excluded client | Denied by the bundle rule before any provider call |
| Ownership and team rules | Evaluated from `asset_associations` by the same helper |
| Client-portal user | Refused first by the coarse check: `asset:read` and `asset:update` are MSP-only in the permission catalog. The kernel's built-in `same_client` rule is the second barrier. |
| API key with its own bundle | Applied: the loader takes the key id from the request-scoped API-key identity |
| Authorization lookup error | Propagates, so no provider call. Type discovery already catches errors and returns `[]`. |

The order of existing checks stays: coarse permission, seat closure, record decision, `rmm:execute_command`, adapter. Refresh re-checks `read` when it loads the result, which matters if the sync moved the asset to another client.

**Difference from the suggested fix:** it proposes `read` for read-only operations. Type discovery should use `update`. It already requires `asset:update`, calls the provider, and exists to offer sessions that opening would refuse.

## 3. Files and risks

| File | Change |
| --- | --- |
| `packages/integrations/src/lib/rmm/assetRmmApi.ts` | Authorized loader, new signatures, two REST adapters |
| `packages/integrations/src/actions/integrations/assetRmmActions.ts` | Pass `user` from six actions |
| `ee/server/src/lib/actions/integrations/ninjaoneActions.ts` | Record check in `getNinjaOneRemoteAccessUrl` |
| `server/src/test/unit/product/support/readCoveragePinned.ts` | Delete the six `assetRmmActions.ts` pins, plus the `getNinjaOneRemoteAccessUrl` pin. The contract test fails while a fixed action stays pinned. |
| `server/src/test/integration/authorization/assetRmmActionsAuthorization.db.test.ts` | New regression suite |
| `server/src/test/unit/assets/assetRmmActions.dispatch.test.ts`, `server/src/test/unit/api/assetRmmReadRoutes.test.ts`, `ee/server/src/__tests__/unit/integrations/datto/dattoAssetRmmActions.sanitize.test.ts` | Mocks need `client_id`, the association query and `authorizeMutation` |

No migration, permission, UI or REST response-shape change.

- **Behavior change.** Restricted technicians lose RMM actions on assets their bundles exclude. A closed bundle that names `asset:read` but not `asset:update` also loses refresh, reboot, script and remote control. Both are intended. Users without narrowing bundles see no change.
- **Cost.** Each call adds a few indexed lookups for the subject, rules and associations. Reboot and remote control are already network calls; `getAssetRmmData` runs on each asset page load.
- **Import boundary.** `packages/integrations` already depends on `@alga-psa/authorization` and imports this module.

## 4. Regression tests

New suite on real Postgres, following `assetGroupAuthorization.db.test.ts`. Real bundles, rules, associations, roles and `hasPermission`. Only the session wrapper, the connection and `resolveRmmAssetDeviceActions` are replaced; the last returns a recording adapter.

**Setup:** one tenant; clients A and B, each with a managed workstation and extension row; a restricted technician (`asset:read` and `asset:update`, bundle limited to client A); an unrestricted technician; a client-portal user.

| Case | Expected |
| --- | --- |
| Restricted, client B asset, all six actions | Refused as `Asset not found`, null or `[]`. Adapter never resolved or called; asset and extension rows unchanged. |
| Restricted, client A asset, all six actions | Succeed; adapter receives client A's device id |
| Unrestricted, client B asset | Succeeds, showing the bundle caused the denial |
| Random asset id | Same result as the client B asset for each action |
| `read` allowed, `update` narrowed by `same_team` | Vitals load; the other five are refused. Adding the team association allows them. |
| Client-portal user, own client's asset | Refused; no adapter call |
| `getAssetRmmDataForApi` and `refreshAssetRmmDataForApi`, client B asset | Refused without relying on the route gate |
| REST reboot, `read` allowed and `update` denied | 403; no adapter call |
| API key whose own bundle excludes client B | Refused; no adapter call |
| `getNinjaOneRemoteAccessUrl` | Client B asset refused; NinjaOne client never created |

**Failing-first proof:** commit the suite before the fix and record the run. The client B cases must fail because the adapter was called, while the client A cases pass. Then apply the fix and record the same suite passing.

**Also run:** the three unit suites above, `assetRmmActions.remoteControl.test.ts`, `readAuthorizationCoverage.contract.test.ts`, `coManagedSeatDevices.db.test.ts` (pins that seat refusals still say "denied"), and type checks for `packages/integrations`, `server` and `ee/server`.

**Limit:** provider calls are recorded, not sent to a real RMM. The tests prove the call is blocked, not provider behavior.

## 5. Decisions for human review

1. **`getNinjaOneRemoteAccessUrl` is closed in this change**, so the same capability does not stay reachable by a second path.
2. **Type discovery requires `update`** instead of the suggested `read`, as explained in section 2.
