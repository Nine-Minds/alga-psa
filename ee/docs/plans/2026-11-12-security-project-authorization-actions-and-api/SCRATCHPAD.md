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
