# Scratchpad — Project authorization: actions, templates and API

- Plan slug: `2026-11-12-security-project-authorization-actions-and-api`
- Created: `2026-11-12`

## What This Is

Rolling notes for the consolidated project-authorization plan. Source findings are in `source-findings.md` (verbatim, do not edit). Statuses below were checked by reading `main` (HEAD 88c634d5b5) on 2026-11-12, read-only. Findings were written against earlier merge commits; line numbers have drifted. Nothing was dropped: each feature carries `verifyFirst: true`.

## Per-finding status on main (2026-11-12)

| Feature | Finding | Status on main |
|---|---|---|
| F001 | updateProject candidate / client move | Still present. `updateProject` (projectActions.ts ~1741) calls the read-only `assertProjectReadAllowed` on the stored project, then `ProjectModel.update(trx, tenant, projectId, validatedData)`; `updateProjectSchema` is `projectSchema.partial()` minus ids/timestamps so `client_id` and `assigned_to` pass. Moved from line 1806. |
| F002 | updateTaskWithChecklist read-only authorizer | Still present. ~line 624 calls `assertProjectReadAllowedById` (projectTaskActions.ts ~504, `createProjectReadAuthorizer` default action 'read'). The local `checkPermission` there throws on denial, so the coarse check itself is enforced. ~50 other call sites use the same read-only helper. |
| F003 | getProjectsWithPhases phase names | Still present, moved (~736). Phases and status mappings are fetched in bulk and attached after `filterAuthorizedProjects` (boolean) so no redactedFields reach phase projection. `decideAuthorizedProjects` (~311) already returns per-project redactedFields and is the natural hook. |
| F004 | status actions fail open | Still present. projectTaskStatusActions.ts ~300-340 builds a private kernel with `resolveRules ... catch { return []; }`. The shared `createProjectReadDecider` in projectReadAuthorization.ts has the identical swallow. `createBundleNarrowingProvider` named in the source does not exist on main; the repo's provider is `BundleAuthorizationKernelProvider`. |
| F005 | checklist endpoint bypasses task redaction | Still present (ApiProjectController.getTaskChecklist ~1927). Guard is `assertTaskProjectAllowed`; `getTaskChecklistItems` result returned unprojected. `getTaskProjectReadProjection` already exists (~374) and `getTask` uses it with `projectApiRecord('task', ...)`. |
| F006 | status mappings unprojected | Still present (~700). Only `assertProjectReadAllowed`, then `ProjectService.getProjectTaskStatusMappings` (api/services/ProjectService.ts ~1529) returned verbatim (`psm.*`, status_name, name, is_closed). No status-mapping projection definition in apiRecordProjection.ts (the project definition lists mapping aliases only as dependencies of status_name). |
| F007 | updatePhase mass assignment | Still present (~970). Spread of `phaseData` into `ProjectModel.updatePhase`, which writes all supplied keys (models/project.ts ~584). |
| F008 | updateProjectStructure foreign tasks | Still present (~2248). `ProjectModel.updateStructure` (~1080) updates tasks `where({ task_id })` only and spreads fields; phases are scoped by project_id. |
| F009 | createTemplateFromProject restricted clone | Still present (~185). Only `checkPermission(user,'project','create',trx)` then loads the project by id; no record decision. Comment says "user has access" but nothing checks. |
| F010 | searchProjectListIds oracle | Still present (~593). Raw `app_search_index` SQL with title/subtitle/vector/trigram matching and comment joins, then post-filter by boolean allow. Masked relation exists in packages/search/src/projectSearchAccess.ts (projectRelation / withProjectSearchAccess) to reuse; note that one excludes comments (task conversations are separate). |
| F011 | status CRUD without authz | Still present. createStatus/updateStatus/deleteStatus in packages/reference-data statusActions.ts take `_user`/`user` with no permission check. updateStatus can change `status_type`. preCheckDeletion already maps status -> project:update for project/project_task statuses and settings otherwise. |
| F012 | preCheckDeletion metadata before gate | Still present. Record gate only for `ticket` (preCheckDeletion.ts ~97-111); project goes to hasPermission then `validateDeletion`. |
| F013 | API update uses read scope | Still present (ApiProjectController.update ~2001, delete ~2030, plus bulk/phase/task/checklist endpoints) all calling `assertProjectReadAllowed` / `assertTaskProjectAllowed` / `assertPhaseProjectAllowed` -> `authorizeApiResourceRead`. `authorizeApiResourceAction`/`authorizeApiResource` (authorizationKernel.ts ~99/137) already exist and return boolean for an explicit action. |
| F014 | template API-key routes skip product gate | Still present. `runWithApiKeyOrSession` calls `authenticateApiKeyRequest` only; the product gate is in `withApiKeyAuth` (and `assertProductApiAccess` in ApiBaseController). `resolveProductApiBehavior` lives at server/src/lib/productSurfaceRegistry.ts:473 (the source cited a different path). |

Extras (F015-F022) are shared infra and sub-items the source suggested fixes call out; see features.json. F020: no explicit client-scope check was visible in `createProject` on main; establish what creation enforces before claiming "same mechanism".

## Decisions

- (2026-11-12) Extend `packages/projects/src/lib/projectReadAuthorization.ts` rather than creating a new module: it is already the single shared decider used across project, task, staging, import/export and comment code, and has `action: 'read' | 'update'` plumbed through `createProjectReadDecider`.
- (2026-11-12) Writes should go through `authorizeMutation` (as `runAuthorizedTicketWatcherWrite` in ticketRecordAuthorization.ts does), not `authorizeResource` with action 'update', so mutation-specific denials (`mutationDeniedReason`) apply.
- (2026-11-12) Fail closed at the shared decider so every caller (staging labels, comments, search, actions) inherits it; confirm none depended on the fallback.

## Discoveries / Constraints

- `updateTaskSchema` (project.schemas.ts ~172) permits `phase_id`; a task patch might reparent a task across projects (F019 to confirm).
- `updateStatus` can change `status_type`; authorize both stored and requested type.
- Existing `projectAuthorization.contract.test.ts` pins source strings, including the swallow `return await resolveBundleNarrowingRulesForEvaluation(conn, input);` line and helper definitions; it will need updating, and source-string tests do not count as coverage for DB behavior.
- `projectReadableRecord` named in the F003 source does not exist on main; use the existing masking helpers (`coManagedProjectFamilyMask`, `ProjectModel.getMaskedByIds`, `projectApiRecord` phase/task definitions).
- Other users of `runWithApiKeyOrSession`: v1 client notes, v1 asset notes/software, project template routes, asset read guard.
- Hidden vs missing: ticket code has `authorizeTicketRecordAccessConcealed`; reuse its shape for projects.

## Commands / Runbooks

- Locate call sites: `grep -n "assertProjectReadAllowed" packages/projects/src/actions/*.ts server/src/lib/api/controllers/ApiProjectController.ts`
- Existing tests to extend: `packages/projects/src/lib/projectReadAuthorization.test.ts`, `packages/projects/src/actions/projectAuthorization.contract.test.ts`, `server/src/test/unit/api/projectTemplatesApiKeyRoutes.test.ts`, `server/src/test/unit/api/projectRecord.test.ts`, `server/src/test/integration/` (DB-backed integration tests; add project authz ones here).

## Links / References

- Source review PRs: #4300, #4283, #4284, #4280, #4162, #4034, #4233, #4040, #4065, #4157, #4023, #4237.
- Kernel: `packages/authorization/src/kernel/` (engine.ts authorizeMutation, providers/bundleProvider.ts: no matching rule falls through to allow-all for that action).
- Starter bundle with different read/update scopes: `server/src/lib/authorization/bundles/starterBundles.ts`.

## Open Questions

- See PRD Open Questions (create-path client scope, interaction-status permission, hidden vs missing mapping).

## Implementation evidence

The Seattle branch started at `1bad710e80521ff4fabac225e3e06cbe710940d7` with a clean tracked tree. Its parent `ecd1fe7b1aa18183c29be6270870e53da6ee5051` contains both `413bb75b832` and `9cf159d562`. The five repository plan files matched the board revision before the evidence updates. The source-findings dossier remains byte-identical. Source references below use the revision containing this scratchpad.

| Feature | Checkout result | Code evidence | Acceptance |
|---|---|---|---|
| F001 | Fixed | Authorization checks the stored row, then checks the candidate before persistence. `projectActions.ts:2146` `projectReadAuthorization.ts:152` | T002 |
| F002 | Inherited and consolidated | Base already required project update for checklist and dependency writes. Task edit now takes the shared action decision and uses its redaction set for both write footprints. `projectTaskActions.ts:721` `projectTaskActions.ts:2635` | T001, T015 |
| F003 | Inherited and extended | Base suppressed phase names and dependent statuses. The picker now projects phase and mapping rows with their project decision, including identifiers and closed state. `projectActions.ts:1048` `projectActions.ts:1134` | T004 |
| F004 | Inherited fail-closed loading, consolidated assertions | Base directed rule loading through the fail-closed bundle provider and did not build a private status-action kernel. Scoped status actions now use one project assertion. `projectReadAuthorization.ts:52` `projectTaskStatusActions.ts:231` | T003, T016 |
| F005 | Fixed | Base already projected checklist items under the parent decision. The GET handler now also suppresses a hidden task with 404 before fetching its checklist. `ApiProjectController.ts:2192` `ApiProjectController.ts:2253` | T005 |
| F006 | Inherited and extended | Base projected mapping collections. Mapping projection now carries the derived name alias and checks protected closed-state sources. `ApiProjectController.ts:719` `recordProjectionDescriptors.ts:84` | T006 |
| F007 | Fixed | Base rejected two identity fields but still accepted authorized reparenting and arbitrary other fields. The phase patch allowlist and project-scoped update remove that path. `projectActions.ts:1323` `projectActions.ts:1343` `project.ts:511` | T007 |
| F008 | Inherited ownership checks, extended write protection | Base checked ownership of each phase and task before model writes. The action now locks verified rows, validates separate patches and rejects an implicit task phase change. `projectActions.ts:2680` `projectActions.ts:2696` | T008 |
| F009 | Fixed | Template clone requires coarse project create and read before authorizing and projecting the source in its transaction. A create-only caller writes no template rows. `projectTemplateActions.ts:231` | T009 |
| F010 | Inherited masking, fixed phrase candidate selection | The raw index narrows candidates for ordinary positive queries. Exclusions and phrases evaluate against the projected vector because removing a hidden field can change both exclusion results and word positions. The shared projection suppresses hidden resources and identifiers and masks individual fields before final matching. `projectActions.ts:816` `projectActions.ts:880` | T010 |
| F011 | Fixed | Project and task statuses use project update. Interaction statuses require an internal principal and the settings permission for the requested operation. Deletion and preflight enforce both classification columns. Transitions check the stored and resulting classifications before writing. `rbac.ts:175` `statusActions.ts:21` `preCheckDeletion.ts:111` | T011 |
| F012 | Fixed | Deletion preflight dispatches project and ticket record gates ahead of dependency validation. Project deletion repeats the decision in the transaction. `preCheckDeletion.ts:55` `preCheckDeletion.ts:134` | T012 |
| F013 | Fixed | The API project service requires read and requested action against the project locked inside the transaction. An admitted read with a denied write returns 403. `ProjectService.ts:147` `ProjectService.ts:504` | T013 |
| F014 | Fixed | The key bridge and standard middleware call the same entitlement function. The template route registry assigns these endpoints to PSA. `apiProductAccess.ts:4` `runWithApiKeyOrSession.ts:20` | T014 |
| F015 | Inherited kernel path, consolidated assertions | The authorization package already used authorizeMutation. The projects boundary now loads the stored project, retains redactions and supports read, update and delete. `projectReadAuthorization.ts:93` `projectReadAuthorization.ts:118` | T001, T003, T016 |
| F016 | Consolidated | Record mutations reach the shared boundary. Task status edits and resource additions reuse its combined read and update redactions and subject decision. `projectTaskActions.ts:869` `projectTaskActions.ts:1512` `projectTaskActions.ts:1570` | T001, T003, T016 |
| F017 | Fixed | Bulk writes use the guarded project update in one transaction. Phase, task and checklist services resolve and lock the owning records before their update decision. `ProjectService.ts:173` `ProjectService.ts:185` `ProjectService.ts:1634` | T013 |
| F018 | Inherited and extended | The tree keeps each project decision and uses descriptor projection before emitting phase and status IDs and labels. `projectActions.ts:1179` `projectActions.ts:1281` | T004 |
| F019 | Inherited dual move checks, phase patch closed | Explicit movement retains checks on both projects. Ordinary project structure and task edits reject a changed phase. TaskForm can repeat the phase it already moved the task to. `projectTaskActions.ts:752` `projectTaskActions.ts:1960` | T015 |
| F020 | Inherited create scope, completed candidate update | Creation already used the kernel candidate gate with client-scope read rules. Update now evaluates the resulting client and assignee against read and update rules. REST uses the same candidate fields and create policy. `projectActions.ts:1915` `projectReadAuthorization.ts:141` `ProjectService.ts:505` | T002 |
| F021 | Inherited outer gate, closed transactional gap | Base checked before opening the delete wrapper. The wrapper now checks before dependency validation in its own transaction and repeats the project gate before callback writes. Missing and denied projects use the same empty result. `projectActions.ts:2281` `deletionActions.ts:30` | T012 |
| F022 | Fixed | Template list, create, detail, update, delete, apply, duplicate and categories share the bridge. Controls also cover the product rules for client and asset notes. `projectTemplatesApiKeyRoutes.test.ts:204` | T014 |

### Mutation inventory

- `projectActions.ts` checks stored and candidate scope on project update, delete before and within validation, and parent update for phase create, edit, order, completion, reopening, removal and structure writes. Shared project-status edits check all affected projects. The tree's lazy status initialization checks project update and its write footprint.
- `projectTaskActions.ts` checks parent update for task create, edit, status change, deletion, resource and team changes, checklist and link changes, ordering, tagging and dependencies. Cross-project moves and copies check both project contexts. Dependency writes check both endpoints. Tenant task-type creation uses its existing coarse check.
- `projectTaskStatusActions.ts` checks parent update for mapping creation, phase copy and removal, update, replacement, deletion and reorder. Tenant status-library CRUD and ordering operate on reference data through coarse project permission.
- `ProjectService.ts` enforces scoped REST project and child writes inside its active transaction. The controller retains read decisions for subordinate projections. Bulk changes share the transaction and every target uses the same guarded update.

### Acceptance cases

| Test | Behavioral evidence |
|---|---|
| T001 | PostgreSQL read scope, denied project and child writes, authorized controls. `projectMutationRedaction.db.test.ts:421` |
| T002 | PostgreSQL candidate client and assignee denials, unchanged rows, permitted creation and patch. `projectMutationRedaction.db.test.ts:443` |
| T003 | Status operations propagate lookup faults. Real shared provider fault checks run in `projectReadAuthorization.ruleLoadFault.test.ts`. `projectStatusMappingMutationAuthorization.test.ts:98` |
| T004 | PostgreSQL picker and tree tests exercise restricted and unrestricted phases. `projectTreeProjection.authorization.test.ts` exercises dependent status labels and aliases. `projectMutationRedaction.db.test.ts:470` |
| T005 | Controller and PostgreSQL checklist tests cover hidden task, hidden relation, field redaction and full access. `projectMutationRedaction.db.test.ts:743` |
| T006 | Controller and PostgreSQL mapping tests cover full suppression, derived labels and unrestricted results. `projectMutationRedaction.db.test.ts:760` |
| T007 | PostgreSQL phase payload cases preserve identity, tenant and ownership. `projectMutationRedaction.db.test.ts:493` |
| T008 | PostgreSQL rejects foreign phase and task batches atomically and persists a safe batch. `projectMutationRedaction.db.test.ts:493` |
| T009 | PostgreSQL verifies zero rows across all eight template tables on both coarse and record-level denial. It also verifies cloning with redacted task details, assignments, checklist and dependency notes. Unit controls verify visible clone data and remapping. `projectMutationRedaction.db.test.ts:524` `projectMutationRedaction.db.test.ts:536` |
| T010 | PostgreSQL search tests cover positive and exclusion searches and hidden-field confidentiality. A phrase regression reproduces the case where a redacted subtitle separates adjacent visible text in the raw vector. The opt-in 10,000-row benchmark checks visible result counts. `projectActions.searchRedaction.db.test.ts:88` `projectActions.searchRedaction.db.test.ts:166` |
| T011 | PostgreSQL verifies operation-specific permissions, MSP and client behavior, transitions in both directions, and the effect of both classification columns on ticket-status denial. `projectMutationRedaction.db.test.ts:577` `projectMutationRedaction.db.test.ts:615` `projectMutationRedaction.db.test.ts:660` |
| T012 | PostgreSQL verifies equivalent hidden and missing results, authorized preflight and a changed decision in the write transaction. Core and ticket preflight tests also run. `projectMutationRedaction.db.test.ts:685` |
| T013 | Controller and PostgreSQL exercise all 14 mutation handlers with denied and permitted decisions and verify rows on refusal. `projectMutationRedaction.db.test.ts:773` |
| T014 | Eight handlers deny AlgaDesk and co-managed keys before action entry. PSA and representative client and asset bridge calls remain usable where entitled. `projectTemplatesApiKeyRoutes.test.ts:204` |
| T015 | PostgreSQL confirms the task stays in its original phase on a foreign phase patch. Dedicated move authorization tests cover both project decisions. `projectMutationRedaction.db.test.ts:421` |
| T016 | The contract follows local calls from 45 record mutations to the expected create, update or delete gate and rejects read-only assertions on those paths. Project deletion also checks update access for its dependent writes. The task status response test confirms both redaction sets and one read/update decision. `projectAuthorization.contract.test.ts:31` `projectTaskMutationBypassAuthorization.test.ts:244` |

### Verification

- Before editing, `npm -w packages/projects test -- --run src/lib/projectReadAuthorization.ruleLoadFault.test.ts src/actions/projectMutationAuthorization.test.ts src/actions/projectTaskMutationAuthorization.test.ts src/actions/projectTreeProjection.authorization.test.ts src/actions/projectTaskMoveAuthorization.test.ts` passed 132 tests in five files. The earlier work-order result of 47 is a historical run with an unspecified selection.
- `npm -w packages/projects test -- --run src/actions src/lib/projectReadAuthorization` passed 504 tests in 56 files. The server-unit shard passed 101 tests across the template routes, template actions, base API-key middleware, project response projection and controller parity suites.
- The auth preflight suite passed 12 tests. Core deletion validation and execution passed 25. The reference-data status unit suite passed its one test.
- The workspace PostgreSQL harness passed 39 tests across project mutations, search redaction, deletion foreign keys and the opt-in search benchmark. The focused acceptance file passed all 16 tests after adding the derived phase status and CRUD controls. It invoked the controller handlers in process.
- `npm -w packages/{authorization,auth,projects,reference-data} run typecheck` was run separately for each named workspace. The authorization and projects package builds also passed. Core has no `typecheck` script.
- The initial full server typecheck with a 10 GB V8 heap exhausted the heap before producing diagnostics. The successful reruns are recorded below.
- The benchmark used 2,500 fixture projects and 10,000 index rows. Median end-to-end times were 1,774 ms for the common query, 186 ms for the rare query and 109 ms for no match. Exclusion queries took 6,762–6,925 ms. This is a local measurement of the inherited projection path. The benchmark asserted visible result counts and hidden-field confidentiality.

The database runs used the workspace harness with `TEST_DB_PORT=5432` and the disposable `project_search_authorization_test` database. Set `PROJECT_SEARCH_BENCHMARK=1` and point `PROJECT_SEARCH_BENCHMARK_OUTPUT` outside the checkout when running the benchmark with the three regression files:

```sh
node scripts/run-workspace-db-tests.mjs projectMutationRedaction.db.test.ts projectActions.searchRedaction.db.test.ts projectDeletionForeignKey.db.test.ts projectActions.searchPerformance.db.test.ts
```

The workspace web service was already running when inspected. It and its auto-restarting watch unit were stopped for handoff. PostgreSQL stayed available. The test runs used no app server.

### Review follow-up

- F009 requires `project:create`, `project:read` and a readable record decision before cloning inside the transaction. The coarse and record-level denial cases check that every template table stays empty, including image associations.
- F011 uses the same policy in status CRUD and preflight. Existing role resolution through `hasPermission` and `checkMultiplePermissions` keeps its portal filtering. The interaction policy uses the licensed internal user predicate, consistent with the neighboring interaction settings actions. Some ticket lookups classify rows by either column, so status writes check both `status_type` and `item_type`. The standalone status actions refuse ticket classifications. Onboarding and its preflight share a deletion policy that admits an internal user with `ticket_settings:update` for a board-scoped ticket status. See `packages/tickets/src/actions/ticketBundleUtils.ts:77`.
- F016 enumerates 45 record mutations across projects, phases, tasks, checklists, ticket links, resource assignments, ordering, dependencies and status mappings. T016 follows local action helpers and checks the shared mutation path for each. The lazy tree bootstrap and tenant-wide catalogs retain separate guards. A task status regression verifies that the response omits both read-redacted and update-redacted fields after one decision pair.
- The focused TypeScript configuration extended `server/tsconfig.json` with only `projectTemplateActions.test.ts` and its imports and ambient declarations. The four reproduced diagnostics were resolved by completing the authenticated user and status fixtures and typing the Knex stub method. The focused compiler exited successfully.

### Review verification

- The projects action and shared authorization suites passed 550 tests in 56 files. The auth preflight and RBAC suites passed 15 tests. The reference-data workspace passed 40 tests. Its status fixtures now support the locked lookup and an authorized internal principal, and its tenant-scoping contract checks the transactional delete lookup.
- The server unit shard passed 101 tests across six files covering template routes and actions, API-key middleware, project response projections and controller parity. The focused server compiler passed again with the template action unit test, its imports and the server ambient declarations.
- `TEST_DB_PORT=5432 TEST_DB_NAME=project_search_authorization_test node scripts/run-workspace-db-tests.mjs projectMutationRedaction.db.test.ts` passed 23 PostgreSQL cases, including all 14 REST handlers in process. The earlier four-suite 39-case result includes the deletion foreign-key coverage.
- The phrase regression failed on the raw candidate query and passed after phrase matching moved to the projected vector. The workspace database harness reran the mutation acceptance, search redaction and performance suites with the revised query. All 34 tests passed.
- The 10,000-row benchmark rerun verified the candidate and projected statement labels, visible result counts, and hidden-field confidentiality. Median action times were 1,948 ms for the common query, 175 ms for the rare query, 102 ms for no match and 6,511–7,086 ms for exclusions.
- Auth, projects and reference-data each passed `npm -w packages/<workspace> run typecheck` and `npm -w packages/<workspace> run build`.
- `NODE_OPTIONS=--max-old-space-size=23000 npm -w server run typecheck` passed in 6m 8s with about 12.4 GiB peak resident memory. The final incremental run after the search change also passed in 1m 2s. A full Next build remains unverified.
- The acceptance tests used PostgreSQL and in-process handlers. The workspace source timer and Compose watch were stopped. The board auto-healed its registered `dev-server` even after the timer was stopped. The app container was stopped again. Only the captain or XO can disable the board service to keep it stopped.

### Authorization review corrections

- Search applies the shared projection policy to project, phase and task rows before deciding matches. Bare child-resource redactions and hidden identifiers suppress the corresponding rows. Project numbers and client names are projected before rebuilding the project subtitle. The PostgreSQL cases verify hidden names and descriptions, unaffected sibling results and hidden project identifiers. `projectActions.searchRedaction.db.test.ts:187`
- Template cloning checks task-resource and dependency descriptors before reading and copying those relations. The PostgreSQL cases verify zero rows for the redacted relation and successful copying of visible relations. `projectMutationRedaction.db.test.ts:572`
- Onboarding status deletion and preflight share the status deletion policy. The write locks its status before authorizing it. Board-scoped ticket statuses follow the internal principal and `ticket_settings:update` rule used by board status settings. Generic project and interaction status deletion uses the type-aware permission before dependency validation. The standalone status actions keep their board-settings refusal for ticket statuses. `rbac.ts:190` `preCheckDeletion.ts:111` `referenceDataActions.ts:783` `projectMutationRedaction.db.test.ts:713`
- The PostgreSQL mutation, search and benchmark suites passed 42 tests, including all 14 REST mutation handlers. The 10,000-row benchmark recorded median action times of 2,263 ms for the common query, 187 ms for the rare query, 107 ms for no match and 6,928–7,184 ms for exclusions. Search reuses projection policies for identical masks while retaining each project's individual authorization decision.
- The projects, auth and reference-data suites passed 550, 15 and 40 tests respectively. The selected server unit tests passed 101 cases and the onboarding shard passed 28. All three package typechecks and builds passed.
- The focused template-action TypeScript check and the final full server TypeScript check passed. The review corrections used the database harness and in-process tests without starting the app.

## Draft Implementation repair for PR #5113

The repair started from a clean checkout at `d9dbd042658f9d9dd3e80786756dc5aeda4d6c1e` on `codex/seattle-f9ada66a-c007-4c21-9617-8016036ec639`. The five board files for pl-787bf837 revision 1 were read in place. The previous implementation entries above describe historical revisions and runs.

### Direct regressions

| Path | Starting revision with the new tests | Repair |
|---|---|---|
| `getTaskChecklistItems` | Three failures. A hidden task, a hidden checklist relation and hidden item fields all returned the complete row. The unrestricted control passed. | Uses the project read decision and the same task and checklist descriptors as REST. Hidden tasks or collections produce an empty list in the action. Item masks omit restricted fields and retain visible fields. REST still returns 404 for a hidden task. |
| `updatePhase` | Two failures. Both read and update masks allowed the status edit but returned the stored phase name and description. | Projects the persisted row with the combined decision within the update transaction. The regressions verify the status change in PostgreSQL, the omitted response fields and the complete unrestricted response. The existing ownership and identity cases still check that rejected changes leave the row intact. |
| `searchProjectListIds` | One failure. The comment-only term `QuartzSemaphore` returned no result with a phase-description mask. The unrestricted and denial controls passed. | Reuses the shared predicate projection for the parent task and comment body. The comment body depends on `note` and `markdown_content`, matching the indexer. The query projects the copied task and project labels and excludes hidden comment rows before final vector matching. |

The baseline run reported 6 failures and 50 passes across the two PostgreSQL files. The search tests seed the indexed comment body directly, with tenant-scoped project, phase and task records. They inject record decisions and exercise PostgreSQL matching. The checklist and phase tests use published `selected_clients` bundles and the real bundle provider, with coarse project permissions available and each case rolled back. The comment fixtures keep copied labels in the index title and subtitle, where the production indexer puts them.

### Original findings and acceptance evidence

The feature-to-test mapping continues to cover all 14 source findings. The additional features are included with the related finding. The shared project boundary also has its own rule-fault and mutation-call-path coverage.

| Original finding | Features | Behavioral evidence |
|---|---|---|
| Candidate client and assignee | F001, F020 | T002 in `projectMutationRedaction.db.test.ts` covers denied and permitted candidate changes and create scope. |
| Child writes use update scope | F002, F015, F016, F019 | T001 and T015 in `projectMutationRedaction.db.test.ts` exercise source and destination scope. T016 in `projectAuthorization.contract.test.ts` follows mutation calls to the shared boundary. |
| Phase picker and project tree | F003, F018 | T004 in `projectMutationRedaction.db.test.ts` and `projectTreeProjection.authorization.test.ts` exercise hidden names, dependent statuses and visible controls. |
| Rule loading fails closed | F004, F015, F016 | T003 in `projectReadAuthorization.ruleLoadFault.test.ts` and `projectStatusMappingMutationAuthorization.test.ts` exercises shared and status-action failures. T016 checks kernel and call-site reuse. |
| Checklist and parent task | F005 | T005 in `projectMutationRedaction.db.test.ts` covers the REST handler and the direct server action, with full, partial and suppressed responses. |
| Status mapping | F006 | T006 in `projectMutationRedaction.db.test.ts` covers relation suppression and hidden derived labels. `apiProjectChildRedactionResponses.test.ts` exercises the REST projection. |
| Phase mutation ownership and response | F007 | T007 in `projectMutationRedaction.db.test.ts` covers denied ownership or identity changes and persisted visible edits with masked and unrestricted responses. |
| Structure mutation ownership | F008 | T008 in `projectMutationRedaction.db.test.ts` covers foreign IDs, atomic refusal and a valid same-project batch. |
| Template clone | F009 | T009 in `projectMutationRedaction.db.test.ts` checks empty template tables on refusal and authorized cloning of visible data. `projectTemplateActions.test.ts` covers visible data and remapping. |
| Project search | F010 | T010 in `projectActions.searchRedaction.db.test.ts` exercises the comment-only term, masked terms, visible siblings, phrases and exclusions. `projectActions.searchPerformance.db.test.ts` checks counts and confidentiality on 10,000 index rows. |
| Type-aware status CRUD | F011 | T011 in `projectMutationRedaction.db.test.ts` checks project and interaction permissions, type changes, both classification columns and ticket-status behavior. |
| Deletion preflight and delete | F012, F021 | T012 in `projectMutationRedaction.db.test.ts` checks metadata-free denial and transactional reauthorization. The auth preflight tests retain ticket coverage and `projectDeletionForeignKey.db.test.ts` checks database constraints. |
| REST mutation decisions | F013, F017 | T013 in `projectMutationRedaction.db.test.ts` exercises 14 in-process handlers with denied and permitted decisions and persisted-row checks. `projectAuthorizationParity.contract.test.ts` covers action selection. |
| Template route entitlement | F014, F022 | T014 in `projectTemplatesApiKeyRoutes.test.ts` checks eight handlers with AlgaDesk, co-managed and PSA API keys, with notes-route controls. |

### Reproduce the repair checks

Run from the repository root on the Seattle guest. Confirm that loopback port 5432 leads to the dedicated PostgreSQL instance and that the named database is disposable. The harness reads the workspace database credentials, sets `DB_NAME_SERVER` and `TEST_DB_NAME` to the same test database, and supplies the workspace DB Vitest config.

```sh
PROJECT_SEARCH_BENCHMARK=1 \
PROJECT_SEARCH_BENCHMARK_OUTPUT=/tmp/project-auth-repair-benchmark.json \
TEST_DB_PORT=5432 TEST_DB_NAME=project_search_authorization_test \
node scripts/run-workspace-db-tests.mjs \
  projectMutationRedaction.db.test.ts projectActions.searchRedaction.db.test.ts \
  projectDeletionForeignKey.db.test.ts projectActions.searchPerformance.db.test.ts

npm -w packages/projects exec -- vitest run src/actions src/lib
npm -w packages/projects exec -- vitest run src/components
npm -w packages/authorization exec -- vitest run
npm -w packages/auth exec -- vitest run preCheckDeletion rbac
npm -w packages/reference-data exec -- vitest run
npm -w server exec -- vitest run projectTemplateActions.test.ts \
  projectTemplatesApiKeyRoutes.test.ts middleware.apiKeyAuth.test.ts \
  apiProjectChildRedactionResponses.test.ts apiProjectRedactionResponses.test.ts \
  projectAuthorizationParity.contract.test.ts authorizationKernel.test.ts \
  recordProjectionPolicy.test.ts projectTaskChecklistItemRoute.test.ts \
  projectTaskWriteEntryPoints.contract.test.ts projectTemplates.contract.test.ts \
  projectRecord.test.ts readAuthorizationCoverage.contract.test.ts searchAuthorizationRegression.test.ts

for workspace in authorization auth projects reference-data; do
  npm -w "packages/$workspace" run typecheck || exit 1
  npm -w "packages/$workspace" run build || exit 1
done
NODE_OPTIONS=--max-old-space-size=23000 npm -w server run typecheck
```

### Repair verification results

- The project action and library shard passed 796 tests in 85 files and the project component shard passed 400 in 60. Authorization passed 378 in 34 files. The auth preflight and RBAC shard passed 15 in two files. Reference data passed 40 in 10 files. The server shard passed 237 in 14 files, including the added comment projection cases and the REST projection and authorization contracts.
- Authorization, auth, projects and reference-data passed typecheck and build. The full server TypeScript check passed with a 23,000 MB V8 heap. The full Next.js build remains unverified.
- The default-planner harness passed all 69 functional cases (35 mutations, 21 search redaction and 13 deletion foreign-key cases). The benchmark case was canceled after a single projected query ran for 291 s, so the default run exited with one failed case and did not produce complete medians.
- On the same 10,000-row fixture, a paired `EXPLAIN (ANALYZE, BUFFERS)` for the exclusion-only projected SQL took 35.86 s at `d9dbd04265` and 36.33 s with the repair. Both plans performed 10,000 repeated scans through tenant-only indexes on projects, tasks and phases. The 1.3% difference in that single paired measurement does not explain the large slowdown from the older benchmark, whose plan used composite key lookups. These are projected statement times, without candidate lookup or authorization.

- The four-suite retry passed all 70 cases, including the 10,000-row benchmark. To reproduce it, run the PostgreSQL command above with `PGOPTIONS='-c enable_nestloop=off -c jit=off'` for the test process. PostgreSQL server settings were left alone. Median action times were 1,959 ms for common, 156 ms for rare, 109 ms for no match, 6,630 ms for mixed inclusion and exclusion, and 7,153 ms for exclusion only. Result counts were 625, 1, 0, 625 and 1,250. The session override makes these timings diagnostic. They do not establish default-planner latency for the repaired revision.

### Prepare Human Review

Verify the served commit against the published repair SHA before collecting live evidence. The prior guide at `http://100.103.30.10:3101/index.html` covers `d9dbd04265`. A readiness response alone establishes service availability, so use the workspace supervisor's source status to pin the served revision.

Start with two permitted actors, one unrestricted and one with a project read or update mask, and a third actor outside the update or delete scope. Seed a project with a phase whose name and description can be masked, a task with identifiable checklist text, and a distinct term that appears only in an indexed task comment. Reproduce the checklist, phase response and comment-search cases above. Include the visible phase write and confirm its persistence, the masked read and search controls, and the denied actions in the UI. Capture the REST checklist 404, empty collection and projected fields, along with the REST mutation refusal under a narrower action scope.

Attach a repeatable HTML walkthrough for the repair SHA with the fixtures, actor permissions, navigation, actions and expected outcomes. Include candidate project changes, the phase picker and tree, structure ownership, template clone and entitlement, status management, deletion and metadata concealment, REST authorization and affected UI denial handling. Browser behavior, live indexing of new comments and rendering of masked fields remain for that review. Draft Implementation used PostgreSQL and in-process handlers without starting the application or switching server modes.

### Comment search authorization follow-up

At `e32e473fbe`, a PostgreSQL fixture with a real comment, thread and indexed body still returned the project when the caller held `project:read` and lacked `project_task:read`. The new task-read assertion failed while the other 21 search cases passed.

Project list search now requires the same coarse task-read permission as native comment reads. Its final projected query admits comment rows through the current comment, owning task, thread and root. It checks the native audience with the shared SQL visibility predicate and resolves staff, requester and governed seat readers through the shared reader admission. When the workspace uses tracked co-managed collaboration, the comment relation also requires native session and task admission. Ordinary project hits still use the project decision when comment admission fails.

The search branch of `redactionsBlockTaskComments` permits a phase-only mask because phase columns do not supply the comment body or its copied task and project labels. The native comment endpoints keep the existing conservative guard over the complete response and mutation inputs. Search also applies the task-identity and comment-body projection checks. Indexed ACLs continue to constrain candidate lookup. Final matching requires current audience and ownership, so an old ACL entry cannot keep a private or deleted comment searchable.

The PostgreSQL search cases use actual `project_task_comments` and `comment_threads` rows, indexed text, and injected project decisions and coarse permissions. A real seat arrangement and resolver subject exercise private, shared-IT and requester audiences for a governed reader. The fixture changes a thread's audience and tombstones a comment with the old index entry still present. It checks that an unrelated phase mask preserves admitted comments, hidden content suppresses them, and ordinary project hits survive. The co-managed case enables the capability, sets the workspace product and uses an absent session to exercise the native admission denial. That case does not verify a successful live session.

Use the four-file PostgreSQL command above with `PGOPTIONS='-c enable_nestloop=off -c jit=off'` and a fresh benchmark output path. For the focused regressions, omit the planner settings and run only `projectActions.searchRedaction.db.test.ts`. The existing benchmark uses a description-mask policy and synthetic index rows. It checks ordinary search performance and result counts under that policy. The separate real-thread fixtures exercise comment admission.

The human walkthrough should additionally compare a project-only hit with a comment-only hit for a reader lacking task read, then check the same comment after a thread audience change. Verify the served review revision before collecting evidence. No app server startup or browser verification was used for this follow-up.

The comment-specific unit checks run in process:

```sh
npm -w packages/projects exec -- vitest run taskCommentAuthorization.test.ts \
  projectTaskCommentActions.authorization.test.ts projectActionsTenantScoped.contract.test.ts
npm -w server exec -- vitest run projectTaskCommentService.authorization.test.ts \
  projectTaskCommentRoutes.test.ts projectTaskCommentRestRedaction.test.ts \
  projectAuthorizationParity.contract.test.ts apiProjectChildRedactionResponses.test.ts \
  readAuthorizationCoverage.contract.test.ts searchAuthorizationRegression.test.ts
npm -w packages/projects run typecheck && npm -w packages/projects run build
NODE_OPTIONS=--max-old-space-size=23000 npm -w server run typecheck
```

The final four-suite run passed 72 PostgreSQL cases, including 23 search cases and the 10,000-row benchmark. With the session planner settings above, median action times were 2,231 ms for common, 145 ms for rare, 106 ms for no match, 6,700 ms for mixed inclusion and exclusion and 6,642 ms for exclusion only. Counts were 625, 1, 0, 625 and 1,250. Default-planner latency remains unverified.

The broad projects unit run passed 1,197 tests. The final focused authorization and tenant-scope rerun passed 28, and the server comment, projection and authorization shard passed 31. The projects package typecheck and build and the full server TypeScript check passed. The full Next.js build remains unverified.

### Shared comment read eligibility and session recheck

Native comment reads and project search now consult the same projection policy for the parent project and task identity, comment body, thread audience and exposed metadata. Phase and checklist description restrictions leave comment sources visible. Masks on comment text, author, reactions, thread audience or the parent task deny both reads and search. This replaces the search-only phase exception documented in the previous follow-up. Create, update, delete and react retain their existing authorization guard.

REST comment lists now forward governed-reader and principal information to the native audience filter. The PostgreSQL regressions compare the native list with comment-only project search on actual comment and thread fixtures. They also verify that a governed seat can read admitted threads and cannot read private ones.

Search retains admission handles and rechecks the co-managed session after the match query. An expiry removes comment-derived matches while preserving ordinary project matches, even when the same project matched through both sources. The PostgreSQL test mocks the native session admission handle, verifies that PostgreSQL has returned the match query, then rejects the recheck with the native authorization error. The comment and project matches themselves use real rows. Native admission keeps its transaction-held locks, and the recheck uses the parent transaction after the admission savepoint has closed.

Run the focused PostgreSQL search case with `TEST_DB_PORT=5432 TEST_DB_NAME=project_search_authorization_test node scripts/run-workspace-db-tests.mjs projectActions.searchRedaction.db.test.ts`. The full four-file command above still uses the session planner settings for the benchmark. The reviewer should first compare phase and checklist mask results, then check hidden author or thread metadata and the co-managed expiry behavior. No application server startup or browser verification was used.

The focused PostgreSQL search run passed 27 cases. The final four-suite run passed 76 cases, including the 10,000-row benchmark with the existing session planner settings. Median action times were 1,694 ms for common, 156 ms for rare, 100 ms for no match, 7,296 ms for mixed inclusion and exclusion and 7,706 ms for exclusion only. Result counts were 625, 1, 0, 625 and 1,250. Default-planner latency remains unverified.

The focused projects authorization and tenant-scope shard passed 29 tests. The final REST comments shard passed 18, including governed-reader forwarding. The projects package build, projects and co-managed typechecks, and full server TypeScript check passed. The co-managed package has no standalone build script. The full Next.js build remains unverified.

## Project update response repair

The repair started at `1be3c48cf25478f0aaf4b4f8663b43dee432a8c1` on PR #5113. The F001–F022 and T001–T016 mappings above continue to apply. The additional PostgreSQL cases extend F001/F020 (T002) and F013/F017 (T013).

- `updateProject` keeps the stored and candidate decisions, including their read and update masks, and projects the final model response after response enrichment. A permitted client change can introduce new restrictions and still retain restrictions from the stored project.
- The REST project service carries each row's stored and candidate projections from its locked write. The controller combines these with its own read gate before serializing single updates, bulk updates, assignments and status updates. Each bulk result carries its own decisions and uses its project ID to look up its read gate. The response contains the projected row. Status restrictions also cover completion history.
- PostgreSQL tests use published bundles for ordinary masks and a test-only kernel resolver for record-dependent masks. The latter makes a client or assignee change produce a different decision without changing production permissions. The tests call the actual action or REST controller and query the persisted row separately.

### Prepare Human Review

Pin the served revision to the PR repair commit before collecting evidence. Use a disposable review tenant and three projects across two clients. Give two internal users identical coarse project permissions. Set the delivery-team user's published project read rule to admit both clients and mask `projects.description` and `project_phases.phase_name`. Limit that user's update and delete rules to one client. Leave the control user unrestricted. The shipped Project Delivery Team starter bundle defines an own-or-assigned read rule, so use a review bundle with explicit read, update and delete rules. Give both users the normal child read permissions for the fixtures. Seed a project under each client with a phase, task and checklist. Give the denied project's description a unique indexed term and its visible name a different term. Seed an unused open project status for the status deletion check.

1. In `/msp/projects`, search for the visible name and the description-only term with each account. The restricted reader should see the visible match and receive zero matches for the hidden term. In project details and the phase picker, verify the masked values and compare the control account.
2. On the out-of-update-scope project, try the list-row Edit action and phase, task and checklist edits from `/msp/projects/<projectId>`. Record the screen's handling of each refusal or disabled control. Compare the project and child rows before and after in PostgreSQL, querying by tenant and fixture IDs. In the same session, edit a visible field on the in-scope project and verify persistence. Repeat an out-of-scope edit with the control user and verify it now persists.
3. From the project list, open Delete on the read-visible project outside delete scope. Check that preflight refuses deletion without dependency counts, the UI communicates the refusal, and the project and its children remain. For tenant-wide status preflight use a settings viewer without coarse `project:update`, since per-project scope does not govern the tenant status library. Open **Project statuses** at `/msp/settings/projects?section=project-statuses`, try deleting the unused open status, and check that preflight refuses without revealing dependencies and the row remains. Compare preflight with the control user.
4. Start the code review with the permitted client transition and mixed-mask bulk response cases in `projectMutationRedaction.db.test.ts`. Run the mutation suite below as the reproducible fixture for record-dependent masks, then inspect which fields survive on each response and check the row assertions. Keep the existing walkthrough and the original finding-to-test mapping with the new evidence.

The 10,000-row search comparison still needs normal-planner evidence. The previous default-planner run was canceled after 291 seconds in a projected query. Earlier full-size results used session planner overrides. Run the same benchmark file and fixture settings on the repair and a comparable base. The repair's parent is suitable for isolating this repair. Copy only the benchmark file to the base if needed to run the same phrase and count checks. Use freshly provisioned, equally migrated disposable databases on the same PostgreSQL version with equivalent settings, statistics and host resources. Run serially and save outputs under different names.

```sh
env -u PGOPTIONS PROJECT_SEARCH_BENCHMARK=1 PROJECT_SEARCH_BENCHMARK_PROJECTS=2500 \
  PROJECT_SEARCH_BENCHMARK_OUTPUT=/tmp/project-search-normal-repair.json \
  TEST_DB_PORT=5432 TEST_DB_NAME=project_search_review_test \
  node scripts/run-workspace-db-tests.mjs projectActions.searchPerformance.db.test.ts
```

Compare `searches.*.actionMs`, `actionMedianMs` and `resultCounts` in the two reports. The expected 2,500-project fixture counts are 625 common, 1 rare, 0 no match, 1,250 phrase, 625 inclusion with exclusion and 1,250 exclusion only. Check the recorded PostgreSQL settings, including `enable_nestloop` and `jit`. If either run times out, retain the last case reached and investigate the plan. Investigate and repair material latency regressions or wrong counts before accepting the review.

### Verification

The workspace runner used two freshly cloned disposable databases on loopback PostgreSQL. Both were dropped after the runs. The source test database and the workspace application database were left in place.

```sh
TEST_DB_PORT=5432 TEST_DB_NAME=project_update_response_repair_test \
  node scripts/run-workspace-db-tests.mjs projectMutationRedaction.db.test.ts \
    projectActions.searchRedaction.db.test.ts projectDeletionForeignKey.db.test.ts

npm -w packages/projects exec -- vitest run src/actions src/lib
npm -w packages/projects exec -- vitest run src/components
npm -w packages/authorization exec -- vitest run
npm -w packages/auth exec -- vitest run preCheckDeletion rbac
npm -w packages/reference-data exec -- vitest run

npm -w server exec -- vitest run projectTemplateActions.test.ts \
  projectTemplatesApiKeyRoutes.test.ts middleware.apiKeyAuth.test.ts \
  apiProjectChildRedactionResponses.test.ts apiProjectRedactionResponses.test.ts \
  projectAuthorizationParity.contract.test.ts authorizationKernel.test.ts \
  recordProjectionPolicy.test.ts projectTaskChecklistItemRoute.test.ts \
  projectTaskWriteEntryPoints.contract.test.ts projectTemplates.contract.test.ts \
  projectRecord.test.ts readAuthorizationCoverage.contract.test.ts \
  searchAuthorizationRegression.test.ts projectTaskCommentService.authorization.test.ts \
  projectTaskCommentRoutes.test.ts projectTaskCommentRestRedaction.test.ts restReadRedaction.test.ts

for workspace in authorization auth projects reference-data; do
  npm -w "packages/$workspace" run typecheck || exit 1
  npm -w "packages/$workspace" run build || exit 1
done
npm -w server exec -- next typegen
NODE_OPTIONS=--max-old-space-size=23000 npm -w server run typecheck
```

- Before the repair, the mutation suite had 7 failures and 36 passes. Permitted writes reached PostgreSQL and the action or REST response still returned restricted direct fields, assignee names or completion history. The final PostgreSQL run passed 83 tests across mutation redaction (43), search redaction (27) and deletion constraints (13). A refused later candidate in a bulk operation rolled back the earlier write.
- Projects passed 798 action and library tests and 400 component tests. Authorization passed 378, auth preflight and RBAC passed 15, and reference data passed 40. The server authorization, projection, template and REST shard passed 581 in 18 files. All four package builds and typechecks, Next.js route type generation, and the full server TypeScript check passed.
- The benchmark smoke run used 1,000 projects and 4,000 index rows with the session override `PGOPTIONS='-c enable_nestloop=off -c jit=off'`. It passed with counts of 250 common, 1 rare, 0 no match, 500 phrase, 250 inclusion with exclusion and 500 exclusion only. This run verifies the benchmark cases, including the added phrase measurement. Full-size default-planner timings are pending.
- The app container was running at the first check and was stopped before tests. External workspace reconciliation restarted it at 09:42:01 UTC and it was stopped again by 09:42:37 UTC. Verification used in-process handlers and isolated PostgreSQL without live browser or HTTP testing.
- The standalone Community Edition production build (`USE_PREBUILT=true EDITION=community NEXT_PUBLIC_EDITION=community npm -w server run build:turbo`) exited 1 during Turbopack module tracing. The trace from `packages/jobs/src/lib/migrations/conversionWorker.ts` tried to enumerate the workspace's protected `secrets/tenants` directory and received `EACCES`. The full production build remains unverified.

### Mixed-case project UUIDs

PostgreSQL returns canonical lowercase project UUIDs. The update controller now lowercases validated route and bulk IDs before lookup and uses the same form for returned identities. Bulk authorization gates are keyed by project ID and each write retains its own projection. An unexpected result ID still returns 404.

At `6027ca77baaef0656900e048c24c2579573b74ab`, all four mixed-case regression cases wrote their intended changes and then returned 404. The 43 lowercase and existing controls passed. The repaired cases verify HTTP 200, independent PostgreSQL persistence, and distinct masks in a batch containing lowercase and mixed-case IDs.

```sh
TEST_DB_PORT=5432 TEST_DB_NAME=project_update_uuid_repair_test \
  node scripts/run-workspace-db-tests.mjs projectMutationRedaction.db.test.ts \
    projectActions.searchRedaction.db.test.ts projectDeletionForeignKey.db.test.ts
npm -w server exec -- vitest run restReadRedaction.test.ts \
  apiProjectRedactionResponses.test.ts apiProjectChildRedactionResponses.test.ts \
  projectAuthorizationParity.contract.test.ts authorizationKernel.test.ts
NODE_OPTIONS=--max-old-space-size=23000 npm -w server run typecheck
```

All 87 PostgreSQL cases and 352 REST projection and authorization cases passed. The focused mutation rerun passed all 47 cases. The server TypeScript check passed. The disposable database was dropped and the app container stayed stopped.

## REST child response and lock-order repair

This round started at `e920cfa77d55cf2da5703ce84be5f223e0d0dddf` on PR #5113. The existing F001–F022 and T001–T016 mapping still applies. The regression cases in `projectMutationRedaction.db.test.ts` extend F002, F005, F007, F008, F013, F015–F017 and F019.

- The baseline reproduced 12 disclosures across phase, task and checklist POST and edit handlers. Each affected case independently read the saved description from PostgreSQL and found it in the JSON response under an update-only or combined mask. The 105 read-only, unrestricted, denial and existing database cases passed.
- With two independent PostgreSQL transactions and an observed wait from `pg_blocking_pids`, the baseline produced SQLSTATE `40P01` for structure versus the task action, REST task edit and REST phase edit. The existing phase action already serialized successfully.
- Each REST child write retains the read and update projections obtained on the locked project. The controller applies those decisions and its existing read gate through `reprojectUnderDecisions` using the phase, task or checklist source descriptor. Success statuses, concealment behavior and trusted direct-service return types are preserved. Decisions stay in the service-to-controller result.
- The affected writers resolve ownership without child locks, authorize the locked project, then lock and recheck phases, tasks and checklist rows as needed. Structure locks the addressed phases first and then locks the tasks under their resolved phase IDs. Task and checklist moves authorize both projects in UUID order and revalidate both sides. REST bulk project updates lock in UUID order and keep the input write and response order.
- The PostgreSQL overlap cases assert both authorized edits survive on the original parent and reject a structure command containing a foreign task. Separate REST cases commit a change of task parent or project client while the writer waits and verify the resulting 404 or 403 and unchanged task content.

### Prepare Human Review

Review the six child write responses and the overlapping structure/child edits first. Run the PostgreSQL mutation suite below and inspect the independent database row assertions. For a live walkthrough, pin the running revision to the published repair and reuse the route and fixture instructions above. Verify the visible write survives, update-only and combined masks hide the appropriate response fields, and denied writes leave the rows intact.

#### Stored-vector versus projected project search

Use `0b01336f9631253be710c2fae29dff06ec2d156f` as the stored-vector baseline. It is available in Git and its `searchProjectListIds` matches `si.search_vector` and filters project admission afterward. The repaired revision uses a candidate query and a `searchable_with_vector` relation that matches rebuilt `effective_search_vector` values. Verify those functions with `git show <revision>:packages/projects/src/actions/projectActions.ts`. The `6027ca77ba` versus `e920cfa77d` comparison uses identical search implementations and does not measure the projection change.

Use the baseline-worktree layout from `docs/evidence/project-search-performance-2026-11-23/README.md` and the same current `projectActions.searchPerformance.db.test.ts` file on both revisions. Copy the harness only. Keep each checkout's source and compatible dependencies. On Seattle, use two equally migrated disposable databases on PostgreSQL at `127.0.0.1:5432` and provide the baseline checkout access to the same workspace database secret files used by the current harness. Run serially on a quiet host with no competing image builds. Remove session planner overrides and verify both JSON reports agree on PostgreSQL version, index definitions and normal planner settings, including nested loops and JIT. In each checkout run:

```sh
env -u PGOPTIONS PROJECT_SEARCH_BENCHMARK=1 PROJECT_SEARCH_BENCHMARK_PROJECTS=2500 \
  PROJECT_SEARCH_BENCHMARK_OUTPUT="/tmp/project-search-${REVIEW_VARIANT}.json" \
  TEST_DB_PORT=5432 TEST_DB_NAME="project_search_${REVIEW_VARIANT}_test" \
  node scripts/run-workspace-db-tests.mjs projectActions.searchPerformance.db.test.ts
```

Set `REVIEW_VARIANT` to `stored_vector` or `projected` before each run. The fixture has four index rows per project and uses the same selected-client policy and hidden description distribution on each revision. The harness warms each query once and records three end-to-end samples, counts and per-statement plans. Compare `searches.*.actionMs`, `actionMedianMs` and `resultCounts` for common, rare, phrase, mixed inclusion/exclusion and exclusion-only searches. Expected projected counts are respectively 625, 1, 1,250, 625 and 1,250, with zero for no match. Baseline matches can reflect raw hidden text. Exclusion counts may also coincide because a different index row for the same project can match. Use the functional search suite for the controlled hidden-field differences.

Investigate the previously observed roughly seven-second phrase and exclusion cases using the captured candidate and projected SQL plans. Compare actual row counts, loops, buffers, vector reconstruction work and JIT overhead. Repeat the timed runs under the same default settings after investigating a material slowdown, and retain both attempts and result counts. Keep tuned-planner smoke timings labeled separately. Drop only the two disposable databases and remove the temporary checkout after saving the reports.

#### Shipped Project Delivery Team and narrower-edit fixture

The shipped definition lives in `packages/authorization/src/bundles/starterBundles.ts`. It uses an open baseline and one `project:read` rule with `own_or_assigned`. Both project record contexts use `assigned_to` for this rule. The bundle adds no update or delete narrowing. Coarse permissions, product entitlement, candidate read and update admission, and the ordinary dependency checks still apply.

A read-only PostgreSQL inspection in this round confirmed the existing Delivery Review fixture's four coarse project grants (read, create, update and delete), two-client read rule masking `projects.description`, and one-client update and delete rules. Aster Review Delivery and Birch Review Delivery both had a null project assignee. The shipped bundle was absent in that fixture tenant. Retrieve the existing project and actor IDs from `~/review-evidence/f9ada66a-c007-4c21-9617-8016036ec639/e920-fixture-ids.json`. The accompanying `review-e920cfa7.html` contains its earlier walkthrough and reset record.

In a disposable tenant, install or publish the shipped starter definition exactly as defined and assign it alone to a separate internal test user. Give that user the same coarse project and child permissions as Delivery Review. Create an assigned and an unassigned project under the same client, each with a phase, task and checklist. Also create separate deletable copies without external dependencies. Repeat the comparison with the existing narrower-edit fixture (Aster in scope, Birch outside update/delete scope), and with the unrestricted QA control. Verify active bundle assignments, published rules, roles and permissions for the actual session and delegated API-key principal before recording outcomes. Keep the fixture key and credentials out of the evidence.

| Check | Expected with shipped bundle | Expected with narrower-edit fixture |
| --- | --- | --- |
| Read assigned and unassigned projects | Assigned project is visible. Unassigned project is concealed. | Aster and Birch read within their client scopes and both descriptions are masked, irrespective of assignee. |
| Edit project name and phase, task and checklist fields | Assigned-project edits save with coarse grants. Unassigned edits are refused by the read gate. | Aster edits of visible fields save. A write naming a hidden field is refused and changes nothing: the read rule masks `projects.description`, so submitting it on Aster returns 403 over REST. Birch project and child edits are refused by update scope. |
| Reassign project to another internal user | Reassignment away from self is refused if the candidate would no longer be own-or-assigned. | Aster can be reassigned within its permitted client if otherwise eligible. Birch remains outside update scope. |
| Delete or run deletion preflight | An assigned, deletable fixture can be removed. An unassigned fixture is concealed before dependency metadata is evaluated. | Aster can be removed when dependency checks pass. Birch refusal carries no dependency metadata. |
| Connected-app writes | Repeat project and child updates with the test user's delegated API key. Check product entitlement and coarse grants first. The same record and candidate checks apply. | Aster writes of visible fields save and the response stays masked. Aster writes naming a hidden field (for example `description` on the project) return 403 with the row unchanged. Birch writes are refused and leave no changes. |

Verify each outcome independently in PostgreSQL using tenant and fixture IDs. Snapshot project name, client and assignee plus phase, task and checklist values before editing. Read those rows after the response to check persistence or exact equality after denial. For deletion use separate copies and verify row presence or removal. Record observed HTTP status, projected fields, UI behavior and database results separately from the expectations above. Restore any edits to the shared fixtures from the snapshot and confirm the original Aster and Birch values. Revoke disposable keys and remove the temporary projects, users, bundle assignments and tenant. No shipped-bundle browser or connected-app walkthrough was performed in this round.

### Draft Implementation verification

```sh
TEST_DB_PORT=5432 TEST_DB_NAME=project_child_authorization_repair_test \
  node scripts/run-workspace-db-tests.mjs projectMutationRedaction.db.test.ts \
    projectActions.searchRedaction.db.test.ts projectDeletionForeignKey.db.test.ts \
    taskDescriptionUploads.db.test.ts stagingTaskDelete.db.test.ts

npm -w server exec -- vitest run restReadRedaction.test.ts apiProjectRedactionResponses.test.ts \
  apiProjectChildRedactionResponses.test.ts projectAuthorizationParity.contract.test.ts \
  authorizationKernel.test.ts projectTaskDescriptionReplacement.test.ts \
  projectCompletionWriters.contract.test.ts projectTemplatesApiKeyRoutes.test.ts
npm -w packages/projects exec -- vitest run src/actions src/lib src/models

for workspace in authorization auth projects reference-data; do
  npm -w "packages/$workspace" run typecheck && npm -w "packages/$workspace" run build || exit 1
done
NODE_OPTIONS=--max-old-space-size=23000 npm -w server run typecheck
```

- The five PostgreSQL suites passed 300 cases (84 mutation, 27 search redaction, 13 deletion foreign keys, 170 description uploads and 6 staging deletions). The earlier three-suite run passed 123 cases in each of three consecutive runs. The additional waiting-writer regression switched to a client that redacts task descriptions while retaining update access. The edit persisted and the response applied the new transaction-time read mask.
- The REST shard passed 392 tests across eight files. The projects action, library and model shard passed 822 tests across 92 files.
- The standalone CE Turbopack build used `USE_PREBUILT=true EDITION=community NEXT_PUBLIC_EDITION=community` and an isolated `NEXT_DIST_DIR`. It exited 1 during tracing from `packages/jobs/src/lib/migrations/conversionWorker.ts` when reading `secrets/tenants` returned EACCES. Secret permissions remain intact. The temporary output directory was removed.
- The app was running at entry and was stopped before regression execution. External reconciliation restarted it at 10:45:35 UTC and it was stopped again at 10:48:13 UTC. Draft Implementation performed no app startup, supervisor mode switch, managed rebuild or live browser verification.
- The final core PostgreSQL rerun passed 124 tests. Builds and typechecks passed for authorization, auth, projects and reference-data. The full server typecheck passed with the 23,000 MB V8 heap.
- Both disposable repair databases were dropped and verified absent. The tracked plan's source findings match the starting revision byte for byte. The prior review fixtures were inspected read-only and retained.

### Task ownership recheck after review

At `81a31851cf`, all four waiting writers changed persisted rows after the original project lock was released and the task had moved outside the caller's update scope. The baseline PostgreSQL cases exercised single reorder, batch reorder, team assignment and team removal. The four contemporaneous in-scope controls and 84 existing mutation cases passed.

These writers and task status edits now resolve the owner, authorize the locked project, and lock and recheck the phase and task before any dependent write. Batch reorder validates every task before renumbering any of them. Team removal computes whether to clear the primary agent from the locked task. The PostgreSQL controls include a concurrent primary-agent change on an in-scope task, a partially moved batch, and a status change. The suite observes each writer waiting on an independent PostgreSQL connection and verifies task and resource rows after commit.

The mutation, search-redaction and deletion suites passed 135 PostgreSQL tests in each of two final runs. The five REST authorization and projection files passed 352 tests. The projects action, model and library suites passed 822 tests. The projects package build and typecheck and the full server typecheck passed. The disposable PostgreSQL database was dropped and the app remained stopped for this follow-up.

### Projected project search latency repair

F010 and T010 cover this round. Benchmarked revisions were stored-vector `0b01336f9631253be710c2fae29dff06ec2d156f`, projected `b9ea911ea9d9c74b491d083ef62af0a6bb152cbb`, and final repair `01796ae988459e23e6a9804cd8fc478fe64fa0d7`. The app was stopped for the serial quiet runs. An earlier projected run overlapped an external app restart and is saved as `projected-contended.json`.

Each run used the same benchmark harness, 2,500 projects, 10,000 index entries, and the same selected-client rule with project and task description masks. PostgreSQL 15.19 reported identical index definitions, extension versions, migration counts, planner and JIT settings across the three isolated databases. Nested loops and JIT were enabled. The rare and mixed plans did not invoke JIT. Every query ran one warmup and three measured repetitions. The harness supplies coarse RBAC and the caller at the action boundary, then runs real subject, bundle and record evaluation.

| Query | Results | Stored-vector action ms | Projected action ms | Repaired action ms |
| --- | ---: | ---: | ---: | ---: |
| `commonamber` | 625 | **2756.5** (2756.5, 2749.1, 2770.2) | **1923.1** (1923.1, 1878.7, 2047.9) | **279.4** (285.9, 279.4, 265.3) |
| `rarezircon` | 1 | **94.1** (92.4, 94.1, 94.8) | **213.4** (230.8, 201.9, 213.4) | **165.8** (165.8, 166.7, 162.8) |
| `nevermatchingtoken` | 0 | **91.8** (89.7, 91.8, 95.6) | **103.0** (107.8, 103.0, 99.8) | **98.4** (98.4, 97.9, 107.5) |
| `"search performance fixture"` | 1,250 | **10936.5** (10936.5, 10783.5, 10987.6) | **7020.7** (7020.7, 7049.7, 6868.9) | **381.9** (386.4, 376.8, 381.9) |
| `commonamber -hiddenamber` | 625 | **2890.4** (2961.6, 2890.4, 2774.6) | **6672.4** (6966.5, 6565.0, 6672.4) | **390.6** (397.7, 367.7, 390.6) |
| `-hiddenamber` | 1,250 | **11415.2** (10687.2, 11929.1, 11415.2) | **6787.8** (6748.3, 7309.8, 6787.8) | **386.7** (387.4, 382.8, 386.7) |

The action columns show the median followed by the three samples in run order.

| Query | Stored-vector SQL ms | Projected candidate + match SQL ms | Repaired candidate + match SQL ms | Projected/repair decisions |
| --- | ---: | ---: | ---: | ---: |
| `commonamber` | 1278.7 | 85.5 + 189.1 | 75.0 + 158.2 | 625 / 625 |
| `rarezircon` | 86.1 | 90.8 + 97.5 | 89.8 + 45.2 | 1 / 1 |
| `nevermatchingtoken` | 85.4 | 105.2 | 93.8 | 0 / 0 |
| `"search performance fixture"` | 4919.2 | 45.8 + 279.2 | 42.0 + 248.5 | 2,500 / 2,500 |
| `commonamber -hiddenamber` | 1317.4 | 44.7 + 334.6 | 41.6 + 243.4 | 2,500 / 2,500 |
| `-hiddenamber` | 4894.6 | 48.2 + 269.7 | 44.1 + 239.5 | 2,500 / 2,500 |

The SQL columns are per-statement medians from separate replays. Baseline SQL returned 625, 1, 0, 2,500, 625, and 2,500 distinct candidate IDs in the displayed order. The projected traces evaluated every loaded candidate ID. Phrase and exclusion queries continued to admit 2,500 candidates and allowed 1,250 before visible-content matching.

| Mixed-query action stage | Projected ms | Repaired ms |
| --- | ---: | ---: |
| Candidate SQL | 49.0 | 50.4 |
| Project loading | 10.7 | 17.8 |
| Subject and kernel setup | 4.4 | 2.9 |
| Record decisions | 6312.5 | 53.2 |
| Field projection | 8.1 | 4.8 |
| Comment admission | 1.7 | 2.5 |
| Projected SQL | 350.5 | 237.7 |
| Session recheck | 0.0 | 0.0 |
| Result processing | 0.6 | 1.0 |

The separate action traces time stages at their call sites and count Knex query events from the nested action transaction. The remaining time includes coarse permission stubs, transaction overhead, and SQL preparation. Subject setup issued one query each for roles, teams, reports, and the tenant policy probe. The decision stage then queried roles, teams, published assignments, and rules 2,500 times each. The cache stored only finished results, so every concurrent decision launched its own lookup. After the repair, each of those four queries runs once per request. Comment admission made one seat lookup on both revisions. This fixture has no active tracked comment session, so the post-match check took under 0.1 ms. The tracked-session redaction test covers the live recheck.

The projected authorization sweep took 6,661.6, 74.7 and 43.4 ms. It kept one decider across repetitions, so only the first sample included the concurrent cache misses. Every action creates a fresh decider and incurred that first-load cost. Repaired sweep samples were 110.4, 81.9 and 48.4 ms. The repaired cache shares pending loads by the existing keys, propagates rejection to waiting decisions, and evicts the pending entry so a subsequent lookup can retry. Resolved role and bundle inputs are request-local. Record scope and field masking still apply individually. Locking bundle reads continue to bypass the cache.

For `rarezircon`, the stored-vector index scan visited 10,000 rows, passed four into the joins, and used 2,743 shared buffer hits in the full plan. It matched the stored vector directly. The projected candidate lookup passed the same four rows and found one owner, but performed 2,499 correlated project-number index probes. The projected match passed all 10,000 index rows into left joins, then discarded 9,996 at the owner filter and accounted for 102,518 shared buffer hits. The repair scans tenant-scoped project numbers once as a membership subquery. Candidate lookup hits fell from 10,019 to 2,651. The projected index scan removes 7,497 irrelevant direct-owner rows before child joins. It passes 2,503 rows, including comment entries whose owners still require task and phase resolution. The subsequent owner filter removes 2,499 rows, and comment eligibility removes one of the four remaining rows. The match plan used 35,045 shared buffer hits and still rebuilds vectors from visible sources. It adds about 72 ms end to end versus stored-vector search on this fixture, largely from the second statement's live ownership joins and projected match. Absolute timings are synthetic warm-cache samples on this workspace.

For positive identifier searches, the candidate-number lookup is scoped to the same tenant as the index. The early final-stage filter uses the same UUID owner mapping as the source joins. It only admits direct owners already allowed by the kernel. Comment ownership, native audience admission and the final session check use their existing paths. Phrases and exclusions still use PostgreSQL's parsed query to select the broad candidate path. Final matching uses projected vectors, titles, subtitles and numbers. The PostgreSQL regression covers a masked and an unmasked project with the same phrase and exclusion term in one call, plus a denied project and a reversed phrase. The first repair passed the performance fixture but failed this regression. PostgreSQL assigned 0.571 trigram similarity to the visible title and the full phrase-plus-exclusion query, so the fuzzy fallback bypassed the visible exclusion. The final repair uses full-text matching alone for explicit quotes and parsed NOT. Unquoted project number prefixes retain their text fallback, including hyphenated identifiers that PostgreSQL parses as adjacent tokens.

Use the baseline worktree procedure above and in `docs/evidence/project-search-performance-2026-11-23/README.md`. For the old checkout, mirror external dependencies from the current `node_modules` and reproduce relative workspace links under the detached checkout, including the `@alga-psa` and `@product` scopes. A root symlink into the current checkout can import current production workspace code. Only the benchmark harness is copied. Point `TEST_MIGRATIONS_DIR` at the current CE migration directory on the baseline. The older runner also needs `DB_HOST=127.0.0.1`, `DB_PORT=5432`, `DB_USER_ADMIN=postgres`, `DB_USER_SERVER=app_user`, and the matching `DB_PASSWORD_ADMIN` and `DB_PASSWORD_SERVER` values loaded from the workspace secret files. Keep their values out of shell output. In each checkout run the stored-vector comparison command above with `REVIEW_VARIANT=stored_vector`, `projected`, or `repaired`.

The Seattle evidence directory is `~/review-evidence/f9ada66a-c007-4c21-9617-8016036ec639/search-latency/`. The three benchmark JSON reports contain action and SQL samples, complete execution plans, and the database and policy metadata. The `*-stages.json` files contain in-action stage times, candidate counts, decisions, and query counts. `profile-instrumentation.py` reproduces the temporary action marks and Knex observer in a disposable run with the same fixture. Profile timings are separate from the warmup and three-sample comparison. Apply the instrumentation from the checkout root and restore it after profiling. Review the timing comparison and masked phrase/exclusion cases first.

Verification commands from the repository root:

```sh
TEST_DB_PORT=5432 TEST_DB_NAME=project_search_verified_test \
  node scripts/run-workspace-db-tests.mjs projectActions.searchRedaction.db.test.ts \
    projectMutationRedaction.db.test.ts projectDeletionForeignKey.db.test.ts \
    taskDescriptionUploads.db.test.ts stagingTaskDelete.db.test.ts coManagedSeatSharedProjects.db.test.ts
npm -w packages/projects exec -- vitest run
npm -w packages/authorization run test
npm -w server exec -- vitest run restReadRedaction.test.ts apiProjectRedactionResponses.test.ts \
  apiProjectChildRedactionResponses.test.ts projectAuthorizationParity.contract.test.ts \
  authorizationKernel.test.ts projectTaskDescriptionReplacement.test.ts \
  projectCompletionWriters.contract.test.ts projectTemplatesApiKeyRoutes.test.ts
for workspace in authorization projects; do
  npm -w "packages/$workspace" run typecheck && npm -w "packages/$workspace" run build || exit 1
done
NODE_OPTIONS=--max-old-space-size=23000 npm -w server run typecheck
USE_PREBUILT=true EDITION=community NEXT_PUBLIC_EDITION=community \
  NEXT_DIST_DIR=.next-project-search-validation npm -w server run build:turbo
```

The six PostgreSQL suites passed 326 tests, including 28 search redaction cases. Projects passed 1,249 tests, shared authorization passed 380, and the REST shard passed 392. Both package builds and typechecks and the final server typecheck passed. Standalone CE Turbopack tracing failed at `packages/jobs/src/lib/migrations/conversionWorker.ts` with EACCES enumerating `secrets/tenants`. Secret permissions were preserved. The isolated build output was removed. The final timed benchmark used clean tracked production files with only the untracked CE build output present.

The benchmark checkout and the six disposable databases created for this round were removed. The app was stopped during quiet verification. An automatic source reconcile started its own builds after the initial measures, so it was held temporarily while verification completed. No application start, mode switch, managed rebuild request, browser test, or deployment was performed by this repair.

## Phase board ownership repair

Prepare Human Review found this at `779c13cd3e` while opening a project board as a restricted user. `getTasksForPhase` authorized the phase's project, then `ProjectTaskModel.getTasksByPhase` loaded tasks across the tenant whose `wbs_code` began with the phase's code. The board for Birch Review Delivery listed two tasks from Wonderland Expansion, a project the user cannot read.

Codes generated by the app are normally unique per tenant, and the review fixtures were inserted with overlapping codes. A caller can still produce an overlap. Phase updates over REST ignore `wbs_code`, but project updates accept it, and a new phase takes its code from the project. On the development app, a user with update access to one project set that project's code to `%` and created a phase, which received `%.2`. The old query returned a Wonderland Expansion task for that code.

`getTasksByPhase` now selects by `phase_id`, as `getProjectTaskData` already did. The query predates this branch. This extends F002 and F008, which tie child rows to the authorized project. The PostgreSQL case `loads a phase board by phase ownership when WBS codes overlap a restricted project` returned the foreign task before the change. It covers equal, prefix and wildcard codes, and a task whose code no longer follows its phase.

The mutation, search redaction and deletion foreign key suites passed 137 PostgreSQL tests. The projects action, library and model suites passed 822 tests. The projects typecheck and build passed.

## Merge of main, bulk-tag lock order and REST hidden-field writes

This round started at `cac4264874` on PR #5113 and merged `origin/main` at `47d9d106b8`. Earlier sections of this file describe REST child writes that saved a hidden field and masked it in the response. That behaviour is replaced by the refusal described here.

### Merge decisions

- Checklist writes go through `shared/lib/projects/projectTaskWriteCore.ts`, main's only writer of `task_checklist_items`. The actions in `projectTaskActions.ts` keep their record decisions, the lock order (project, phase, task, item) and the ownership recheck under lock.
- A `task_id` submitted to `updateChecklistItem` is ignored, as on main: `updateChecklistItemSchema` drops it and the writer has no such column, so an item cannot move. Only the owning task's project is authorized and locked, because nothing else is written. The branch's earlier source-and-target check is removed. Main's `projectTaskChecklistEvents.integration.test.ts` pins the ignore.
- Main added a clean-read assertion before a checklist replacement. It is not repeated here: the `update` decision in `updateTaskWithChecklist` already requires read admission and carries the read masks.
- `ProjectService` checklist writes keep `assertTaskProjectActionAllowed` and the `…WithDecisions` results, write through the core inside `withRestTaskErrors`, and leave the item-on-task check to the core, which makes it under the task lock.
- The API-key bridge runs the product entitlement gate, then the callback inside `runWithWriteOrigin`.
- `taskDescriptionUploads.db.test.ts` keeps the locking `getTaskById` mock. The checklist failure is injected by main's write-core mock.
- Main's REST checklist integration cases call the service with a user who holds no roles. The service on this branch makes the record decision itself, so the test now grants that user `project:read` and `project:update`. No assertion changed.

### Bulk tagging

`bulkAddTagsToTasks` authorized projects in submitted task order, and each check locks the project row. It now authorizes the distinct projects in lowercased, sorted ID order first, one check per project, then collects the permitted tasks. The PostgreSQL case holds the later project so that a reverse-order request queues for it first. Without the fix it reports `deadlock detected` and both requests return their tasks as failed.

### REST writes to hidden fields

`ProjectService` refuses project update, phase, task and checklist create and update writes that name a hidden field, with 403, before writing. It uses `assertProjectFieldsWritable` and `assertProjectChildFieldsWritable` over the redactions of the decisions that admitted the write (read and update, and for a scope change the resulting record). `authorizationKernel.ts` now retains those redaction names on an `AuthorizedProjection`. The controller passes only the fields present in the request body, so schema defaults, generated values and the added `description_rich_text: null` are not counted. Legacy `item_text` and `is_completed` count as `item_name` and `completed`. Callers with no user or API key stay exempt.

### Test results

On the final head:

- The six PostgreSQL suites passed 362 cases (`projectActions.searchRedaction`, `projectMutationRedaction`, `projectDeletionForeignKey`, `taskDescriptionUploads`, `stagingTaskDelete`, `coManagedSeatSharedProjects`). The mutation suite has 131.
- With only the two fixes removed, 33 mutation-suite cases failed and 98 passed.
- `projectTaskChecklistEvents.integration.test.ts` passed 15.
- The projects package passed 1,256 tests, authorization 598 and the nine-file server shard 418.
- Typecheck and build passed for authorization and projects, and the server typecheck passed with the 23,000 MB heap.
- The standalone CE Turbopack build was not run. It is known to fail with `EACCES` on `secrets/tenants`, so the full production build is unverified.
- No app server, browser or live HTTP verification was done.

### CI dependency cycle

The first CI run after the merge failed `Check for new circular dependencies` and two `nx-tooling` cases on `billing -> opportunities -> projects -> server`. The only `projects -> server` edge was `projectMutationRedaction.db.test.ts`, which imports the REST service and controller. The branch already had those imports, and CI had not run while the PR conflicted. They are now lazy imports marked `nx-ignore-next-line`. `npm run test:nx` passed 19 cases and the cycle check reports only the three baselined cycles.

### Related gaps seen and left alone

- REST and server-action project creation check the candidate client and assignee and do not check field redactions.

The other three gaps first listed here (the bulk-tag ownership recheck, its authorization `catch`, and the REST description edit that cleared masked editor content) are fixed; see "Bulk-tag recheck and derived rich-text clears".

### Still outstanding

Prepare Human Review owns the table of observed outcomes for the shipped Project Delivery Team bundle and the narrower-edit fixture. Nothing in this round observed them.

## CI repair and second merge of main

The results above are for `4e186b425b`. CI on that commit then failed both server unit shards (8 files) and all three integration shards (4 files). All 12 pass on `main`, so the branch or the first merge caused them. The checks run for that round did not include these files.

- One was a product defect on the branch: `bulkUpdateProjects` parsed its patch with a schema that accepts only a status UUID or six fixed words, so a bulk status change by status name failed. It accepts names again, as `update()` does.
- The API-key bridge now looks up the tenant's product. Asset and inbound-webhook route fixtures stub that lookup.
- `ProjectService` makes the record decision itself. Integration fixtures that call it as a user with no roles now grant the matching project permissions. Its only product caller is `ApiProjectController`.
- The checklist route test stubs `updateChecklistItemWithDecisions`.
- `createSearchableTaskCommentRelation` is listed as a project-task comment reader. `comment_threads_conversation_ticket_check` keeps those threads out of conversations.
- Three permission-coverage pins for status actions were removed because the branch added the checks.

`origin/main` then moved to `f72ce10551`, which includes project read redactions across detail responses.

- `readProjectDetail` and `readProjectRecord` from main are kept, and the branch's two detail helpers are removed.
- `updateProject` projects its response under the union of the updated, prior and candidate row redactions.
- The post-write read decision is `decideProjectResponseProjection`. It gates nothing, and the contract test still refuses a read authorizer inside a mutation.

On the merge commit `d1a4f0406a`:

- Six PostgreSQL suites 362, projects 1,287, authorization 598, nine-file server shard 418.
- The five integration files touched or covering these changes passed 58.
- The unit files that failed in CI, plus the permission and read coverage contracts, passed 294.
- Typecheck and build for authorization and projects, the server typecheck, `test:nx` (19) and the cycle check passed.
- The full server unit and integration suites were left to CI.

## Bulk-tag recheck and derived rich-text clears

This round started at `5a2bc6c24a`.

- `bulkAddTagsToTasks` reads each task's phase and project again once every project lock is held, then locks the allowed tasks' phases and tasks in sorted order. A task that was deleted or changed project fails as `Task not found`, including when the request also holds the destination project. A phase change inside the project is still tagged. The loop is inline because `lockTaskPhases` and `lockTaskInPhase` throw for the whole batch.
- Only `Project not found` and `Permission denied:` errors become per-task results, or a batch failure when the tag writer refuses a target. Other errors, including rule-lookup faults, reach the caller and roll the batch back.
- `updateTaskWithDecisions` returns 403 when a write would replace non-null stored `description_rich_text` that the admitting decisions hide. The field stays out of the controller's `submittedFields`, so an edit of a task with no stored editor content still saves.

The six PostgreSQL suites passed 373 cases, the 362 above plus 11. The mutation suite has 142 and passed five further runs in a row. With the two source fixes removed, six new cases failed: both description refusals, both moved-task rechecks and both original-fault cases. The other new cases are controls for behaviour that already held. The projects package passed 1,287, the project REST server unit files 804, and the projects typecheck and build and the server typecheck passed. The standalone CE Turbopack build and live app checks were not run.

## Four authorization gaps closed by class

This round started at `3dea9685ab`.

Decisions:

- Checklist rows go through `lib/projectChecklistProjection.ts` on every read. Nesting them in a task row is not enough.
- Row locks live in `lib/projectLocks.ts`: projects, phases, tasks, child rows, sorted within a level. Read a relationship again under the project lock before writing from it.
- Only `Project not found`, `Permission denied` and `Permission denied:` errors are concealed (`lib/projectAccessDenial.ts`).
- Comment writes and reactions now lock the project, phase and task. Co-managed admission takes its lifecycle lock after these.
- Staging takes the project lock `FOR SHARE` before checking that a task belongs to it.
- A task form that was shown no checklist leaves the stored one alone.
- Source-text contracts that named moved helpers were updated. Two assertions about the removed `resolveProjectIdForTaskResourceAssignment` were dropped (its name, and its `task_resources as tr` query). Unit mocks gained the new query methods.

Results: six PostgreSQL suites 442 (373 plus 69 new); mutation suite 211, three runs in a row; `staging.db.test.ts` 28; projects 1,290; auth `preCheckDeletion` and `rbac` 15; nine server unit files including the ticket test 403; 30 server unit files that reference the changed server code, plus the write entry-point contract, 646; four integration files 47; `test:nx` 19; typecheck and build for projects, auth and inventory; server typecheck. With the source changes stashed and the tests kept, 41 of the 69 new database cases and both new unit cases failed. The other new cases are controls. Live app checks and the production build were not run.

Review round on `5dd26af557`:

- `deleteProjectStatus` had been audited as already correct. It resolved its projects before any lock and never again, and its sorted order depended on the mappings foreign key. It now locks every affected project, then the status row, and resolves the set again. `updateProjectStatus` takes the status row lock before its recheck too. The status row is never taken before the project locks.
- `deletePhase` now locks its task rows and resolves foreign-key effects again; a project it did not lock aborts the deletion.
- Six PostgreSQL suites 447; mutation suite 216, three runs in a row; projects 1,290; projects typecheck and build and server typecheck passed. With `projectActions.ts` reverted to `5dd26af557`, the three new regression cases failed (both changed sets and the order without foreign key effects); the two controls passed.

## Last three gaps: scheduling read, REST project deletion, hidden checklist writes

This round started at `cc580cf8da`.

Decisions:

- `getSchedulingProjectTaskById` needs `project:read` and the record read decision. A denied, missing or unresolvable task is `null`; lookup faults propagate. The row is projected under canonical column names (`description`, `assigned_user_name`) and renamed afterwards. A hidden description or assignee shows as "not available" in the drawer, and a hidden `completed` shows no checkbox marker.
- The checklist item policy moved to `@alga-psa/authorization/projectChecklistProjection` so scheduling needs no projects dependency. `lib/projectChecklistProjection.ts` re-exports it.
- `isProjectChecklistReadable` decides both reads and writes. The child write guard refuses any `task_checklist_items` write when it is false, whatever fields are named, so callers ask only when a checklist row is written. `isProjectChildFieldRedacted` is unchanged.
- REST `deleteChecklistItem` applies only the whole-relation check. A hidden item field still does not block it.
- `lib/projectDeletionScope.ts` resolves what a project deletion writes to, for both deletion paths.
- REST `delete` authorizes the target unlocked, locks every affected project in one sorted pass, then rechecks the target, the affected set and each other project before dependency validation. Another project needs `project:update` (RBAC, as the web app requires), the record update decision and writable fields. Every refusal there is the same 403. A changed set is 409.

Behavior that is wider than the three gaps suggest:

- Task, phase and project deletion, and duplication with a checklist, use the same guard and refuse a caller whose decisions hide the checklist.
- A write-only checklist redaction shows the items in the task form, which sends them back on save, so saving a task that has a checklist is refused.
- Dispatchers without `project:read` no longer see task details in the work item drawer.

Results: six PostgreSQL suites 503; mutation suite 272 (216 plus 56), three runs in a row; six project integration files 77; projects 1,291; scheduling 930; authorization 598; 34 server unit files 758; `test:nx` 19; typecheck for authorization, projects, scheduling and server; build for authorization and projects. `npm -w packages/scheduling run build` fails with `No input files` because the package has no tsup config; its Nx build target is `nx:noop`. With the source changes removed and the tests kept, 43 cases failed: 40 new ones and 3 reversed expectations. The two REST deadlock cases pass on the old code, which never locked the second project; both fail when a target row lock is taken ahead of the sorted pass. Live app checks and the production build were not run.

### Audit

Search commands (run from the repository root):

```sh
# 1. checklist reads
rg -n "task_checklist_items|getChecklistItems|getAllTaskChecklistItems" packages/*/src server/src shared -g '!*.test.*'
# 2. catch blocks on the project surface
rg -n "catch\s*(\(\w*(: *\w+)?\))?\s*\{|\.catch\(" packages/projects/src packages/auth/src/lib/preCheckDeletion.ts server/src/lib/api/services/ProjectService.ts server/src/lib/api/controllers/ApiProjectController.ts server/src/app/api/projects -g '!*.test.*'
# 3. task, phase and project ownership writers
rg -n "assertProjectActionAllowed|assertProjectMutationAllowed|lockTaskInPhase|lockTaskOwners|assertTaskInProject|withTaskCommentAccess" packages/*/src server/src/lib/api -g '!*.test.*'
# 4. project row locks
rg -nU "'projects'[\s\S]{0,200}?\.for(Update|Share)\(|lockProjects" packages/*/src server/src/lib shared -g '!*.test.*'
```

In the tables, "waiting X" and similar quoted names are cases in `projectMutationRedaction.db.test.ts`. Paths are under `packages/projects/src` unless they start with another package or `server/`.

#### 1. Checklist redaction

| File | Function | Outcome | Evidence |
| --- | --- | --- | --- |
| actions/projectTaskActions.ts | `getTaskChecklistItems` | already correct | The reference policy, now in `lib/projectChecklistProjection.ts`; its cases pass before and after |
| actions/projectTaskActions.ts | `getTasksForPhase`, `getAllProjectTasksForListView`, `getProjectTaskData`, `getTaskWithDetails` | fixed | Hidden-relation and hidden-field cases failed before |
| actions/projectActions.ts | `getProjectDetails` | fixed | Same; the nested task projection ignores `task_checklist_items.*` |
| actions/projectTaskExportActions.ts | `exportProjectTasksToCSV` | fixed | Progress counted hidden rows and hidden `completed`; both cases failed before |
| actions/projectTaskActions.ts | `duplicateTaskToPhase` | fixed | Copied a checklist the caller could not read. A hidden checklist or item field now refuses a duplication with a checklist |
| actions/projectTaskActions.ts | `addChecklistItemToTask`, `updateChecklistItem` responses | fixed; a hidden relation now refuses the write itself | Response cases |
| actions/projectTaskActions.ts | `updateTaskWithChecklist` | fixed | With reads now hiding items, the form's empty list would have deleted them. It is now ignored, and a non-empty replacement is refused |
| server/src/lib/api | REST checklist list, create and update responses | already correct | Reprojected with the checklist source in `ApiProjectController` |
| actions/projectTemplateActions.ts | `createTemplateFromProject` | already correct | `policy.project` per item |
| packages/scheduling `projectTaskLookupActions.ts` | `getSchedulingProjectTaskById` | fixed | "the scheduling read of a project task"; denial, redaction and fault cases failed before |
| packages/client-portal `client-project-details.ts` | `getClientProjectTasks` | out of scope | Separate portal model: client user, project read permission, portal visibility filter, `show_tasks`, `visible_task_fields`. Bundle field redactions are not applied |
| server `webhookProjectPayload.ts`, shared workflow `businessOperations/projects.ts` | checklist rows | out of scope | System payloads and workflow actions, not this read surface |

#### 2. No swallowed faults

| File | Function | Outcome | Evidence |
| --- | --- | --- | --- |
| actions/projectActions.ts | `deleteProject` authorization and error message | fixed | A rule-lookup fault was reported as `Project not found`; two cases failed before |
| packages/auth `preCheckDeletion.ts` | record gate | fixed | Logs the original error, returns the same denial; failed before |
| server `ApiProjectController.ts` | material operation gate | fixed | A fault returned 403, now 500; failed before |
| server `ProjectService.ts` | `assertSubmittedFieldsWritable` | fixed | Only `Permission denied` becomes `ForbiddenError`. No test: the guard is a pure function with no fault to inject |
| lib/taskComments/taskCommentCollaboration.ts | co-managed admission | fixed | Unit case failed before |
| actions/projectTaskCommentActions.ts | co-managed board counts | fixed | Unit case failed before |
| actions/projectTaskActions.ts, projectTaskExportActions.ts | task tag load `.catch` | fixed (now logged) | Code |
| server `api/projects/route.ts`, staging manifest route, `templateRouteErrors.ts` | 500 responses | fixed (now logged) | Code |
| actions/projectTaskActions.ts | `bulkAddTagsToTasks` | already correct | `isProjectAccessDenial`, now in `lib/projectAccessDenial.ts` |
| actions/projectActions.ts, template, status and reference-data actions; `ApiProjectController`, `ProjectService`, `taskCommentAuthorization` other catches | | already correct | They rethrow unexpected errors, or log them before a fallback |
| models, ordering utilities, list view adapter, rich text, ticket mapping, `createProject` status lookup, database error-code mappers | | not authorization catches | Unchanged |

#### 3. Ownership recheck after the lock

| File | Function | Outcome | Evidence |
| --- | --- | --- | --- |
| actions/projectTaskActions.ts | `addTaskResourceAction`, `addTaskResourcesAction`, `removeTaskResourceAction` | fixed | "waiting add / bulk add / remove resource" failed before |
| actions/projectTaskActions.ts | `addTicketLinkInTransaction` (also called by tickets) | already correct, now locks phase and task | "waiting link ticket" passes before and after |
| actions/projectTaskActions.ts | `setTicketLinkBillingAction`, `deleteTaskTicketLinkAction`, `deleteTaskTicketLinksByTicketIdAction` | fixed | "waiting link billing / unlink ticket / unlink ticket everywhere" |
| actions/projectTaskActions.ts | `addTaskDependency`, `removeTaskDependency`, `updateTaskDependency` | fixed | "waiting add / remove / update dependency" |
| actions/projectTaskActions.ts | `reorderTasksInStatus`, order-key cleanup | fixed (shared lock helpers; cleanup locks the phase) | Existing "waiting batch reorder" cases |
| lib/projectTaskWriteAuthorization.ts | `assertTaskEditAllowed` (used by user activities) | fixed | "waiting edit guard" |
| actions/inboundActions.ts | status update by external ID | fixed | "waiting inbound status" |
| lib/taskComments/taskCommentAuthorization.ts | comment create, update, delete, react | fixed; these took no project lock | "waiting comment" |
| server `ProjectService.ts` | `createTicketLink` | removed in the following round; it had no authorization and no production caller. This round had only fixed its lock recheck | `rg -n "createTicketLink"` finds only historical plans |
| packages/inventory `staging.ts`, `stagingContainers.ts` | `assertTaskInProject`, `updateContainer` | fixed (project share lock) | "waiting staging box" |
| actions/projectTaskActions.ts | edit, add, status, checklist writes, delete, team, move, duplicate, reorder, bulk tags | already correct | Existing contention cases and code |
| actions/projectActions.ts, projectTaskStatusActions.ts, server `ProjectService.ts` | phase, structure, status-mapping and task writers | already correct | A phase never changes project; structure and REST writers resolve under the lock |
| actions/projectActions.ts | `deletePhase` | fixed: phase and task rows are locked, then foreign-key effects are resolved again; an unlocked project aborts the deletion | "phase deletion while a milestone of another project appears" failed before the fix |
| actions/projectActions.ts | `deleteProjectStatus` | fixed: affected projects are resolved again under the project and status row locks | "status deletion while another project maps it" failed before the fix |
| lib/recordsImport | row writer | already correct, no project lock | Creates new tasks only, in a phase whose project cannot change |
| actions/projectTaskCommentAttachmentDraftActions.ts, description uploads | draft rows | out of scope | Write only the session's own draft rows; draft discard has no project authorization |

#### 4. Sorted project locks

| File | Function | Outcome | Evidence |
| --- | --- | --- | --- |
| actions/projectActions.ts | `deleteProject` | fixed: target, dependency and foreign-key effect projects are locked in one sorted pass before the first locking check; a project that appears afterwards aborts the deletion | Both "cannot deadlock" cases and "appears after resolution" failed before |
| actions/projectActions.ts | `updateProjectStatus` | fixed: sorted project locks, then the status row, then the recheck | "shared status update" failed before; the status row lock has no case of its own |
| actions/projectActions.ts | `deleteProjectStatus` | fixed: mapping and foreign-key effect projects are locked in one sorted pass before the first check, then the status row; a project that appears aborts the deletion | "status deletion while another project maps it" and "delete without foreign key effects" failed before the fix |
| actions/projectActions.ts | `deletePhase` (`assertProjectDeletionAllowed`) | already correct | Sorts its whole set before locking |
| actions/projectTaskActions.ts | move, duplicate, dependency, ticket-link, bulk tags | already correct | Sorted |
| server `ProjectService.ts` | `bulkUpdateProjects` | already correct | `ORDER BY project_id FOR UPDATE` |
| packages/co-managed | seat admission and project lookups | already correct | Sorted or single project |
| actions/projectActions.ts `updateProject`, `ProjectService` `update` | | single project | |
| server `ProjectService.ts` | `delete` | fixed: target, dependency and foreign-key effect projects are locked in one sorted pass; a project that appears afterwards aborts the deletion | "REST project deletion reaching other projects", both "a REST deletion cannot deadlock" cases and "appears after resolution aborts a REST deletion" |

#### Open gaps

Superseded. The one current list is "Current open gaps" at the end of this file.

### Round: relation reads, REST checklist deletion, creation fields, `createTicketLink`

#### What changed

- **Task reads.** Resources, tags, dependencies and ticket links pass through `lib/projectTaskRelationProjection.ts` in `getTasksForPhase`, `getAllProjectTasksForListView`, `getProjectTaskData`, `getTaskWithDetails`, `getProjectDetails`, the three single-relation actions and CSV export. A hidden relation returns no rows; a hidden field is omitted with what it derives. `getLinkedTasksForTicketAction` drops rows for a hidden link relation.
- **What hides a relation:** its name (singular, plural or `.*`), its name as a task field (`resources`, `dependencies`, `ticket_links`, `tags`, spelled as `checklist_items` may be), or a hidden task identity.
- **Copied columns:** resource rows drop `assigned_to` when the task's is hidden; ticket links drop `phase_id` and `project_id` when the task's or phase's are. This is read-only and refuses no new write. A dependency takes both projects' rules on its own fields; the far project's task rules only mask the endpoint, as before.
- **Direct relation writes** (resources, links, dependencies, tags, and copies made by duplication) are refused when the relation is hidden. Rows that only follow a moved or deleted task keep the previous field-based check (`cascade`), so this does not newly block a move or a deletion.
- **Write responses** of add (both return paths), move and duplicate are projected. The committed-save retry now takes the record decision; the description session lock already required update access, so that case is a control.
- **REST deletion** of a task, phase or project refuses when stored checklist rows would go and a decision hides the checklist. Project deletion also reads the `update` rules, without requiring update access.
- **Project creation** (app, template, REST) refuses a submitted hidden field. App forms send every key, so a value counts only if it differs from what the server would store without it (`lib/projectCreateSubmittedFields.ts`); REST counts the keys actually sent.
- **`createTicketLink`** and `CreateProjectTicketLinkData` are removed. The integration cases moved to `addTicketLinkInTransaction`; each has an equivalent there.

Behaviour change: a role with `client_id` or `project_name` hidden can no longer create projects, since both are required.

#### Verification

- Mutation suite 459 (272 before), three runs in a row. First pass: 391, of whose 119 new cases 69 failed without the source changes and 50 were controls (unrestricted, nothing hidden, no rows, cascade, task-field reads that were already projected, and the retry denial).
- Review follow-up (task-level relation names, copied columns, the move-without-save message in `TaskForm.tsx`): 68 more cases, 48 of which fail without the follow-up's source changes; the other 20 are controls (tag names that already hid tags, the resource write under a hidden assignee, and cascades).
- On the follow-up: projects 1,291, its typecheck and build, and `test:i18n`.
- First pass, not rerun since: five PostgreSQL suites 608; ticket attribution integration 6; authorization 598; server unit and related files 1,201 passed, 4 skipped; test:nx 19.
- Typecheck: projects, authorization, server. Build: projects, authorization. The standalone CE production build was not verified.

#### Open gaps

Superseded. The one current list is "Current open gaps" at the end of this file.

### Round: project task tags follow project record authorization

Started at `d95b9e708c`. Before this, the tag actions and `/api/v1/tags` checked only general permissions, so tags on a task ignored its project and hidden-field rules.

#### What changed

- The relation-visibility rule moved to `@alga-psa/authorization/projectTaskRelationVisibility`; `projects` re-exports it, so tags and projects ask one rule.
- `@alga-psa/authorization/projectTaskTagAccess` decides task tags for the app and REST: one decision per distinct project for reads; for writes, locks in the order projects, phases, tasks, then ownership and decision under them.
- Visible means `project:read`, the record read decision and no rule hiding the relation. Hiding a tag's `mapping_id`, `tag_id`, `tag_text` or `tagged_id` counts as hiding the relation, since no usable tag is left.
- Writable also needs the record update decision and `project:update` (or `project_task:update` for a resolver-governed seat), as other task writes do.
- `assertTagTargetWritable` applies this to every caller for `project_task`; its `true` result still means "governed writer" only.
- The CSV row importer locks the project before creating a task that has tags, to keep the lock order.
- Whole-definition deletion by text (`deleteAllTagsByText`, `DELETE /api/v1/tags/by-text`) is refused with 403, naming and counting nothing, unless every task using the tag is writable. This is a reading of the removal rule: **for review**. Mappings whose task no longer exists do not count.

#### REST routes

404 = task unreadable or missing. 403 = readable but not editable, or tags hidden.

| Route | Outcome |
| --- | --- |
| `GET /tags/entity/{type}/{id}` | fixed: 404; hidden is 200 with an empty list |
| `POST`, `PUT /tags/entity/{type}/{id}` | fixed: decides on the body's entity, which is what is written; 404 / 403 |
| `DELETE /tags/entity/{type}/{id}` | fixed: decides on each stored mapping and the claimed task; 404 / 403 |
| `GET /tags` | fixed: only visible rows are listed and counted, and hidden tag fields are removed |
| `GET /tags/search` | fixed: same, and hidden tag fields are removed |
| `POST /tags` | guarded (404 / 403). The route cannot write for anyone: it inserts `tag_text` into `tag_mappings` and answers 500 (not fixed) |
| `GET /tags/{id}` | fixed: 404; hidden is 403 |
| `PUT /tags/{id}` | guarded by mapping visibility. By reading, it updates columns `tag_mappings` does not have (not fixed) |
| `DELETE /tags/{id}` | fixed: needs write access to the stored mapping's task |
| `PUT /tags/{id}/text` | fixed: the mapping must be visible; the rename permission rule is unchanged |
| `PUT /tags/{id}/colors` | unchanged: addresses the definition by `tag_text` and reaches no mapping |
| `POST /tags/bulk` | fixed, as entity `POST` |
| `DELETE /tags/bulk` | fixed: stored mappings; one refusal writes nothing |
| `POST /tags/bulk/tag` | fixed: with a task in the request it is one transaction, all or nothing; without, unchanged |
| `DELETE /tags/bulk/untag` | fixed: stored mappings, whatever entities are claimed |
| `POST /tags/bulk/merge` | fixed: stored source mappings |
| `DELETE /tags/by-text` | fixed: 403 |
| `GET /tags/analytics`, `GET /tags/cloud` | not changed (out of scope): tag texts and counts include hidden tasks |

#### Coverage contracts

The four task tag functions are registered in `AUTHORIZATION_ENTRY_POINTS` (the analyzer does not enter `packages/authorization`). Ten pins became stale and were removed. Several of those functions are gated for project tasks only: `updateTag`, `updateTagColor`, `updateTagText` and REST bulk merge, search and rename still have no client-scope gate for other entity types. The analyzer counts a gate on one branch for all.

#### Verification

- Mutation suite 576 (459 before). With the tag writers, `bulkAddTagsToTasks` and REST sources reverted, 85 of the first 110 new cases fail; the other 25 are permitted callers and controls.
- Follow-up for `getAllTags` and REST list field projection: 7 more cases. With `tagActions.ts` and `TagService.ts` reverted to 9be860b59d, 4 fail (hidden and unreadable all-tags list, its lookup fault, REST list); the read-only and unrestricted all-tags cases and REST search are controls.
- Co-managed seat tags, seat bulk handoff and staging DB suites 35; twelve tag, records-import and tag-scope integration files 132.
- Package suites: authorization 598, projects 1,291, tags 75, clients 1,242. `test:nx` 19.
- Typecheck: authorization, tags, projects, server. Build: authorization, tags, projects.
- No live app or browser check; no production build.

#### Found while checking, not fixed

- **Tags on projects (`tagged_type: 'project'`) have the same gap.** A probe with a read-only and with an unreadable project: `findTagsByEntityId` returned the tags, `createTag` and `deleteTag` succeeded, and REST entity `GET` answered 200 and `POST` 201.
- `findAllTagsByType` returns definitions without task IDs, so it still offers the tag texts used only on tasks the caller cannot open.
- Not inspected for behaviour, but none go through this check: tag analytics and cloud, My Activities tag filters, workflow-runtime tagging (`shared/services/tags/applyTagChanges.ts`) and the inbound webhook tag action.

#### Open gaps

Superseded. The one current list is "Current open gaps" at the end of this file.

### Round: the five remaining leaks

Started at `f73208612f`.

#### What changed

- **Creation responses.** App `createProject` answers through `decideProjectResponseProjection`; REST uses `ProjectService.createWithDecisions` and `reprojectUnderDecisions`. Events use the unprojected row. `project_number` is one of the project's identity aliases, so hiding it (or `project_id`) answers with `{}` and the project is still created. The quick-add dialog skips tagging and the project list skips a row without an ID.
- **Duplication.** One source read decision under the locks; fields, resources, ticket links and checklist all come from it. A hidden task name refuses the copy. A hidden billing flag stores `false`. A hidden source status takes the destination default.
- **Relation writers.** `addTicketLinkInTransaction`, `addTaskDependency`, `updateTaskDependency` and `addTaskResourcesAction` return projected rows. `addTaskDependency`'s write guard names every column, so its projection is defensive only. `addTaskResourceAction` returns nothing.
- **Siblings.** `markPhaseComplete` and `reopenPhase` returned raw phase rows (and milestone descriptions); `updateProjectStatus` returned the raw status row. Both are projected.
- **Opportunity win with a template.** `assertTemplateProjectCreateAllowed` (`@alga-psa/projects/services`) is shared with `applyTemplate`: `project:create`, client scope, hidden submitted fields. The conversion now fails closed without a caller. A project name equal to the opportunity title and a status equal to the default are not submitted values. Wins without a template (Salesbuildr, ordered-quote import) are unchanged.
- **Task tag text and counts.** `findAllTagsByType('project_task')`, tag analytics, tag cloud and `getTagMappingUsageCount` filter through `readableTaggedTaskIds` in SQL, before grouping and limits. `readableTaggedTaskIds` is registered in `AUTHORIZATION_ENTRY_POINTS`; the analytics and cloud pins are gone. `TagService.getUniqueTagsByType` had no callers and was removed. The server's delete-orphaned-definition safeguard is unchanged, so the app can report a last visible use while the definition survives.

#### Related items inspected

| Item | Outcome |
| --- | --- |
| My Activities tag filter options | fixed: they come from `findAllTagsByType` |
| My Activities tag filter itself | unchanged: it already fails on `f73208612f` (`tag_mappings.tagged_id` is `uuid`, compared with `task_id::text`), the error is caught and no project task matches. The ticket filter compares the same way. **Whoever fixes the cast must also gate the match by `readableTaggedTaskIds`, or it becomes a way to probe for hidden tags.** |
| Workflow `tags.add` / `tags.remove` (`applyTagChanges.ts`) | out of scope: system automation gated by the workflow actor's permissions, like other workflow actions; tag texts go into the workflow payload |
| Inbound webhook `addTagToEntityByExternalId` | out of scope: system automation; answers with the supplied text and IDs only |

#### Behaviour changes

- REST opportunity win with a template needs `project:create`, client scope and visible submitted fields (403). It previously checked only opportunity update. The app win now also checks client scope and submitted fields.
- Project creation and the writers above may omit fields or answer `{}`.
- Duplication refuses a hidden task name, omits hidden values, and links tickets reference-only when the billing flag is hidden. A copy without a primary assignee takes no additional agents; before, asking for them broke the database check and aborted the copy.
- Task tag lists, cloud, analytics and usage counts include only tasks the caller can read.

#### Verification

- Mutation suite 644 (576 before), passed twice. With every source change stashed and the tests kept, 42 of the 68 new cases fail; the other 26 are controls (unrestricted callers, defaults that must not refuse, `addTaskDependency`, referenced definitions).
- Co-managed seat tags 14, one new; it fails without the `tagActions.ts` change.
- Ten other PostgreSQL suites 290. Two cases first failed because `taskDescriptionUploads.db.test.ts` mocked `projectReadAuthorization` without `decideProjectResponseProjection`; the mock was extended and the file passed 170.
- 42 integration files (tags, records import, tag scope, project task and template, opportunity, ticket attribution) 409; project infrastructure 18.
- Packages: authorization 598, projects 1,291, tags 75, opportunities 222.
- Server: 39 project, tag, opportunity and coverage unit files (796; the one failure was the unregistered helper), then `src/test/unit/product` 668.
- Typecheck and build for authorization, projects, tags, opportunities; server typecheck; `test:nx` 19; circular dependency check (three baselined cycles only).
- Not run: live app or browser check, production build, `test:i18n` (no UI strings changed).

### Review preparation: refusals readable in production builds

On the production bundle of `5a08c84c7b`, a refused opportunity win and a refused phase completion showed "Minified React error #441": Next.js strips the message of an error a server action throws. The refusals themselves held. `winOpportunity`, `markPhaseComplete` and `reopenPhase` now return the refusal, as the other project actions do, and their screens show it. The checks are unchanged. The project, phase, task, tag, creation, move and dispatch drawer refusals replayed on the same bundle already showed their message; not every refusing action was replayed.

Verification: mutation suite 644, projects 1,291, opportunities plus the server product and event contract tests 1,459, projects and opportunities typechecks.

## Repair round: main merge and the captain's answers

Started at `cc1ce38466`. `main` was merged once at `afbde5aefe`.

### What changed

- **Merge.** The reference-list refactor from `main` is kept. The record decision and field projection now live in `lib/projectsWithPhases.ts`, shared by `getProjectsWithPhases` and `loadReferenceLists`. A rule on a status's closed flag alone keeps the status listed with the flag false, which is what the parity suite from `main` expects.
- **Project materials.** REST add and delete take the project update decision. Billing add and delete take billing create or delete plus the project read decision; delete resolves the project from the material row.
- **Template checklist reads** require `project:read`.
- **Dispatch and schedule lookups.** Someone who can open the project gets the task with hidden fields removed. A user who is an assignee on a schedule entry for the task, and cannot open the project, gets task name, project name, client, start date, due date and status (`lib/projectTaskAccess.ts`). Anyone else gets the same answer as for a missing task. Time entry prefill does not read these lookups.
- **Project tags** use the same decision and lock order as task tags (`projectTaskTagAccess.ts`): reading takes project read, changing takes project update. Ticket, client and contact tagging keep their rules.
- **My Activities.** A listed task of a project the reader cannot open shows the basic details (task name, project, client, dates and status) with the identifiers the list needs, and a neutral priority tier; priority filtering and sorting use what is shown. Where the reader can open the project and a rule hides the description, only the description is left out. The decision is the reader's, once per project, and description search follows it. Cache keys include the reader.
- **Release note:** `RELEASE_NOTES.md` in this folder.

### Decisions applied

- Ship for teams that can view more projects than they can edit.
- A hidden field still refuses a whole save; moves of partly hidden tasks stay allowed; the shared-tag deletion rule stays strict.

### Verification

Run on the final code of this round, without starting the application or switching server modes.

- Package suites: authorization 687, projects 1,331, tags 77, scheduling 962, billing 5,724, reference data 46, msp-composition 228, opportunities 227.
- User activities: 359 passed, 1 skipped. Two files did not run locally: `adHocScheduleSearch.postgres.db.test.ts` (its database port is not available here) and `UserActivitiesDashboard.focus.test.tsx` (an import of `@alga-psa/core/csvValues` from inventory does not resolve here).
- PostgreSQL: mutation suite 756, search redaction 28, search benchmark 1, deletion foreign keys 13, staging 21, material catalog 10, material access 7.
- Server integration: 253 across project, material, activity, search redaction and template files, plus 62 across dispatch lookup, co-managed seat and reference-list files. Product and coverage contracts 776.
- The new refusal cases fail when their source change is removed.
- Typecheck: server and each touched package. Build: authorization, auth, projects, tags, reference data, opportunities, billing, types. `test:nx` 19; no new circular dependencies; `test:i18n` passed.
- Not verified: no live application check this round; the full community production build. The scheduling package has no working build configuration.

After the My Activities basic-details change: mutation suite 761; user activities 359 passed, 1 skipped, the same two files not loading locally; activities API integration 47; product and coverage contracts 776; release note contract 6; typechecks for server, projects and user activities pass. The new basic-details and priority cases fail without the source change. The figures above for other suites were not rerun.

CI on `57a99e7c39`: 109 passed, 1 skipped, 4 failed. The only failing test is `ticketActions.updateAuthorization.test.ts` U1, which came from `main`; #5336 fixes it there. The other three failures are the second job running that test and two aggregate jobs. This commit starts a new run.

## Repair round: second main merge

Started at `0b3ee4b7ec`. `main` was merged at `84d3c23806`.

### What changed

- **Textual conflict.** `server/src/test/unit/api/assetSummaryReadRoutes.test.ts` keeps this branch's `productAccess` mock and takes main's two shared `rbac` mocks.
- **My Activities tag filter.** Main's `65d7915205` fixes the uuid comparison, so the filter matches again. The project task filter now matches only tasks whose tags the reader may see (`readableProjectTaggedIds`). The ticket filter is as on main.
- **`fetchProjectActivities` caller.** Main's new case in `projectTaskEvents.myActivities.integration.test.ts` called it without the reader this branch requires. The test now passes one; the parameter stays required.

### Verification

No live application check was made, and the full community production build was not run.

- PostgreSQL, 13 files: 1,136 passed (project mutation, search redaction, deletion foreign keys, staging, material catalog and access, description uploads, workflow project mutations, co-managed seat tags and shared projects). The two user activities database files passed 3.
- With the guard absent, both tag filter denial cases fail; the readable case passes either way.
- Server integration, 30 files: 328 passed and the one case above failed; after the test fix its file passed 7.
- Server unit: 150 files, 1,922 passed. Packages: authorization 696, projects 1,340, tags 77, reference data 48, scheduling 996, user activities 376 passed and 1 skipped.
- `UserActivitiesDashboard.focus.test.tsx` does not load: the package's Vitest alias does not resolve `@alga-psa/core/csvValues`. The config and importer are as on main. The two database files in that package need a database and were run through the workspace harness.
- Server and package typechecks, package builds, ESLint on the touched files (no errors), `test:nx` 19, `test:i18n` and the cycle check passed.

## Current open items

Remaining follow-ups are tracked on the delivery card for this plan.
