# Scratchpad — Authorize every asset server-action mutation (asset-actions-mutation-authz)

- Plan slug: `security-asset-actions-mutation-authz`
- Created: `2026-11-12`

## What This Is

Working memory for the implementation. Append and curate. Source findings are in `source-findings.md` (verbatim, do not edit).

## Re-verification on current main (2026-11-12, commit 88c634d5b5)

Findings were written against earlier merge commits. Status of each, read-only:

| Feature | Finding | Status on main | Notes |
|---|---|---|---|
| F001 | updateAssetRecord client reassignment | STILL PRESENT | Hook only checks stored asset (`updateAsset` authorize hook, assetActions.ts ~1736-1741); `client_id` flows to `baseUpdateData` (~1565-1583); group removal/assignee clearing follow. No projected-record decision. |
| F002 | asset-numbering admin actions | STILL PRESENT | assetNumberingActions.ts 147-221 gate only on `settings:read/update` (client-capable); no principal-type check. Existing building blocks: `isMspPrincipalUserType` (@alga-psa/types), `hasMspPermission(user,'system_settings',...)` in packages/clients. |
| F003 | createMinimalAssetForLabelIntake / completeScannedAssetReservation | STILL PRESENT | Coarse `asset:create` only; `createAssetInTransaction` trusts caller. Also reserve/preview/release/find reservation branch have no client scoping (F021). |
| F004 | assignAssetContact | STILL PRESENT | `loadReadableAssetById` (read decision) then `setAssetAssignee`. |
| F005 | createAsset | STILL PRESENT | Coarse `asset:create` then `createAssetRecord`; REST (`ApiAssetController.create`, ~195) authorizes `{clientId}` first. |
| F006 | updateAsset | STILL PRESENT | `createAuthorizedAssetContextForUser(..., 'update')` on stored record only; REST `authorizeRecord` evaluates current + projected. |
| F007 | authorizedLinkedDocument | STILL PRESENT | `authorizeAndRedactDocuments` kernel request is `action: 'read'` (documentAuthorization.ts ~411). Callers add coarse `document:update/delete` only. |
| F008 | deleteAssetNote | LARGELY FIXED (verifyFirst) | Now checks `asset:delete` RBAC + record decision (`authorizeAssetNoteOperation`) and coarse `document:delete/update`. Residual: document policy still read-only (F007); decide update-vs-delete mapping for unlink; DELETE route has no read guard but action enforces. |
| F009 | createAssetAssociation | STILL PRESENT | Only asset update decision; entity id/type inserted unvalidated; ASSET_ASSIGNED published. No FK on asset_associations target. |
| F010 | getAssetSummaryMetrics | STILL PRESENT | No `hasPermission(asset,read)`; kernel built with `rbacEvaluator: async () => true`; route (`summary/route.ts`) calls the action directly with no guard. `open_tickets_count` is an unauthorized ticket count (adjacent; checked in F010 fix). |
| F011 | getMaintenanceAggregates compliance_90d | STILL PRESENT | Queue count is authorized (reuses listMaintenanceOccurrences, ticket count per-asset decisions) but the 90d compliance query (~2877) is tenant-wide, no asset join. |
| F012 | upsertAssetByExternalIdAction | STILL PRESENT | RMM branch keeps sender `provider`, replaces integrationId/externalDeviceId; ingest looks up mappings by `integration_type = provider` with any-realm fallback (sharedAssetIngestionService.ts ~219-238) and tombstones (~240-257). |
| F013 | removeDocumentFromAsset | LARGELY FIXED (verifyFirst) | Now requires `entity_type==='asset'`, loads asset, `isAssetMutationAllowed(...,'delete')`, and document authorize (read-only decision). Residual: action-aware document check; delete by association_id only (add entity_type filter). |
| F014 | deleteAsset / removeAssetAssociation / deleteMaintenanceSchedule | APPARENTLY FIXED (verifyFirst) | All three call `createAuthorizedAssetContextForUser(..., 'delete')` now (deleteAsset ~1930, removeAssetAssociation ~3818, deleteMaintenanceSchedule ~2723). Need regression tests with read+update-allowed/delete-denied actor. F025/F026 track the two sub-sites. |
| F015 | listMaintenanceOccurrences ticket fields | STILL PRESENT | Selects/joins ticket title/number/closed/assignee and filters rows by asset read only; `asOccurrence` spreads the row. |
| F016 | setOccurrenceTicketAssignee | STILL PRESENT | Only `asset:update` + asset record update decision; direct `UPDATE tickets SET assigned_to`; assignee not validated. |
| F024 | createOccurrenceTicket (extra, discovered) | PROBABLY PRESENT (verifyFirst) | Requires `asset:update` and coarse `ticket:read`; ticket id caller-supplied and linked after only occurrence/asset authorization. |

## Decisions (to be confirmed by implementer)

- Shared authorizer lives in `@alga-psa/authorization` next to `assetReadAuthorization.ts`; the assets package re-exports. REST controller delegates to it (F018).
- Prospective create uses record `{ clientId }` (REST parity); `AssetAuthorizationAction` is extended with `create`.
- Create hook mirrors `AssetWriteHooks.authorize` on update so sessionless callers stay hook-free.

## Discoveries / Constraints

- `isAssetActionAllowed` composes read then the requested action; `assertAssetActionAllowed` in assetActions.ts conceals unreadable assets as "Asset not found".
- `assetActions.ts` is a `'use server'` module; shared helpers must live in non-server modules (the authorization package or lib/).
- `packages/assets` package.json does not depend on `@alga-psa/projects` or `@alga-psa/tickets`; ticket record authorization is already in `@alga-psa/authorization` (`authorizeTicketRecordAccess`), the project read decider is not. Do not add an assets->projects dependency cycle.
- Existing tests to extend: `assetActions.recordAuthorization.test.ts` (mock-based, read/update/delete split), `assetNoteActions.authorization.test.ts`, `assetAssignmentActions.authorization.test.ts`, `assetDocumentActions.recordAuthorization.test.ts`, `assetNumberingActions.test.ts`, `bundleProvider.assetAction.test.ts`. DB-backed: `server/src/test/integration/assetApiAuthorization*.integration.test.ts`, `assetNumberingPersistence.integration.test.ts`, `assetDocuments.integration.test.ts`.
- Callers of the creation/update cores that must keep working without a user session: Hudu sync (`ee/server/src/lib/integrations/hudu/assetSyncCore.ts`), migration appliers (`server/src/lib/migrations/appliers/entityAppliers.ts`), service-request destination provider, custody `receiveEquipment`, `AssetService`.
- `bulkUpdateAssets` types `data` as a Pick without `client_id` but TypeScript does not enforce it at runtime.

## Commands / Runbooks

- `grep -rn "LEVERAGE:" packages/assets packages/authorization` to see existing markers; add `// LEVERAGE: pattern asset-write-authorizer` where the same shape is repeated.
- Unit: `npx vitest run packages/assets/src/actions/assetActions.recordAuthorization.test.ts` (and sibling authorization tests).
- Integration: see the server/src/test/integration asset tests and the repo's integration test runner docs.

## Open Questions

- Minimum action on ticket/project to link an asset (update vs read).
- Unlink note: asset update vs delete.
- Project decider placement.
- Existing inbound-webhook asset mapping rows keyed by sender provider: compatibility read or migration?

## Draft implementation, plan pl-f4ddf239 revision 1

Baseline `ecd1fe7b1a`. The tests below use PostgreSQL with the repository's migrations, real authorization bundles, real RBAC and action or route entry points. Session identity and outbound event transport are supplied by the test harness. REST parity tests load the existing Enterprise kernel factory, as the server Vitest configuration resolves the Enterprise import to the CE stub.

| Findings and features | Baseline and implementation evidence | Regression |
|---|---|---|
| F001, F006, F017, F018, F020 | The baseline action evaluated the stored asset and had a special MSP ownership destination gate at `assetActions.ts:1362` and `:1378` through `:1385`. The update core now locks the row and authorizes the effective client transition after masking and ownership normalization, before custody checks and dependent mutations. A transition into MSP stock also retains the baseline prospective create check. The shared authorization package retains user and team relationships. REST checks all targets before bulk writes and rechecks in each transactional write. | T001, T002, T016 |
| F002 | At baseline, numbering writes already used `system_settings:update` at `assetNumberingActions.ts:188`, `:211` and `:224`. Reads accepted `asset:read` and the boundary had no explicit principal guard. The whole administration surface now checks MSP principal type and the matching `system_settings` action. | T004 |
| F003, F005, F021 | Baseline creation already used a candidate gate in `assetActions.ts:910`–`:916` and in `assetNumberingActions.ts:33` and `:74`. The shared create hook now receives the validated effective client and precedes number preparation in standard creation, label intake and scanned completion. Preview, reserve, release and scan lookup also evaluate the candidate. An independently supplied client-bound reservation is checked under its row lock before consumption. | T002, T003 |
| F004 | Already fixed. `assetAssignmentActions.ts:158` calls `assertAssetUpdateAllowed` before `setAssetAssignee` at `:160`. `assetCheckoutAuthorization.ts:35`–`:41` requires visibility and the update decision. | T005 |
| F007, F008, F019 | At baseline `assetNoteActions.ts:221` checked coarse and record asset delete, and `:226`–`:234` checked document visibility and coarse mutation authority. `shared/lib/documentAuthorization.ts:448` already offered update and delete decisions. The action now invokes those decisions in its mutation transaction and evaluates the new document candidate before inserting notes. PUT and DELETE use the guarded actions. | T006, T007 |
| F009, F023, F025 | Baseline removal used asset delete at `assetActions.ts:3519`. The shared link helper checks both tenant-scoped records before insertion or deletion. The existing ticket-side link now calls the same helper. Assignment publication is registered with the transaction's after-commit hook. | T008, T015 |
| F010 | The baseline summary route already used the canonical guard at `server/src/app/api/v1/assets/[id]/summary/route.ts:33` and projected linked tickets at `:42`. The server action now applies coarse asset read and record visibility before loading facts and counts only readable open tickets. | T009 |
| F011, F015, F022 | The baseline queue authorized assets but returned joined ticket fields. Its compliance query used tenant-wide occurrences. Queue pagination and all metrics now use one asset-authorized occurrence set, with ticket fields populated from coarse and record-authorized tickets. | T010, T011 |
| F012 | Shared ingestion previously resolved provider-keyed mappings and fell back to the native provider/device identity on the asset row. Inbound ingestion now uses a trusted slug namespace and an exact realm. Inbound assets carry the display provider without native device or organization identity. | T013 |
| F013 | The baseline removal checked asset entity type at `assetDocumentActions.ts:107` and asset delete at `:117`, then applied document read at `:125`. The action now requires document delete and scopes the deletion to tenant, association ID, entity type and the authorized link endpoints. | T014 |
| F014, F026 | Already fixed at `assetActions.ts:1579` for single deletion, `:1674` for bulk delegation and `:2321` for schedule deletion or archival. Those paths retain the delete decision. | T015 |
| F016, F024 | The baseline reassigner already used `TicketModel.updateTicket` at `assetActions.ts:2568`, which maintains ticket resources. The occurrence linker had coarse ticket read at `:2495` and linked at `:2499` without a ticket record decision. Both commands now require asset update and ticket update in their write transaction. Reassignment validates an active internal assignee, uses the ticket model for principal/resource updates, writes normal ticket activity and publishes after commit. | T012 |

### Decisions

- Asset links and maintenance ticket links require linked `ticket:update` or `project:update`. The ticket-side asset panel already used ticket update authority at baseline in `assetActions.ts:3483`–`:3490`. Removing a link retains `asset:delete`; attaching a link from the ticket-side seat workflow retains `asset:read`.
- Removing an asset note retains `asset:delete`. Unlinking requires `document:update`, and deleting the document requires `document:delete`. Both use document visibility and action-specific record policy.
- Project policy remains in `packages/authorization/src/projectReadAuthorization.ts`. The asset link helper consumes its action decider. This uses the existing package boundary and keeps the Projects and Tickets feature packages out of the asset dependency path.
- Webhook asset mappings use a reserved `asset:` prefix plus a stable digest of the configured slug. The fixed-length key fits the existing 50-character mapping column. Plain webhook upserts use the same namespace with a null realm. RMM snapshots use an exact realm. Provider-keyed legacy RMM rows lack trusted webhook provenance, and raw-slug asset keys can coincide with native providers. A legacy feed begins mapping new records under its dedicated key. Any existing mappings that must be retained need explicit provenance and reconciliation before re-keying. This draft includes no automatic legacy lookup or schema migration.

### Verification commands

The application container was already running at discovery. `alga-workspace-stack stop server` stopped it, and the workspace's supervised Compose watcher restarted it. Neither the direct PostgreSQL and route tests nor the build and typecheck invoke an application-server startup command.

From `server/`, the planned regressions ran with:

```sh
env TEST_DB_NAME=asset_mutation_draft_verify_test DB_HOST=127.0.0.1 DB_PORT=5432 \
  DB_PASSWORD_ADMIN=../secrets/postgres_password DB_PASSWORD_SERVER=../secrets/db_password_server \
  EDITION=ee NEXT_PUBLIC_EDITION=enterprise \
  ../node_modules/.bin/vitest run src/test/integration/assetMutationAuthorization.db.test.ts --coverage.enabled=false
```

The existing suites ran with:

```sh
env TEST_DB_NAME=asset_mutation_existing_test TEST_DB_PORT=5432 DB_HOST=127.0.0.1 DB_PORT=5432 \
  DB_PASSWORD_ADMIN="$(cat ../secrets/postgres_password)" DB_PASSWORD_SERVER="$(cat ../secrets/db_password_server)" \
  EDITION=ee NEXT_PUBLIC_EDITION=enterprise \
  ../node_modules/.bin/vitest run --no-file-parallelism --maxWorkers=1 \
  src/test/integration/assetApiAuthorization.integration.test.ts \
  src/test/integration/assetApiAuthorization.review.integration.test.ts \
  src/test/integration/assetNumberingPersistence.integration.test.ts \
  src/test/integration/assetDocuments.integration.test.ts \
  src/test/integration/assetSummaryRedaction.integration.test.ts \
  ../packages/assets/src/actions/assetAssignmentActions.authorization.test.ts \
  ../packages/assets/src/actions/assetNoteActions.authorization.test.ts \
  ../packages/assets/src/actions/assetDocumentActions.recordAuthorization.test.ts \
  ../packages/assets/src/actions/assetNumberingActions.test.ts \
  ../packages/assets/src/actions/assetActions.recordAuthorization.test.ts \
  ../packages/authorization/src/kernel/providers/bundleProvider.assetAction.test.ts \
  --coverage.enabled=false
```

All 136 tests across the eleven existing suites passed. A combined run used the same invocation with `TEST_DB_NAME=asset_mutation_draft_test` and three additional filters:

- `src/test/integration/assetMutationAuthorization.db.test.ts`
- `../packages/assets/src/actions/assetActions.customTypes.test.ts`
- `../packages/assets/src/actions/assetActions.postCommit.test.ts`

The combined run passed 169 tests in 14 files. The standalone planned regression command above passed T001–T016 again with MSP ownership checks, explicit webhook mapping predicates and the label-intake hooks in place. The first regression runs identified fixture errors, missing Enterprise kernel setup in the route harness and a test expecting the wrong deletion error shape. The initial existing-suite run identified stale unit fixtures and an environment mismatch in the numbering suite's Postgres password. The rerun used the workspace secret values as environment variables without printing them.

From the repository root:

```sh
NEXT_TELEMETRY_DISABLED=1 NODE_OPTIONS=--max-old-space-size=12288 npm run build:ee
NODE_OPTIONS=--max-old-space-size=12288 npm --workspace server run typecheck -- \
  --incremental --tsBuildInfoFile /tmp/asset-authz-typecheck.tsbuildinfo
git diff --check
```

The first typecheck exhausted Node's default heap. The larger-heap run found a nullable ticket board type mismatch at the shared record adapter, which now accepts the database authorization row shape.

The authorization source contracts also passed all six cases:

```sh
cd server
../node_modules/.bin/vitest run ../packages/assets/src/actions/assetAuthorization.contract.test.ts --coverage.enabled=false
```

### Review entry points

- `packages/assets/src/actions/assetActions.ts:1003` checks the proposed update before side effects. `packages/authorization/src/assetReadAuthorization.ts:207` retains the stored relationships on the proposed record.
- `packages/assets/src/actions/assetNoteActions.ts:52` applies document visibility and operation policy to the linked document. `packages/assets/src/actions/assetDocumentActions.ts:104` scopes the association lookup and `:130` scopes deletion.
- `packages/assets/src/lib/assetLinkedAuthorization.ts:16` requires authority over both records. `shared/services/tickets/primaryTicketAssignment.ts:13` applies the ticket model update, activity and post-commit event.
- `shared/rmm/sharedAssetIngestionService.ts:274` selects the source namespace before any mapping lookup. `shared/inboundWebhooks/assetMappingNamespace.ts:4` keeps the slug namespace within the mapping column's length limit.

### Final verification evidence

- The committed implementation passed T001–T016 in the disposable `asset_mutation_draft_verify_test` database. The server typecheck passed with the incremental command above.
- All three changed packages built successfully with `NODE_OPTIONS=--max-old-space-size=8192 npm run build --workspace @alga-psa/authorization --workspace @alga-psa/shared --workspace @alga-psa/assets`.
- `npm run build:ee` reached webpack compilation and exhausted its 12 GiB V8 heap. The initial `NEXT_DIST_DIR=.next-asset-authz-verify NEXT_TELEMETRY_DISABLED=1 EDITION=ee NODE_OPTIONS=--max-old-space-size=8192 npm --workspace server run build:enterprise:turbo` attempt stopped at a permissions error while scanning the workspace secrets directory from the migration conversion worker. The failing worker and its job imports predate the draft in `ecd1fe7b1a:packages/jobs/src/lib/migrations/conversionWorker.ts:228` and `ecd1fe7b1a:packages/jobs/src/lib/handlers/migrationPrepareHandler.ts:50`. The retry obscures the workspace secret files from the compiler in a private mount namespace and runs Next as the ordinary workspace user:

```sh
asset_build_empty_secrets=$(mktemp -d /tmp/asset-authz-empty-secrets.XXXXXX)
sudo -n unshare --mount --propagation private -- bash -c '
  mount --bind "$1" "$2" &&
  exec runuser -u alga -- env NEXT_DIST_DIR=.next-asset-authz-verify NEXT_TELEMETRY_DISABLED=1 EDITION=ee NODE_OPTIONS=--max-old-space-size=8192 npm --workspace server run build:enterprise:turbo
' _ "$asset_build_empty_secrets" "$PWD/secrets"
```

The Turbopack retry cleared the directory-permission error. It reached about 27 GiB RSS with swap full and was terminated before it could exhaust host memory. The EE build guard at `.github/workflows/workflows-ee-build-guard.yml:76` uses prebuilt dependencies, one page-data worker and an 18 GiB webpack heap. Its equivalent local invocation was:

```sh
NX_DAEMON=false ./node_modules/.bin/nx build-deps server --output-style=static --parallel=2
env NEXT_DIST_DIR=.next-asset-authz-ci NEXT_TELEMETRY_DISABLED=1 EDITION=ee NEXT_PUBLIC_EDITION=enterprise \
  USE_PREBUILT=true NEXT_BUILD_CPUS=1 NODE_OPTIONS=--max-old-space-size=18432 \
  npm --workspace server run build:enterprise
```

Nx completed all 74 tasks, including 19 cache hits.

### Recovery verification

The recovery starts from `5d160781b2`. The saved CI-style build log stops during webpack compilation. The saved focused T012 log stops before Vitest reported results.

- `packages/assets/src/actions/assetActions.ts:2591` checks asset update authority before reporting that an occurrence has no linked ticket. T012 seeds a hidden asset with one linked and one unlinked occurrence. The linked ticket is in the caller's scope, and both cases return the same asset denial. A visible unlinked occurrence retains its existing error. The test also checks ticket update policy, assignee eligibility, unassignment, and single publication and activity on a repeated assignment.
- `packages/assets/src/actions/assetDocumentActions.ts:31` and `:55` require coarse and record-level document update authority for attaching an existing document. This matches the document-side association operation. T014 checks coarse denial and bundle denial without an inserted link, then verifies that an authorized caller can link the document. Removal keeps the existing asset and document delete requirements.
- The table above maps all 26 features to passing T001–T016 cases. The six `verifyFirst` entries are F008 (T006–T007), F013 (T014), F014 and F026 (T015), F024 (T012), and F025 (T008 and T015). Baseline references in the table are from `ecd1fe7b1a`.

Focused T012 passed using the documented planned regression command with `TEST_DB_NAME=asset_mutation_recovery_test` and `-t T012`. The final run used the existing-suite command with the same disposable database, all three combined-run filters and the authorization source contract filter. It exited 0 with 175 tests across 15 files. The migrated database cases exercised real authorization decisions and imported REST handlers. The workspace's existing server processes were left alone.

The final code is in `bcea39414d2d0c4b41f4c8154655417dbf4c06bb`. The documented 12 GiB incremental server typecheck exited 0. The CI-equivalent Nx dependency build exited 0 for all 74 tasks, with 38 cache hits. Assets rebuilt, and Nx reused the unchanged Authorization and Shared build outputs. Both reused packages had passed the prior direct builds.

The documented Enterprise webpack command exited 0 with the 18 GiB Node heap, prebuilt packages and one page-data worker. It used a temporary copy of `.env.example` as in the Enterprise build guard. Webpack compilation took 21 minutes. Next generated all 78 static pages and completed optimization and tracing. Next skipped type validation under the existing config, and the separate server typecheck provided that verification. The verification database was dropped and the CI build output was moved outside the worktree.

### Review follow-up

The prior regression run omitted the asset inbound action and shared RMM ingestion unit suites. Review reproduced four stale webhook assertions and 17 failures from the fake query builder's missing `modify` method. The unit tests now check the trusted slug and the namespaced asset keys with an explicit null realm. The fake executes the conditional query callback and returns the builder. The plain webhook write passes null explicitly, matching the persistence helper's existing default.

T013 now verifies that a retirement request in a realm without a mapping leaves the first realm unchanged. It creates a separate asset under the same slug and external ID in that second realm and checks that retiring the first realm leaves the second asset and mapping intact.

Vitest exited 0 with 66 tests across four files. The run used the documented workspace PostgreSQL settings, `TEST_DB_NAME=asset_mutation_review_fixes_test`, `--no-file-parallelism --maxWorkers=1 --coverage.enabled=false`, and these filters:

- `src/test/unit/inboundWebhooks/assetInboundActions.test.ts` (7)
- `../packages/integrations/src/lib/rmm/sharedAssetIngestionService.test.ts` (17)
- `src/test/integration/assetMutationAuthorization.db.test.ts` (16)
- `src/test/integration/assetNumberingPersistence.integration.test.ts` (26)

### PR #5120 CI repair

The starting revision was `b4bbef9d68978dbdabd6f4d5ffa71205dca3937b`. The affected typecheck reported TS7006 on the row callback. The typed SQL result covers the occurrence columns, joined aliases and left-join nulls. The existing tenant joins, ordering and record decisions still determine which occurrences and ticket fields the caller receives.

The local baseline reproduced 37 failed tests in six suites. It also reproduced the separate read-coverage contract failure and the REST redaction suite's import failure. The CI logs identified the same eight suites. The asset update and note builders needed row-lock chaining and conditional callback execution. Once those queries ran, the note fixture also needed to supply the action-aware document decisions. The summary fixtures now apply their explicit coarse grants at each RBAC import and use the joined status field for ticket counts. The REST redaction suite supplies subject facts while executing the actual shared mutation authorizers. The status-write contract still checks model writes that can change status or board and recognizes only the canonical assignee-specific write. The asset contract checks that linked-record authorization precedes assignment. The read-coverage contract no longer needs exceptions for preview and reservation because both reach prospective-create authorization.

Both AssetService failures reproduced before the fixture repair. Linked-record paths called coarse RBAC with an actor missing `tenant`. Production `withAuth` supplies the tenant on the actor and derives the action context from it. Supplying tenant and the internal principal type exposed missing fixture grants. The integration suite now seeds action-specific asset and ticket grants, letting the linked-record paths run real RBAC and record authorization.

The review guide and browser recordings at <http://100.115.166.79:3081/> describe `b4bbef9d6897`. The review owner can refresh the asset create/edit/note, maintenance link/assignment, and webhook delivery walkthroughs when a review app serves the replacement revision.

The combined Vitest run passed 731 tests across 28 files with zero skipped. It used the workspace PostgreSQL settings above, disposable database `asset_authz_repair_local_test`, and `--no-file-parallelism --maxWorkers=1 --coverage.enabled=false`. It covered every CI-reported failing suite, the existing authorization and numbering regressions, both webhook and shared-ingestion suites, and ticket lifecycle tests. The migrated database ran all 16 planned cases. The rerun verified T001 client transition atomicity, T012 assignment authorization and single activity/event, T013 webhook realm isolation, T014 document association policy and T015 delete-specific denials. The direct handlers preserved summary and REST redaction, 403 and 404 responses, and caller-visible ticket counts. The separate Assets workspace Vitest run passed 73 tests across five files, with zero skipped.

The Assets package build and fresh server typecheck passed. The typecheck used `--incremental --tsBuildInfoFile /tmp/asset-authz-repair.tsbuildinfo` and the documented 12 GiB heap. The documented Nx dependency command passed 74 tasks, with 38 cache hits.

The package's Nx typecheck also passed without a cache hit. For Enterprise webpack verification, use the command above with a temporary `server/.env` copied from `.env.example`. Bind an empty directory over `secrets/` inside a private mount namespace as shown above when the workspace's tenant secret directory cannot be traversed by webpack. Remove the temporary env file and move the build output outside the checkout after verification.

### PR #5120 merge with main (2027-01-01)

Merged `origin/main` at `bfad416076a56399bd45453755a104b7aca15a6c` into `df5ef6c775`. The tested merge commit is `ddb15b7829eb0f79b456a1271d3949ee1592a23d`. The commit after it changes only this file.

#### Conflict resolutions

Main's `7d174cf6ad` and `89caf89d32` fixed parts of the same problem. The merged code enforces the checks from both sides.

| Site | Resolution |
|---|---|
| Imports | The branch's helpers. The actions no longer import main's core directly; they reach it through those helpers. |
| `createOccurrenceTicket` | Main's up-front coarse `asset:update`, `ticket:read` and `ticket:update` check, then the branch's occurrence lock, `authorizeAssetLinkedRecord` and linked-ticket guard. |
| `setOccurrenceTicketAssignee` | Occurrence lock, asset authority before the no-linked-ticket answer, `authorizeAssetLinkedRecord` for the asset, then `setPrimaryTicketAssignee`. The ticket decision is made once, by `assignTicketToUser` (`ticketCheckedByWrite`). |
| `createAssetAssociation` | Internal user for ticket links, `authorizeAssetLinkedRecord` for tickets and projects, then asset client equal to ticket client. The client comparison runs after both records are authorized, so it reveals nothing about a hidden ticket. |
| `assetServiceRepair.integration.test.ts` | One actor line. No `hasPermission` mock. The link retry test now grants `ticket:read`, which main's coarse check needs and main's mock used to supply. |
| `ticketStatusWriteSites.contract.test.ts` | Main's `ticketAssigneeCore.ts` exemption. The branch's narrow rule is removed because the branch helper no longer calls `TicketModel.updateTicket`. |

**One assignment write path.** `setPrimaryTicketAssignee` wraps `assignTicketToUser` and adds the activity row and post-commit event. It keeps the assignee row lock and the eligibility check for an unchanged assignee. `assignTicketToUser` keeps its signature and return value, and now skips the write when the assignee is unchanged, after every check. `authorizeAssetLinkedRecord` uses `authorizeTicketUpdate` for every ticket link.

**Lock order:** schedule and occurrence, then asset, ticket, assignee.

**Merged without conflict, then adjusted.** The maintenance queue now selects `contact_group_id`, which main's ticket record reads. `authorizeAssetNoteDocumentCreate` now states `audience: 'organization_private'`, no attached tickets and no attached project tasks, matching the stored row; main's record guards deny when a fact is absent.

#### Behavior that differs from one side

- Ticket links through `createAssetAssociation` need `ticket:update`. Main allowed them without it. Main's `ticketAssetLinkPaths.db.test.ts` success and cross-client cases now use an actor with `ticket:update`, and a new case asserts the refusal for one without it.
- A missing ticket grant now answers `Permission denied` (main's shape) where the branch answered `Ticket not found`. An ineligible assignee answers `assigneeInvalid` (main's shape) where the branch answered a permission error. T012 asserts the new shapes. Both are refusals on either side.
- Reassignment from Maintenance is refused for a bundled child in `sync_updates` mode, including a repeat of the current assignee.

#### Observed, not changed

These are outside the 16 findings.

- `TicketService.linkAsset` (REST, ticket side) checks asset read and client equality, and makes no ticket record decision in that method. Its controller guard was not reviewed here. `TicketService.unlinkAsset` makes no asset decision in that method.
- The workflow `tickets.link_entities` action and ticket creation with assets follow main's rule from `89caf89d32`, which needs no `ticket:update` on the asset-link step.
- `fetchAssetLinkedTickets` builds its own ticket record without contact, contact group or billing profile. It is a read path.

#### Verification on `ddb15b7829`

Dependencies were refreshed with `npm ci`. No `server/.env` was present. The app server was not started, and the shared `server` database was not migrated or seeded.

| Check | Result |
|---|---|
| `NX_DAEMON=false ./node_modules/.bin/nx build-deps server --output-style=static --parallel=2` | exit 0; 76 tasks, 22 from cache |
| `NODE_OPTIONS=--max-old-space-size=12288 npm --workspace server run typecheck -- --incremental --tsBuildInfoFile /tmp/asset-merge-typecheck-final.tsbuildinfo` | exit 0 |
| Regression run from `server/` (below) | 874 passed in 35 files, 0 skipped |
| `npx vitest run --maxWorkers=2` in `packages/assets` | 1348 passed in 164 files |

The regression run used the workspace PostgreSQL settings with `TEST_DB_NAME=asset_merge_5120_test TEST_DB_PORT=5432`, `--no-file-parallelism --maxWorkers=1 --coverage.enabled=false`, and these files: the assetMutationAuthorization (17 tests, T001–T016 plus a second T008 case), assetApiAuthorization (both), assetNumberingPersistence, assetDocuments, assetSummaryRedaction, assetServiceRepair, occurrenceTicketAuthorization, ticketAssetLinkPaths, assetLinkTicketCreate, coManagedSeatDevices, seededBoardTicketLifecycle and ticketConversationsLifecycle integration suites; the assets action suites (assignment, note, note authorization, document, numbering, record authorization, custom types, post-commit, contract, numeric fields); bundleProvider.assetAction, ticketRecordAuthorization, documentAuthorization.ruleLoadFault, ticketLifecycleEvents, ticketLifecycleHooks, sharedAssetIngestionService, assetSummaryActions, assetSummaryReadRoutes, restReadRedaction, assetInboundActions, ticketStatusWriteSites and readAuthorizationCoverage.

With the client comparison and the bundle lock temporarily removed, the new T008 case and T012 both failed.

The full Enterprise webpack build was not run. CI runs it.

**Trial merge:** main had moved to `327898c4b8` after testing. A trial merge of `ddb15b7829` into it in a throwaway clone reported no conflicts, so main was not merged again.

### Second merge with main (2027-01-01)

Merged `origin/main` at `9a41f92d3b710ca37bbd18fc0b2a7775936857e7`. The tested merge commit is `9804332927113d8df563700386fec14ae7fa1d8e`. The commit after it changes only this file.

**One conflict, in `removeAssetAssociation`.** Main's `4e9014d119` lets an internal user without `asset:delete` unlink an asset from a ticket they may update. The merged action keeps that path and main's coarse checks. Both paths then call `authorizeAssetLinkedRecord`: with `asset:delete` the asset decision is `delete`, without it `read`. The linked ticket or project always needs its `update` decision.

Main's case "leaves the asset:delete path and project associations as they were" linked a random project ID. The project side is authorized here, so the case now links a real project. A link to a project that no longer exists is refused as `Project not found`.

#### Verification on `9804332927`

| Check | Result |
|---|---|
| `assetMutationAuthorization.db.test.ts` (T001–T016 plus a second T008 case) | 17 passed |
| `assetServiceRepair.integration.test.ts` | 10 passed |
| `ticketStatusWriteSites.contract.test.ts` | 1 passed |
| `ticketDestinationAuthorization.db.test.ts` (main's unlink cases) | 69 passed |
| `ticketAssetLinkPaths.db.test.ts` | 19 passed |
| Trial merge into `origin/main` `9a41f92d3b` in a throwaway clone | no conflicts |

The five suites ran together from `server/` on the committed, clean tree: 116 passed in 5 files, 0 skipped. Settings: `DB_HOST=127.0.0.1 DB_PORT=5432 TEST_DB_PORT=5432 TEST_DB_NAME=asset_pr_merge_test`.

These ran on the same file content just before it was committed:

| Check | Result |
|---|---|
| Server `tsc --noEmit -p tsconfig.json`, 12 GiB heap | exit 0 |
| `packages/assets` `npx vitest run` | 1348 passed in 164 files |
| `coManagedSeatDevices.db.test.ts` | 17 passed |
| `TicketAssociatedAssets.unlink.test.tsx` | 1 passed |

The full Enterprise webpack build was not run locally. CI runs it.

## Repair round after human review (2027-01-01)

Merged `origin/main` at `ee635a7751`. One conflict, `shared/rmm/sharedAssetIngestionService.ts`. Both sides are kept: main's ordered connectivity handling for native integrations, and this branch's webhook namespace for inbound feeds. Ordering is native only (a webhook sender can set `connectivityObservedAt`), and `exactAssetMapping` takes the namespace for inbound lookups. The other four files changed on both sides merged cleanly. No lockfile change.

### Where review instructions override the plan

- **Archived schedules (item 3).** The plan derives the queue and every aggregate from one occurrence set. `compliance_90d` and `open_maintenance_tickets` now also count archived schedules. The queue, `overdue`, `due_today` and `upcoming_7d` do not. All counted rows pass the same asset and ticket decisions.
- **Restricted tickets (item 5).** The plan redacts ticket fields and says nothing more. `AssetMaintenanceOccurrence.ticket_restricted` now tells the viewer that a ticket exists, with no ticket field. The panel offers neither a new ticket nor assignment.

### Legacy webhook mappings (replaces the "no automatic legacy lookup" decision)

The delivery log supplies the trusted source the mapping rows lack. `shared/inboundWebhooks/adoptLegacyAssetMapping.ts` moves an old row into the webhook's namespace, inside the delivery's transaction, only when no new-namespace mapping exists and:

- the current delivery names a sender (`inbound_webhook_id`);
- a verified, dispatched delivery from that sender created the asset with this external ID (plain: the delivery named in the mapping's `metadata.delivery_id`; snapshot: an outcome with `rmm = true`, `action = created`);
- no delivery outcome for the asset comes from another or a deleted webhook;
- for snapshots: exact realm, and no `rmm_integrations` row for the provider.

Otherwise the row and asset are untouched and one warning is logged (`[inboundWebhooks] Legacy asset mapping not adopted`, reasons `sender_unknown`, `asset_missing`, `creation_evidence_missing`, `other_webhook_delivery`, `native_integration_present`). The proof rests on delivery rows. Nothing in the repository purges them outside tenant deletion; a tenant whose rows were removed by hand gets a new asset and a warning. No migration or backfill.

### Messages

A reader refused a ticket or project update is told the permission is missing; anyone else keeps the concealed answer. Asset-link removal shows the returned reason. `previewAssetNumber` returns refusals as action errors.

### Second merge of `main` (`2b510dbbce`)

The required check `Run ext-v2 guard and ESLint` failed on `main`'s own spacing error, fixed by `f52928c5c3`. No textual conflict. `main` now records the ticket timeline entry inside `assignTicketToUser`, so `setPrimaryTicketAssignee` no longer writes its own; it still publishes the event after commit. Without this, each maintenance assignment appeared twice (T012 failed).
