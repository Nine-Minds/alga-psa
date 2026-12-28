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
