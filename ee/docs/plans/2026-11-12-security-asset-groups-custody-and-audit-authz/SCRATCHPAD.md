# Scratchpad — Security: asset groups, custody, RMA and site-audit authorization

- Plan slug: `2026-11-12-security-asset-groups-custody-and-audit-authz`
- Created: `2026-11-12`
- Source: `source-findings.md` (verbatim copy of 16 cards / 17 findings; do not edit)

## What This Is

Working memory for the consolidated PR. Findings were written against earlier merge commits; main has moved
(read against main at `88c634d5b5`). Per-finding status below is a reading of the code, not a proof. NEVER close a
finding on this table alone: every feature marked `verifyFirst: true` must be re-confirmed by the implementer with a
test (green with the fix, red without it) or a pinned code-evidence refutation.

## Status of each finding on main (read-only review, 2026-11-12)

Legend: PRESENT = defect visible as described; MOVED = code relocated, defect shape changed; LIKELY FIXED = the
cited path now looks guarded, kept with `verifyFirst`.

| Feature | Finding | Status on main | Notes |
|---|---|---|---|
| F001 | assertAssetGroupAssetsUpdatable (442d790d) | PRESENT for REST; fixed for actions | `assetGroupAuthorization.ts:45-61` still checks only `isAssetClientReadAllowed` and returns for an empty list. Server actions no longer call it: they use `withAuthorizedAssetGroup`/`isAssetGroupOperationAllowed` (`:124-199`), which does check `isAssetClientActionAllowed(..., 'update')` at `:183`. The weak helpers (`lockAndAuthorizeAssetGroupClient`, `lockAndAuthorizeAssetGroupMembers`, `assertAssetGroupMemberUpdatableIfPresent`, `assertAssetGroupAssetsUpdatable`) are now only reached from `ApiAssetGroupController.ts`. Empty group create/update/delete/contact via REST still gates on read scope only. |
| F002 | getAssetTicketContactOptions (ba0d6f41) | PRESENT | `assetGroupActions.ts:448-460` unchanged: coarse `asset:read`, then `resolveAssetTicketContactOptions(knex, tenant, assetId)` with no record authorization and no transaction. Other callers of the resolver (`TicketService.ts:2687`, `shared/rmm/alerts/resolveContact.ts:76`) are server-side/workflow paths that already hold an authorized asset or system context; confirm, do not change their behavior without need. |
| F003 | setAssetGroupOwner (d69a3401) | LIKELY FIXED (action) | `assetGroupActions.ts:369-391` now wraps `setGroupOwner` in `withAuthorizedAssetGroup({action:'update', groupId})`, which authorizes group client + every current member for read and update before the write. REST owner path (`ApiAssetGroupController.addContact` role owner) uses `lockAndAuthorizeAssetGroupMembers` with a user lacking `apiKeyId` -> see F012/F014. |
| F004 | updateAssetGroup (8d2eacbf) | LIKELY FIXED (action) | `assetGroupActions.ts:273-295` same pattern. REST `update` uses `authorizeGroupForUpdate` -> `lockAndAuthorizeAssetGroupMembers` (member update check but no key narrowing, empty group falls to F001). The source fix and T015 require authorizing BOTH current and proposed members (a patch that adds or retargets assets) before any write, so the current member set alone does not suffice; confirm in `assetGroups.ts` `updateGroupRow` and the action/REST update paths that proposed members are authorized atomically with current ones. |
| F005 | addAssetsToGroup (7fe06db5) | LIKELY FIXED (action); PRESENT (REST) | Action now authorizes `groupId` + supplied `assetIds` via `isAssetGroupOperationAllowed` (members + supplied must be same client, readable and updatable; unknown ids denied). REST `addMembers` (`ApiAssetGroupController.ts:225-242`) authorizes only the supplied ids. Also check an asset already in another group: `addAssetsToGroupRows` throws `already_grouped`, so no cross-group move; confirm. |
| F006 | authorizeCustodyEpisode (fb8a4a0b) | LIKELY FIXED | `custody/writeAuthorization.ts` `authorizeCustodyEpisode(..., action = 'read')`; every write path in `custody/service.ts` passes `'update'` (`open` `:98`, `receive` `:131`, `recordEvent` `:172`, `update` `:212`, plus RMA wrappers in `writeAuthorization.ts`). Residual: the check runs on `user` that, for REST, lacks `apiKeyId` (F010). Add the read-allowed/update-denied test that proves custody tables + asset status unchanged. |
| F007 | deployReplacement (b6f3a377) | PRESENT | `rmaActions.ts:632-706` still only `requireInvPerm(user,'update')`; `loadRma` (`:108`) is tenant+id only; the writes to `assets` (`:650-661`) and `stock_units` (`:662-666`) have no `asset:update` coarse check and no record decision. Other stock-RMA writers that touch the linked asset: grep `rma.asset_id` and `unitPatch.asset_id` in this file (`resolveRepair` clears `asset_id` on the unit, `recordDeadUnitReturned`, `closeRma`) and route all through the same actor-aware loader. |
| F008 | openWarrantyClaimCore (564aa7b8) | LIKELY FIXED | `warrantySchemas.ts:40-61` `openWarrantyClaimSchema` has no `ticket_id`; `rmaWarrantyActions.ts:58` passes `ticketRecordAuthorizer`; core requires `options.authorizeTicket` and runs it inside the insert transaction (`warrantyTransitions.ts:210-218`), concealing denial as `ticket_not_found`. Ticket-aware variant is `openWarrantyClaimFromTicket` in `msp-composition` (`rmaTicketActions.ts:27-38`). NOT found on main: a cross-client asset/ticket rejection (the source fix asks for it unless explicitly supported). `NewWarrantyClaimDialog.tsx` still calls the generic action; confirm what it sends. |
| F009 | isAssetActionAllowed (6666bd9f) | PRESENT | `assetReadAuthorization.ts:210-233` and `:239-271` return `decision.allowed` only. `bundleProvider.ts:103-108` returns `scope.constraints` with `denied` false unless a template/client-visible guard fails. `ScopeConstraint` is `{field, operator, value}` (`kernel/contracts.ts:42`). No evaluator exists in `kernel/` (`grep constraints` shows only construction/intersection). Also `isAssetClientActionAllowed`/`isAssetClientReadAllowed` read `decision.allowed` only. Overlaps the sibling plan on read-policy projection; coordinate, the evaluator should live in `packages/authorization` and be consumed here. |
| F010 | authUser in ApiAssetCustodyController (a8748590) | PRESENT | `ApiAssetCustodyController.ts:65-75` still builds `{user_id,user_type,clientId,roles}` with no `apiKeyId`. `AssetService.ts:371-384` has its own inline mapper that does carry `apiKeyId: context.apiKeyId`, i.e. a third copy of the pattern (existing `// LEVERAGE: pattern api-user-to-asset-auth-user` marker). |
| F011 | guardedAsset (fe6a7dee) | PRESENT (guard) / PARTLY MITIGATED (service) | `ApiAssetCustodyController.ts:97-107` still calls `guardAssetRead` for `update` (`assetReadGuard.ts:64-71` -> `authorizeApiResourceRead`, read-only). The service now performs the update decision (F006), but with the key-less principal (F010), so a key-specific `asset:update` bundle is still missed. Fix the guard so the controller denies at the boundary with the action it performs. |
| F012 | authorizeExistingAssetsForUpdate (ab362762 #1) | PRESENT | `ApiAssetGroupController.ts:106-127` passes `context.user!` only; `context.apiKeyId` (set in `apiMiddleware.ts:262-270`) never reaches `resolveAuthorizationSubjectForUser`. `ApiAssetController.ts:103-116` is the correct pattern (`apiKeyId: context.apiKeyId`). Note `createAssetReadContext` (`assetReadAuthorization.ts:151-161`) takes the key only from `user.apiKeyId`. |
| F013 | addMembers (ab362762 #2) | PRESENT | `ApiAssetGroupController.ts:225-261` authorizes supplied ids only; `removeMember` uses `assertAssetGroupMemberUpdatableIfPresent` whose `if (!membership) return` (`assetGroupAuthorization.ts:98-99`) skips member authorization for an absent target but the response still returns `getGroupWithDetails`. Contact add/remove for a shared workspace (`:263-325`) check client only. All return full group details. |
| F014 | requireContext (ffcb952f) | PRESENT | `ApiAssetGroupController.requireContext` (`:72-85`) is coarse RBAC only; list/get (`:130-187`) call `listGroupsForClient`/`getGroupWithDetails` directly. Server actions already use `withAuthorizedAssetGroup`. |
| F015 | ApiAssetGroupController (c135bd86) | PRESENT | Same file; additionally `removeContact` pre-reads group kind and owner with the bare `knex` before authorization (`:300-313`): it can distinguish groups/owners without authz and returns a 400 for owner mismatch. List accepts any tenant-local `client_id` with no client-scope check. |
| F016 | requireAssetPermission in ApiAssetAuditController (ad318563) | PRESENT | `ApiAssetAuditController.ts:44-56` coarse RBAC only, and mutations check `update` but not `read`. `AssetAuditService.start` (`:79-116`) snapshots every asset matching client/location/status; `markItem` (`:126-200`) only checks the asset exists; `complete` (`:239-300`) writes `asset_history` + `last_audited_at` for every snapshot asset; `loadItems` (`:430-454`) returns name, tag, serial, location. Controller `serviceContext` passes no `apiKeyId`. |
| F020 | REST asset-group list/detail (8e0df237) | PRESENT | Free-form card moved here from the RMM/documentation plan. `ApiAssetGroupController.ts:98-110` (`list` -> `listGroupsForClient`) and `:141-155` (`getById` -> `getGroupWithDetails`) run after coarse `asset:read` only; list takes any tenant-local `client_id`. Expected RED in T019. Same change as F014/F015. |
| F021 | REST asset-group mutation variants (8e0df237) | LIKELY FIXED (most variants), `verifyFirst` | Mutations call `authorizeExistingAssetsForUpdate` / `authorizeGroupForUpdate` / `lockAndAuthorize*` (commits 5ea7965485, 460e670090, b3a68dda45). Still expected RED: empty-group update decision (F001), create-with-supplied-assets (F015), `removeContact` preliminary kind/owner reads before authorization (`~:300-313`), key narrowing (F022). T020 labels green-on-main vs red-on-main sub-cases. |
| F022 | REST asset-group API-key identity (8e0df237) | PRESENT | `context.user!` passed everywhere; `context.apiKeyId` (`apiMiddleware.ts:262-270`) never forwarded; `ApiAssetController.ts:112` and `AssetService.ts:371-381` do forward it. Verify `SafeApiUser` has no `apiKeyId`. Expected RED in T019(g), T020(1), T021. Implement through the shared mapper (F017), not a fourth copy. |

## Decisions

- (2026-11-12) Card 8e0df237 (REST asset-group record scope) was moved into this plan from the RMM/documentation integration plan because this plan already rewrites `ApiAssetGroupController.ts` and `assetGroupAuthorization.ts`; two plans must not edit the same controller. It stays one coherent PR: F020-F022 are satisfied by the same boundary change as F001, F012-F015, F019, and tests T019-T021 share fixtures with T005-T008, T016-T018. Live smoke (T021) is the only addition that needs a running server.

- (2026-11-12) One mechanism, not ten patches: (a) a fail-closed scope evaluator in `packages/authorization`
  that every asset decision helper must use (F009); (b) one `ApiContext -> AssetAuthUser` mapper that keeps
  `apiKeyId`/`clientId`/roles/user type (F017); (c) an action-aware REST asset guard that generalizes
  `assetReadGuard` (F018); (d) every group mutation and read, in actions and REST, goes through
  `withAuthorizedAssetGroup`/`isAssetGroupOperationAllowed` and the weak `lockAndAuthorize*` helpers are removed (F001, F012-F015).
- (2026-11-12) Card 8e0df237 says to reconfirm on current main before implementation, so F020, F021 and F022 are all `verifyFirst: true`; T019/T020/T021 are the reconfirmation step.
- (2026-11-12) Keep a feature for every finding including the ones that look fixed on main (marked `verifyFirst`).
  The implementer closes them with a regression test or recorded evidence; never by deletion.
- (2026-11-12) Denials on ID-based endpoints answer exactly like a missing record (404 / `not_found`) so the
  authorization check is not an existence oracle. Group operations deny a mixed-scope group as a whole.

## Discoveries / Constraints

- `isAssetClientActionAllowed` builds its own kernel restricted to client-scope templates (`same_client`,
  `client_portfolio`, `selected_clients`): relationship rules such as `same_team`/`assigned` are evaluated only against
  real asset records. An empty group therefore can only be checked at client level; that is correct once the update
  action is also evaluated (F001).
- `createAssetReadKernel` swallows bundle-rule resolution errors and returns `[]` rules (`assetReadAuthorization.ts:139-146`),
  i.e. fail-OPEN when the rules query throws. Mention to the implementer for F009: the evaluator work should decide
  whether that catch stays (log + deny) because it undermines the fail-closed goal.
- `withAuthorizedAssetGroup` denies by returning a `SCOPE_DENIED` sentinel, REST controllers throw
  `AssetGroupError('permission_denied')` -> 403. DECIDED: the REST surface maps every ID-addressed denial (read and mutation,
  mixed-scope or excluded group) to the same 404 as a missing group, consistent with the asset read guard; 403 only for missing
  coarse permission. Never include member ids in the message (current message lists denied
  asset ids in `assertAssetGroupAssetsUpdatable:79`).
- `assetGroupAuthorization.ts:79` leaks denied asset ids in the error message; fold into F001/F013 when removing
  the helpers.
- Sibling consolidated plans in this folder tree cover the REST asset API record authorization, API-key principal
  propagation and the asset-read policy projection. This plan owns the group/custody/audit/RMA surfaces and the shared
  mapper+guard; if a sibling lands the mapper or guard first, consume it rather than adding a second one.
- Likely test homes (existing): `server/src/test/integration/assetGroups.integration.test.ts`,
  `equipmentCustody.integration.test.ts`, `assetApiAuthorization.integration.test.ts`,
  `packages/assets/src/actions/__tests__/assetGroupActions.*.test.ts`,
  `packages/assets/src/lib/assetGroupAuthorization.realKernel.test.ts` (real kernel, good template),
  `packages/assets/src/lib/custody/service.authorization.test.ts`,
  `packages/authorization/src/kernel/providers/bundleProvider.assetAction.test.ts`.

## Commands / Runbooks

- Real-kernel read-vs-update bundle fixture: start from the shipped "Restricted Asset Operator" starter bundle
  (`packages/authorization/src/bundles/starterBundles.ts`, `selected_clients` for read, `same_team` for update).
- Find every remaining call site of the weak helpers: `grep -rnE "assertAssetGroupAssetsUpdatable|lockAndAuthorizeAssetGroup(Client|Members)|assertAssetGroupMemberUpdatableIfPresent" packages server`.
- Find API controllers that rebuild the principal by hand: `grep -rn "user_type: user.user_type" server/src/lib/api/controllers`.

## Links / References

- Standards: `docs/AI_coding_standards.md`
- Source PRs: 4011, 4023, 4063, 4098, 4172, 4173, 4182, 4185, 4200, 4207 (see PRD source-cards table)
- Key files: `packages/assets/src/lib/assetGroupAuthorization.ts`, `packages/assets/src/actions/assetGroupActions.ts`,
  `packages/assets/src/lib/assetGroups.ts`, `packages/assets/src/lib/custody/{service,writeAuthorization}.ts`,
  `packages/inventory/src/actions/rmaActions.ts`, `packages/inventory/src/lib/rma/warrantyTransitions.ts`,
  `packages/authorization/src/assetReadAuthorization.ts`, `server/src/lib/api/controllers/{ApiAssetGroupController,ApiAssetCustodyController,ApiAssetAuditController,assetReadGuard}.ts`,
  `server/src/lib/api/services/AssetAuditService.ts`, `shared/models/assetTicketContactModel.ts`.

## Open Questions

- RESOLVED: REST group surface answers 404 (identical to not-found) for every ID-addressed denial, reads and mutations, including a mixed-scope group the caller can partly see; 403 only for missing coarse permission.
- Is a cross-client warranty-claim ticket association ever a supported product flow? The source finding says reject unless explicitly supported; default is reject.
- Do site audits need per-audit ownership (only the starter sees/edits it) in addition to per-asset authorization? Out of scope unless product asks.

## Review fixes (coverage round)
- Added delegated-principal clause to T007 (F012); dual read+update cases to T014 (F016); new tests for proposed-member authorization (F004, batch asset-action guard) and REST owner/addMembers residual paths (F003, F005).
- Added T017 (REST create with supplied denied/unreadable/absent assets, F015/F012/F001) and T018 (denied asset ids absent from error messages and bodies on non-empty groups, F019/F013/F001); F019 removed from T005/T007 since those use empty groups or do not assert message content.
- Added F020-F022 and T019-T021 for card 8e0df237 (moved in); F019 now also supports F020-F022. Tests label sub-cases expected red on current main (list/detail scope, apiKeyId forwarding, removeContact preliminary kind/owner reads, empty-group update-denied, create with forbidden members) versus expected green (already-guarded mutations, coarse denial, tenant boundary).

## Draft implementation baseline

Reconfirmed at `ecd1fe7b1aa18183c29be6270870e53da6ee5051`.

- F003–F005 already use the whole-group update boundary in `packages/assets/src/actions/assetGroupActions.ts:289,337,385`. `packages/assets/src/lib/assetGroups.ts:448–458` accepts no membership or client retargeting on update. Creation and member addition are the supported paths for proposed members.
- F006 already applies update inside custody writes in `packages/assets/src/lib/custody/service.ts:113,126,159,200,309`. F011 is confirmed. The REST boundary did a read projection at `ApiAssetCustodyController.ts:123`. F010's missing-key claim is refuted at `:88`, where the key is already forwarded. The duplicate mapper and record-level delegation gap remain.
- F008 already strips generic browser ticket IDs and injects a transactional ticket authorizer in `rmaWarrantyActions.ts:69–83` and `warrantyTransitions.ts:236–245`. An explicit ticket overridden by custody was unchecked, and neither source was checked for client consistency.
- F009's rule-load concern is already addressed in `packages/authorization/src/bundles/narrowingProvider.ts:34–53` for the main asset kernel. Decision scopes are still ignored when evaluating asset records.
- F020 and F022 are confirmed in `ApiAssetGroupController.ts:148–150,185–187` and `:123,134,291,328`. For F021, create already authorizes supplied assets at `:163`. Update and delete already check existing members at `:208,226`. Client write scope, complete member scope, key/delegation, and the preliminary reads at `:309–320` still need repair.

## Draft implementation evidence

| Features | Implementation and coverage |
| --- | --- |
| F009, F017, F018 | The kernel evaluates asset constraints before an allow decision, including its read prerequisite for mutations. The SQL list path applies client and asset ID predicates before counting. The client-level helper uses the existing fail-closed bundle loader. The transport mapper retains verified role, client, portfolio and key data. Delegated requests evaluate each party independently, with key-specific rules evaluated for the key owner. T001–T004 cover these paths. |
| F001, F003–F005, F012–F015, F019–F022 | Actions and REST share the client and all-member boundary. The group row lock covers membership resolution, authorization, writes and action event snapshots. REST reads hold a shared group lock until the response data is loaded, so a concurrent membership writer cannot change the response set. All missing and record-denied group operations return identical 404 bodies. A PUT or action update can add supplied members alongside metadata changes, and authorizes both sets before changing either. Client retargeting remains outside the update payload. T005–T008 and T015–T020 cover rights, whole-group visibility, concurrent membership, concealment and state preservation. |
| F002 | The browser action loads and authorizes the asset in its transaction before resolving contacts. A shared workspace requires whole-group read scope and a pinned membership. T009 compares denied and missing results, with a positive control for the trusted model caller. |
| F006, F010, F011 | REST writes use the update projection gate and pass the mapped principal to the existing transactional checks. T010 verifies custody rows, events, document associations, asset state and published events across denied actions. T011 verifies that a read-only key receives 404 even when no custody episode exists. |
| F007 | Stock replacement deployment checks coarse update before loading the RMA and checks the linked asset inside the transaction. Repair, dead-unit return and close reuse the actor-aware loader. T012 compares the asset row, both stock units, movement ledger and RMA before and after each denial. |
| F008 | Both explicit and custody-derived tickets must belong to the asset's client and pass ticket read authorization in the insertion transaction. The response reload uses that same transaction. T013 covers concealed denials, the generic action's ticket schema, the custody-derived link and a successful authorized readback. |
| F016 | Audit mutations require both coarse permissions. The service scopes snapshots, validates marked items, locks and reauthorizes affected assets before completion, and filters whole audit results before pagination and counts. The explicit web add-asset action may add an authorized asset, while ordinary marking requires a snapshot row. T014 covers restricted starting counts, read-only and update-only permissions, older snapshot completion, visible reads and rollback. |

### Verification

- The T001 real-kernel suite rejected six deliberately restored baseline kernel cases with the expected allow-versus-deny assertion. Its current-source counterpart passed.
- With baseline custody, audit and group controllers and services substituted only in the test runner, T004/T011 returned 409 for the hidden custody event, T014 admitted a write-only auditor, and T005/T007/T008/T015–T020 exposed a mixed-scope group in the list. All three cases passed with the draft code.
- The main server integration and unit run passed 214 tests across 13 suites, including equipment custody, asset authorization and asset group schema, record projection, the action-aware guard and audit controller and service behavior. Follow-up REST and projection checks passed 55 tests across six suites after the proposed-member update change.
- The PostgreSQL workspace DB run passed 59 tests across six suites, including group authorization and lock contention, stock deployment, warranty transitions and permissions, RMA reads and API-key read guards. The package suites passed 147 asset tests, 378 authorization tests, 25 inventory tests and two ticket composition tests.
- Authorization, assets and inventory package builds passed. The server no-emit typecheck passed with a 12 GiB Node heap. The application server stayed in its existing state. A Next.js server build and the live HTTP smoke were deferred to the server-enabled review.
- All five board files are in the repository copy. `source-findings.md` matches the board copy byte for byte.

### Live smoke handoff

T021 is implemented in `server/scripts/asset-group-rest-smoke.mjs`. The script passed `node --check`. A fixture-only rehearsal ran the seed and teardown SQL against the disposable database and verified zero residual rows. Live execution is pending because the draft step keeps the application server stopped. Use the Seattle DEV server once it is ready.

```sh
ASSET_GROUP_SMOKE_URL="http://$(tailscale ip -4):3000" \
DB_NAME_SERVER=server DB_USER_ADMIN=postgres \
DB_PASSWORD_ADMIN="$(cat secrets/postgres_password)" \
node server/scripts/asset-group-rest-smoke.mjs
```

The smoke creates a run-marked tenant and two keys for one owner, exercises real REST authentication and all group mutation routes, and verifies that every fixture table has zero rows for the run tenant after cleanup. Review the scope evaluator and SQL predicates first, then key and delegation composition, the group transaction and event boundaries, and audit completion's locked authorization pass.

## Review repair

- **F009 relationship constraints.** Asset SQL reads the owner from the earliest user association, with entity ID as the tie-breaker. Assignee and team constraints compare exact sets, including an empty set. Scalar and set `eq` and `in` use the same candidate semantics as the record evaluator. The PostgreSQL route regression compares list IDs, pagination totals and detail status for all three relationship fields.
- **T014 audit pagination.** List scans at most 100 audits or 500 item links per query, keeps the full timestamp precision in its audit cursor, and deduplicates asset IDs within each item batch. Only the requested visible page is retained. The total counts every visible audit, including when a restricted asset appears in a later item batch. The PostgreSQL regression uses 405 audits with repeated assets and checks the page, total and authorization query bindings.
- **T014 mobile registration.** Ordinary scan and manual requests require a snapshot row. An explicit `register` request can add an asset created during the audit if it falls within the audit's current client, location and status scope and passes the update authorization check. It counts as present. Mobile shows an informational message for a known device outside the snapshot. Adding an existing unexpected device uses the explicit web add action. Historical unexpected items still appear in the mobile audit. Route tests cover the accepted registration, missing snapshot row, older and cross-client assets, and key-scoped update denial.

T021 remains pending for a server-enabled review. The workspace was serving the original production build when checked. The review repair stopped the server service through the workspace wrapper and verified that it exited.

### Review verification

- All three new PostgreSQL route regressions reproduced against the earlier draft. Its owner-scoped list was empty, its audit list sent one unbounded association query, and its registration returned 404. The repaired integration run passed 44 tests, including the existing owner and relationship-template parity cases.
- The focused server suites passed 73 tests. The authorization package passed 379 tests, and the affected assets package suites passed 191. The authorization and assets package builds and server typecheck passed.
- Mobile typecheck, lint and all 2,467 mobile tests passed. The audit screen tests cover both the outside-snapshot message and the explicit registration request.

## T011 custody REST coverage repair

The regression in `server/src/test/integration/assetApiAuthorization.integration.test.ts`
runs the custody matrix with both `selected_clients` and `same_team` update rules. In the
team case, both assets belong to one client. The two keys share a broadly authorized
owner who is a member of the team associated with only the allowed asset. The
published update rule applies to the restricted key. Both assets remain readable.

Both POST routes return 201 within scope and 404 outside it. The same owner's unrestricted
key opens and closes custody on the out-of-team asset. The test checks the persisted
episode and its received and returned events. It also checks coarse-permission 403 and
compares each denied POST with the corresponding missing-asset 404, including event POSTs
before and after the unrestricted key opens the episode. The envelope comparison normalizes
the per-response timestamp. Each denied request has its own ordered, tenant-scoped database
snapshots before and after the call. They cover asset rows and status, episodes, events,
document associations, asset history, related RMA tables and key usage timestamps. The
suite rolls back fixture transactions after each case.

### Verification of this repair

Run the PostgreSQL commands from `server/`. The suite migrates a disposable database.
Use local secret file paths and leave the application server stopped.

```sh
export APP_ENV=test DB_HOST=127.0.0.1 DB_PORT=5432 TEST_DB_PORT=5432
export TEST_DB_NAME=asset_authz_t011_repair DB_NAME_SERVER=asset_authz_t011_repair
export DB_PASSWORD_ADMIN="$PWD/../secrets/postgres_password"
export DB_PASSWORD_SERVER="$PWD/../secrets/db_password_server"

../node_modules/.bin/vitest run --coverage.enabled=false --maxWorkers=1 \
  src/test/integration/assetApiAuthorization.integration.test.ts -t 'T004/T011.*same_team'
../node_modules/.bin/vitest run --coverage.enabled=false --maxWorkers=1 \
  src/test/integration/assetApiAuthorization.integration.test.ts
../node_modules/.bin/vitest run --coverage.enabled=false --maxWorkers=1 \
  src/test/integration/equipmentCustody.integration.test.ts \
  src/test/integration/custodyDocumentAuthorization.integration.test.ts \
  src/test/integration/assetCustodyHistory.integration.test.ts \
  src/test/integration/assetApiAuthorization.review.integration.test.ts \
  src/test/integration/assetGroups.integration.test.ts
```

The focused case passed. The full asset API authorization suite passed all 14 cases,
including both custody scopes. The five related PostgreSQL suites passed 83 tests.
The first focused run compared raw response bodies and identified
the generated timestamp difference. The final assertion compares the entire envelope
after normalizing that field. The negative control ran the focused command against a
temporary `assetApiAuthorization.t011-negative.integration.test.ts` with the
`same_team` key assignment omitted. It failed at `denied open: expected 201 to be 404`.
The temporary file was removed before the full-suite run.

The relevant server unit suites passed 90 tests.

```sh
cd server
SKIP_DB_TESTS=1 ../node_modules/.bin/vitest run \
  src/test/unit/api/apiAssetCustodyController.test.ts \
  src/test/unit/api/apiAssetCustodyRedaction.test.ts \
  src/test/unit/api/assetGroupSummaryAuthorization.test.ts \
  src/test/unit/api/apiAssetAuditController.test.ts \
  src/test/unit/api/assetAuditService.test.ts \
  src/test/unit/authorization/assetReadAuthorization.batch.test.ts \
  --coverage.enabled=false --maxWorkers=1
```

The authorization package passed 379 tests and the selected assets suites passed 103.
Both package builds passed. Server typecheck and a supplemental no-emit typecheck
including the integration test passed. The supplemental TypeScript config extended
`server/tsconfig.json` and included `next-env.d.ts`, `src/types/**/*.d.ts` and the
modified integration test. Targeted ESLint reported zero errors and 34 warnings, the
same warning count as the starting revision. The smoke script syntax check passed.

```sh
npm -w @alga-psa/authorization test
npm -w @alga-psa/assets test -- src/lib/custody src/lib/assetReadAuthorization \
  src/lib/assetActionAuthorization src/lib/assetGroupAuthorization \
  src/actions/__tests__/assetGroupActions.sameTeam.authorization.test.ts
npm -w @alga-psa/authorization run build
npm -w @alga-psa/assets run build
NODE_OPTIONS=--max-old-space-size=12288 npm -w server run typecheck
NODE_OPTIONS=--max-old-space-size=8192 ./node_modules/.bin/tsc -p /tmp/t011-tsconfig.json
./node_modules/.bin/eslint server/src/test/integration/assetApiAuthorization.integration.test.ts
git show a99d60bc3f1c3e8c63cf7bc64073a165a58a9525:server/src/test/integration/assetApiAuthorization.integration.test.ts |
  ./node_modules/.bin/eslint --stdin --stdin-filename server/src/test/integration/assetApiAuthorization.integration.test.ts
node --check server/scripts/asset-group-rest-smoke.mjs
git diff --check
```

The repeated negative control also verified cleanup after an assertion failure.
The following query returned `0|0|0|0|0|0`. The isolated test database was then
dropped and its absence verified.

```sh
PGPASSWORD="$(cat secrets/postgres_password)" psql -X -h 127.0.0.1 -U postgres \
  -d asset_authz_t011_repair -At -v ON_ERROR_STOP=1 -c "
  SELECT
    (SELECT count(*) FROM tenants WHERE email ~ '^[0-9a-f-]{36}@example[.]test$'),
    (SELECT count(*) FROM users WHERE username LIKE 'asset-authz-%'),
    (SELECT count(*) FROM assets WHERE name IN ('Custody allowed','Custody read-only')),
    (SELECT count(*) FROM asset_custody),
    (SELECT count(*) FROM asset_custody_events),
    (SELECT count(*) FROM api_keys);"
PGPASSWORD="$(cat secrets/postgres_password)" dropdb --host=127.0.0.1 \
  --username=postgres --if-exists asset_authz_t011_repair
PGPASSWORD="$(cat secrets/postgres_password)" psql -X -h 127.0.0.1 -U postgres \
  -d postgres -Atc "select count(*) from pg_database where datname = 'asset_authz_t011_repair';"
```

The AssemblyScript build completed. The Enterprise webpack worker exhausted its
12 GiB Node heap and exited with SIGABRT during compilation.

```sh
NEXT_DIST_DIR=.next-t011-repair NEXT_BUILD_CPUS=2 NODE_OPTIONS=--max-old-space-size=12288 \
  NEXT_TELEMETRY_DISABLED=1 npm run build:ee
```

The first Enterprise Turbopack build hit `EACCES` while traversing the tenant
secrets directory from `conversionWorker.ts`. The retry used an empty secrets
directory visible only inside a private mount namespace.

```sh
NEXT_DIST_DIR=.next-t011-turbo NEXT_BUILD_CPUS=2 NODE_OPTIONS=--max-old-space-size=18432 \
  NEXT_TELEMETRY_DISABLED=1 EDITION=ee NEXT_PUBLIC_EDITION=enterprise \
  npm -w server run build:enterprise:turbo

t011_empty_secrets=$(mktemp -d /tmp/t011-empty-secrets.XXXXXX)
sudo unshare --mount --propagation private bash -c '
  set -e
  mount --bind "$1" /home/alga/alga-psa/secrets
  cd /home/alga/alga-psa
  exec runuser -u alga -- env NEXT_DIST_DIR=.next-t011-isolated NEXT_BUILD_CPUS=2 \
    NODE_OPTIONS=--max-old-space-size=18432 NEXT_TELEMETRY_DISABLED=1 \
    EDITION=ee NEXT_PUBLIC_EDITION=enterprise npm -w server run build:enterprise:turbo
' _ "$t011_empty_secrets"
```

The isolated retry passed the directory traversal and reached compilation.
It was stopped with SIGTERM when the 31 GiB workspace had used all its swap
and available memory fell to 1,747,180 KiB. npm reported exit 143. The full
Enterprise application build remains unverified.

### Prepare Human Review

The guide and T021 run at `a99d60bc3f1c3e8c63cf7bc64073a165a58a9525` are historical
evidence. For the new head of PR #5138, start with the T011 same-client test and its
missing-record parity assertions.

1. Publish a repeatable HTML review guide pinned to the repaired revision. Map every
   source finding, including consolidated asset-group REST findings F020–F022, to
   observed behavioral evidence or pinned code that refutes it. Show allowed and
   denied paths and state after denial. In the web and mobile audit workflows, show
   start, mark and complete with full access. Capture the restricted snapshot, visible
   counts and state after a denied mark or completion.
2. Resume the workspace user timer with `systemctl --user start alga-workspace-source.timer`
   when the review is ready for a live server. Run the workspace source sync and verify
   the serving revision with `~/.local/bin/alga-workspace-source check` and the Tailscale
   readiness endpoint before running `server/scripts/asset-group-rest-smoke.mjs`.
3. Capture live HTTP successes, invalid-key 401, filtered group lists and their visible
   counts, equivalent missing and denied 404s and unchanged state after forbidden
   mutations. Include the returned list length in the evidence.
4. Capture zero residual run-marked fixtures after a successful smoke and after an induced
   mid-run failure following fixture creation. The smoke's final residual-row assertion
   runs in its cleanup path. Record the induced failure and a separate residual-row query
   for that run's tenant in the guide.

The application server and source timer are stopped at the end of this repair.
Workspace reconciliation and independent source-repair requests briefly started the
baseline server during the assignment. It was stopped again with
`alga-workspace-stack stop server`. The tests ran through in-process handlers.

## REST review repair for PR #5138

The database-backed REST suite in
`server/src/test/integration/assetApiAuthorization.integration.test.ts` exercises
shared-workspace user contact addition and removal as separate cases (T007, T008,
T018, T020). The client is in scope for both actions. Both current members are
readable, and only one is updatable by the narrowed key. The removal starts with
an existing user contact, and the addition uses a different valid contact.

The proposed-member case (T007, T016, T018, T020) starts with a readable and
writable bundle under the allowed client. The same narrowed key updates it and
sets its owner before the member request. Both proposed members exist under
that client, are ungrouped and readable, and only one is updatable. The fixtures
use a published `same_team` update rule on one key and a second, unrestricted key
for the same owner. Authenticated asset GET and PUT preflight the record scope.

Each narrowed request returns a raw body identical to the corresponding
missing-group 404. The tests search the entire body for fixture IDs and metadata.
Fresh ordered snapshots cover groups, memberships, contacts and owners,
locations, assets, assignments, associations and history. The unrestricted key
succeeds on the identical requests, and the tests query the persisted changes.
The excluded-client and bundle-owner cases and the T011 custody repair remain
in the suite. The repair requires no production code change.

### Verification

Use the T011 PostgreSQL command prefix with a fresh disposable database and the
following filters for the three independent runs.

```sh
../node_modules/.bin/vitest run --coverage.enabled=false --maxWorkers=1 \
  src/test/integration/assetApiAuthorization.integration.test.ts -t 'user contact add'
../node_modules/.bin/vitest run --coverage.enabled=false --maxWorkers=1 \
  src/test/integration/assetApiAuthorization.integration.test.ts -t 'user contact remove'
../node_modules/.bin/vitest run --coverage.enabled=false --maxWorkers=1 \
  src/test/integration/assetApiAuthorization.integration.test.ts -t 'update-denied proposed member'
```

Each focused run passed one case. Three controls ran independently in a
temporary test copy. After the normal preflight, each control associated only
the previously denied asset with the key owner's team and sent the same
narrowed request. Each control reached the mutation status assertion and failed
with `expected 200 to be 404`. The temporary test copy was removed. Direct
PostgreSQL queries after the focused runs and after the last deliberate failure
counted 1,524 applied migrations and zero rows in each of 18 inspected fixture
tables. The queries included tenants, clients, users, roles, keys, bundles and
assignments, groups, members, group contacts, contacts, locations, assets,
asset assignments and associations, history, custody episodes and events.

The five related PostgreSQL integration suites from the T011 verification
passed 83 tests, including 28 in the asset API review suite and five in the
asset-group schema suite. The asset-group authorization DB suite passed 13
tests on a separate clone of the migrated test database. The related server
unit selection passed 110 tests across eight files. The authorization package
passed 379 tests and the affected assets package selection passed 103.

The authorization and assets package builds passed. Server no-emit typecheck
and a supplemental no-emit typecheck including both asset API authorization
integration files passed. Scoped ESLint reported zero errors and 34 warnings,
matching the starting revision. All five repository plan files remain tracked.

The complete asset API authorization suite passed all 17 cases, including the
prior 14 and both T011 custody scopes. Direct PostgreSQL inspection after the
full run again found zero rows in all 18 fixture tables. The four disposable
databases were dropped, and `pg_database` returned zero matching rows.

The server container was running at intake. The user-scoped reconciliation
timer restarted it after the first stop. The timer and its running service were
stopped, then the server was stopped again through `alga-workspace-stack`.
The board's service recovery later restarted the server at the starting revision.
The server was stopped after each restart, and the workflow fact requests that the XO suspend
automatic recovery until Prepare Human Review. The test runs used in-process
handlers. T021 for this revision belongs to Prepare Human Review.

The offline Enterprise build exited 0. Webpack compilation completed in
21.8 minutes, all 78 static pages generated, and build tracing completed.
The prior heap failure did not recur with a 14 GiB Node heap. Next.js skipped
its built-in type validation per project configuration. The separate server
and test-inclusive checks above passed.

```sh
NEXT_DIST_DIR=.next-asset-group-review-repair NEXT_BUILD_CPUS=2 \
  NODE_OPTIONS=--max-old-space-size=14336 NEXT_TELEMETRY_DISABLED=1 npm run build:ee
```

## Delegated owners, existing group members and audit permissions

- **T007** in `server/src/test/integration/authorization/assetGroupAuthorization.db.test.ts` checks replacement and removal of an existing owner on a two-member bundle. Both coarse permission sets are present and the effective user is independently authorized. A published client policy on the delegating principal alone makes each operation return the corresponding missing-group 404 body. Each call has a fresh, ordered snapshot of group, membership, contacts, assets, assignments, locations and history. Removing the policy with delegation still active allows replacement and removal. The test restores the original owner before the successful removal and checks both member assignees and active assignment rows.
- **T006** in the same suite checks an in-team, ungrouped candidate and a kind-only change from bundle to shared workspace against a readable mixed-team group. The exact generic authorization error, full database snapshot and event spy count are checked independently after each denial. Associating the existing restricted member with the actor's team allows both identical requests. The new membership and changed kind are read back from PostgreSQL.
- **T014** in `server/src/test/integration/assetApiAuthorization.integration.test.ts` checks the coarse read-only and update-only matrix through authenticated in-process routes. Each rejected request compares its full error envelope and ordered audit, item, asset and history rows. The read-only list and detail return the expected audit, counts, pagination and item metadata. The narrowed snapshot, out-of-snapshot mark, record-level denials and completion state checks remain. The fully authorized caller marks an item, completes the audit and persists audit and asset results.

### PostgreSQL verification

Run from `server/` with fresh database names on the local test instance. The
workspace DB configuration migrates the group suite's database before the
file runs. The API suite migrates its own database and rolls back per-case
transaction fixtures. Drop these isolated databases on exit, including after
a failed assertion. Choose a fresh prefix if the names already exist.

```sh
export APP_ENV=test DB_HOST=127.0.0.1 DB_PORT=5432 TEST_DB_PORT=5432
export DB_USER_ADMIN=postgres DB_USER_SERVER=app_user
export DB_PASSWORD_ADMIN="$(cat ../secrets/postgres_password)"
export DB_PASSWORD_SERVER="$(cat ../secrets/db_password_server)"
unset SKIP_DB_TESTS
group=src/test/integration/authorization/assetGroupAuthorization.db.test.ts
api=src/test/integration/assetApiAuthorization.integration.test.ts

cleanup() {
  PGPASSWORD="$DB_PASSWORD_ADMIN" dropdb -h "$DB_HOST" -U "$DB_USER_ADMIN" --if-exists asset_review_repairs_group_test
  PGPASSWORD="$DB_PASSWORD_ADMIN" dropdb -h "$DB_HOST" -U "$DB_USER_ADMIN" --if-exists asset_review_repairs_audit_test
}
trap cleanup EXIT

run_db() {
  local db_name=$1
  shift
  TEST_DB_NAME="$db_name" DB_NAME_SERVER="$db_name" \
    ../node_modules/.bin/vitest run --coverage.enabled=false --maxWorkers=1 "$@"
}

REQUIRE_DB=1 run_db asset_review_repairs_group_test --config vitest.workspace-db.config.ts "$group" -t T006
REQUIRE_DB=1 run_db asset_review_repairs_group_test --config vitest.workspace-db.config.ts "$group" -t 'T007 applies the delegating'
run_db asset_review_repairs_audit_test "$api" -t 'T014 filters audit snapshots'
REQUIRE_DB=1 run_db asset_review_repairs_group_test --config vitest.workspace-db.config.ts "$group"
run_db asset_review_repairs_audit_test "$api"
```

Each focused invocation ran and passed one selected test. The full group and
API authorization suites passed 13 and 17 tests. The five related PostgreSQL
suites in the T011 command above passed 83 tests. The workspace DB selection
below passed 46 more tests.

```sh
REQUIRE_DB=1 run_db asset_review_repairs_inventory_test --config vitest.workspace-db.config.ts \
  ../packages/inventory/src/actions/rmaActions.stockUnit.db.test.ts \
  ../packages/inventory/src/actions/rmaWarrantyActions.db.test.ts \
  ../packages/inventory/src/actions/rmaWarrantyPermissions.db.test.ts \
  ../packages/inventory/src/actions/rmaActions.getRmaCase.db.test.ts \
  src/test/unit/api/assetReadGuardApiKey.db.test.ts
```

The six server unit files in the T011 command passed 90 tests. The additional
`assetAuditOpenApi`, `assetActionReadRoutes`, `assetReadGuardRoutes` and
`assetGroupsUi.contract` unit suites passed 66. The authorization package
passed 379 tests and the affected assets package selection passed 103.

Temporary test copies confirmed that granting team scope to the existing
member makes the kind-change denial assertion fail, removing only the
delegating principal assignment makes the owner-replacement denial assertion
fail, and granting read to the update-only auditor makes start return 201.
The copies and their disposable databases were removed after the controls.

Both repaired suites ran against databases with 1,524 applied migrations.
The API database had zero rows in all 16 inspected fixture tables after the
full run. The failed audit control also left zero tenants, assets, audits,
items, history or keys. The group suite uses a committed tenant so independent
connections can exercise row locks. Dropping its disposable database removes
that tenant and its fixture rows. After dropping the group, audit, regression
and control databases, the count in `pg_database` for `asset_review_repairs_%`
was zero.

### Static checks and offline build

Scoped ESLint reported zero errors and 36 warnings. The same 36 warnings
appeared when linting both files at the starting revision. The supplemental
no-emit check extends `server/tsconfig.json` with an empty exclude list and
includes `server/next-env.d.ts`, `server/src/types/**/*.d.ts` and the two
modified integration files. Both it and the server no-emit check passed.
The authorization and assets package builds and the smoke script syntax
check also passed.

```sh
./node_modules/.bin/eslint \
  server/src/test/integration/authorization/assetGroupAuthorization.db.test.ts \
  server/src/test/integration/assetApiAuthorization.integration.test.ts
NODE_OPTIONS=--max-old-space-size=8192 ./node_modules/.bin/tsc -p /tmp/asset-review-repairs/tsconfig.json
NODE_OPTIONS=--max-old-space-size=12288 npm -w server run typecheck
npm -w @alga-psa/authorization run build
npm -w @alga-psa/assets run build
node --check server/scripts/asset-group-rest-smoke.mjs
NEXT_DIST_DIR=.next-asset-group-review-repair NEXT_BUILD_CPUS=2 \
  NODE_OPTIONS=--max-old-space-size=14336 NEXT_TELEMETRY_DISABLED=1 npm run build:ee
```

The offline Enterprise build exited 0. Webpack compiled in 21.5 minutes,
generated all 78 static pages and finished tracing. Next.js skipped built-in
type validation per repository configuration. The separate no-emit checks
above passed.

The server was active at intake. The user reconciliation timer and service
were stopped, and the server was stopped through the workspace wrapper.
Board recovery restarted it twice during this run, and it was stopped again
each time. All tests used in-process handlers. Live T021 for this revision
belongs to Prepare Human Review.

## T007 delegated removal of an existing workspace member

T007 seeds a shared workspace with a same-team member and uses the published
client and team policies to check that the effective user can update the whole
workspace, including the removal target. Both delegated actors have the
required coarse permissions. The delegating principal's published
`selected_clients` policy excludes the workspace client. The API-key policy
runs later, and the denied addition still targets a separate, ungrouped asset
in the empty-workspace scenario.

The in-process member DELETE returns the same serialized 404 response as a
DELETE for a nonexistent group, with the generic `NOT_FOUND` envelope.
Fresh `snapshotGroupState()` results match across the denial. They cover
groups, members, group contacts, contacts, assignments, assets, locations and
history. PostgreSQL confirms the membership still exists. Lifting only the
principal's policy allows the identical delegated DELETE to return 200 and
remove the membership. The existing delegated owner and API-key checks
still run. This repair changes test coverage only.

The focused PostgreSQL T007 test passed. The complete group and asset API
authorization suites passed 13 and 17 tests against 1,524 applied migrations
in each database, using the Vitest commands above with fresh disposable
database names. A temporary copy that lifted only the principal policy before
the denied DELETE failed at the expected-404 assertion with HTTP 200.

A second temporary run forced an assertion failure while the principal policy
was still assigned. PostgreSQL found zero temporary policy assignments after
the successful and failing runs. The API suite left zero tenant, asset,
membership, key and history rows in its disposable database. The temporary
test file and all repair databases were removed. A final catalog query found
zero repair databases.

Scoped ESLint reported zero errors and 36 baseline warnings across the two
authorization integration files. The server no-emit check and the supplemental
no-emit check that includes both integration files passed. The authorization
and assets package builds passed.

The initial setup runs needed an inventory-fixture-safe database name and a
Next.js output directory inside the workspace. Verification used database
names with a `test` segment and the following build command.

```sh
NEXT_DIST_DIR=.next-asset-group-t007-removal NEXT_BUILD_CPUS=2 \
  NODE_OPTIONS=--max-old-space-size=14336 NEXT_TELEMETRY_DISABLED=1 npm run build:ee
```

The offline Enterprise build exited 0. Webpack compiled in 20.9 minutes,
generated 78 of 78 static pages and completed build tracing. Next.js emitted
its middleware deprecation warning and skipped its built-in type validation.
Both separate no-emit checks passed.

The app was stopped at intake and source reconciliation was suspended.
Independent recovery started the server three times during verification. It was
stopped through `alga-workspace-stack` each time. The repair evidence uses
in-process controllers and offline builds.

Prepare Human Review owns the guide and live T021 replay. Republish the guide
with this workspace login command in place of plaintext sign-in credentials.

```sh
node ~/.alga-xo/scripts/ensure-test-login.mjs ~/alga-psa
```

Inspect the rendered guide and every downloadable evidence file for
credentials, confirm the walkthrough can be repeated, and run live T021
against the published repair revision. Include fixture cleanup evidence
after success and an induced failure.

## Captain repair for PR #5138

GitHub reported a conflict at `151cd5b97e`. The branch merged
`origin/main` at `9a41f92d3b`. The merged projection calls the quote
authorizer with its coarse permission callback. The asset path still uses the
transaction's asset context, joint subject and update decision before projecting
the authorized read response.

The contact-group relationship template and ticket target column came from
main. The asset service still authorizes the ticket target inside the write
transaction and retains the caller's verified key. The merged RMA list, detail
and dead-units report use `readRmaCases` for client and linked-asset visibility.
Stock transitions that write the linked asset still use the action-aware loader.

The client lookup suite now expects the record kernel to deny the excluded
client and checks both client lookups. The asset tenant-scoping contract permits
carrying resolved portfolio IDs and forbids portfolio table reads or portfolio
service calls in asset authorization. The read coverage contract no longer pins
contact options or the customer charge action. Contact options go through
asset and shared-workspace authorization. The charge action checks the shared
RMA read scope against the locked case before updating its status and using its
client for invoicing.

An out-of-snapshot mobile scan offers **Add as unexpected**. The confirmation
sends the existing explicit `unexpected` result. The service authorizes audit
visibility and the device's read and update access inside the transaction. An
ordinary scan cannot add a row. Expected-device marking, new in-scope
registration and the web add action retain their existing behavior.

The cancel and unmark cases from #4712 run through in-process REST handlers and
the real kernel against migrated PostgreSQL. They compare record denials with
missing responses and compare whole audit, item, asset and history rows before
and after each refusal. The authorized controls verify the persisted terminal
status or reset mark and the resulting counts. The out-of-snapshot test compares
the same database rows after refusals and verifies the explicit mark and
registration in the database.

### Verification

- All three repaired CI suites passed in a focused 19-suite server run (231
  tests). The post-merge follow-up on quote and asset authorization passed 112
  tests, including the relationship templates and principal mapper.
- The mobile audit screen and API suites passed 19 tests. The final mobile
  typecheck and scoped lint passed.
- The asset API and asset-group suites passed 19 and 13 tests on migrated
  PostgreSQL, including T006, T007, T011 and T014. Five custody and group
  regression suites passed 83 tests. Seven inventory, warranty and key-guard
  suites passed 102 tests. The charge regression uses a published client-scope
  bundle against a real stock case.
- Authorization and assets package builds, server typecheck, the supplemental
  test-inclusive typecheck, scoped ESLint and `git diff --check origin/main`
  passed. ESLint reported existing warnings and zero errors. The PR carries no
  migration.
- Run the offline Enterprise build with `NEXT_BUILD_CPUS=2`,
  `NODE_OPTIONS=--max-old-space-size=14336` and a dedicated `NEXT_DIST_DIR`.
  The workflow dossier records the build result and the external CI state at
  the published head.
- All disposable databases and both schema templates created for this run
  were dropped. The catalog returned zero matching databases. Review
  fixtures were kept on their original database.
- The app was active at intake and was stopped through the workspace wrapper.
  A queued reconciliation began building an image and was stopped before
  it could start the app. Source reconciliation and board app recovery
  remain suspended for the offline step.

The workspace transfer preflight, service-period reader inventory and designer
translation failures also reproduce in main CI run `53114823913`. They are
tracked separately in #5305 and #5306.

### Prepare Human Review

Review the merged projection, the separate mobile confirmation, and the
restricted cancel and unmark controls first. Run current-revision live T021 and
review the mobile confirmation and web audit flows during Prepare Human Review.
The Draft Implementation evidence comes from in-process tests and offline builds.
