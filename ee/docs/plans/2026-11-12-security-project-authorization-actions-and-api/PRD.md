# PRD — Enforce record-level project authorization across project actions, templates and the project API

- Slug: `2026-11-12-security-project-authorization-actions-and-api`
- Date: `2026-11-12`
- Status: Draft
- Standards: `docs/AI_coding_standards.md`

## Summary

Fourteen security findings from post-merge reviews share one root: project work is gated by a coarse RBAC check ("may this user touch projects at all") plus a record-level decision that is made against the wrong thing. Mutations are authorized with the read scope instead of the update/delete scope, candidate (post-write) records are never authorized, child rows addressed by ID are not tied back to the authorized project, redaction is applied to the project row but not to the phases, checklists, status mappings and search index attached to it, a status-CRUD module has no permission check at all, and two surfaces (deletion preflight, template API-key bridge) skip a gate that sibling code applies.

This plan fixes them with one shared mechanism (an action-aware, fail-closed project authorization boundary plus redaction projection helpers) and applies it to each surface, instead of 14 independent patches.

## Problem

Each item below is a judgment from an automated review, with evidence. The implementer must confirm each by reading code on `main` (line numbers have drifted since the reviews), then fix it with a regression test that fails without the fix, or record why it is not real.

1. `updateProject` authorizes only the stored project, then writes a patch that may change `client_id` / `assigned_to`; a project can be moved to a client outside the caller's scope.
2. `updateTaskWithChecklist` (and the same-helper child mutations) use the read-only project authorizer, so a project excluded by the caller's update rule can still be written.
3. `getProjectsWithPhases` (and `getProjectTreeData`) return raw phase names and statuses after only a boolean project allow/deny, bypassing phase-name redaction.
4. Project status actions swallow authorization-rule lookup failures (`catch -> []`) and treat that as "unrestricted"; they also keep a private copy of the kernel construction. The shared decider has the same swallow.
5. Checklist API endpoint skips the task projection (task-level redaction does not hide checklist items).
6. Task-status-mapping API endpoint returns mapping rows, custom names and status names unprojected.
7. `updatePhase` spreads the caller's partial phase into the model, including `project_id` and `tenant`, so a phase can be moved into an unauthorized project.
8. `updateProjectStructure` authorizes only the supplied `projectId`, then updates tasks by `task_id` alone and spreads arbitrary fields, so tasks of unrelated restricted projects can be modified.
9. `createTemplateFromProject` checks only tenant-wide `project:create`, then copies a project's phases, tasks, assignments, checklists and dependencies into a globally readable template, without a record-level decision.
10. `searchProjectListIds` searches the unmasked search index before authorization, so it is a match oracle for redacted names, descriptions, task text and comments.
11. `createStatus` / `updateStatus` / `deleteStatus` have no permission check for project, project-task and interaction statuses.
12. `preCheckDeletion` (and `deleteProject`) compute dependency metadata for a project before the record-level gate, so a hidden project is distinguishable from a missing one.
13. `PUT /api/v1/projects/{id}` authorizes against read scope; the same pattern applies to delete, bulk, phase, task and checklist mutations.
14. `/api/projects/templates` routes go through `runWithApiKeyOrSession`, which authenticates but skips the product-entitlement gate that normal API-key middleware applies.

## Goals

- One shared, action-aware project authorization boundary used by every project mutation (server actions and REST), failing closed when rules cannot be resolved.
- Candidate-record authorization: any write that can change authorization-relevant fields (client, assignee, owning project/phase) authorizes the resulting record, not just the stored one.
- Child mutations are tied to the authorized project (ownership check in-transaction) and use runtime field allowlists.
- Redaction decisions carry through to everything attached to a project: phases, tree labels, checklist items, status mappings, list search, templates.
- A type-aware permission policy for status CRUD, and a record-authorization registry for deletion preflight.
- API-key bridge and entitlement are one reusable boundary.
- Every finding is individually accounted for (fixed with a failing-without-the-fix regression test, or refuted with code evidence).

## Non-goals

- Redesigning the authorization kernel, bundle format or the redaction vocabulary.
- Changing coarse RBAC definitions or starter bundles.
- Ticket, asset, billing, CRM or document authorization (other consolidated plans cover those).
- UI changes beyond tolerating denied/redacted responses already handled today.
- Production-readiness extras (metrics, audit logging, rollout flags).

## Users and Primary Flows

- MSP users with a bundle whose read, update and delete rules differ per project (for example the shipped delivery-team bundle): editing projects, phases, tasks, statuses and checklists in the project UI and via API keys.
- Users with redaction rules (co-managed or otherwise) viewing phase pickers, tree filters, list search, templates and REST resources.
- Admins managing project, project-task and interaction statuses in settings.
- API-key integrations calling `/api/v1/projects/**` and `/api/projects/templates/**`.

Legitimate flows must keep working: a user whose rules admit the project for the needed action sees no change.

## Mechanism

### Action-aware project boundary
Extend the single shared module `packages/projects/src/lib/projectReadAuthorization.ts` (already used by project, task, staging, import/export and comment code) with `assertProjectActionAllowed(conn, tenant, user, projectId, action)` for `read | update | delete`. Writes decide through the kernel's mutation path (`authorizeMutation`, as ticket record authorization does) so action rules, not read rules, are evaluated. It returns the loaded project and the redaction set. The three action files stop defining private copies (`assertProjectReadAllowed`, `assertProjectReadAllowedById`, the kernel build in `projectTaskStatusActions.ts`). The REST controller gets the same shape built on `authorizeApiResource` (`server/src/lib/api/controllers/authorizationKernel.ts`), requiring readable scope and the requested action.

### Fail-closed rule resolution
The `resolveRules` callbacks that `catch -> []` become propagating. A rule/subject lookup error denies (or surfaces as an error); it never degrades to an unrestricted decision. The existing source-string contract test that pins the swallow line must be updated.

### Candidate-record authorization
For updates, build the candidate (stored fields merged with the validated patch for `client_id`, `assigned_to`, owning project/phase) and authorize it for mutation before writing. Creation and update share the same client-scope decision so they cannot diverge.

### Runtime allowlists and command ownership
Phase and task update commands use explicit runtime allowlists (no `phase_id`, `project_id`, `tenant`, timestamps, server-maintained fields). `updateProjectStructure` resolves every addressed phase/task to its owning project inside the transaction and rejects the entire command unless all belong to the authorized project. Reparenting, if supported, is a separate operation authorizing source and destination.

### Redaction projection
Keep each project's `redactedFields` with its allow decision (`createProjectReadDecider`/`decideAuthorizedProjects` already return them) and project attached phases, tree labels, checklists and status mappings through the existing projection helpers (`projectApiRecord` and the phase/task definitions in `server/src/lib/api/controllers/apiRecordProjection.ts`, and the co-managed field-mask helpers). For REST subordinate collections add definitions where missing (checklist, status mapping) and suppress the collection when the relation is hidden. For list search, match against an authorization-projected relation built the way `withProjectSearchAccess` (`packages/search/src/projectSearchAccess.ts`) builds its masked relation, so vectors, titles, ranking and counts only see visible fields.

### Deletion record-authorization registry
`preCheckDeletion` looks up a registered record gate by entity type (project first; ticket already handled) and runs the `delete` gate before dependency validation. The same gate is rechecked inside the deletion transaction. Denials for hidden and missing records are identical and carry no dependency metadata. `deleteProject` runs the gate before `deleteEntityWithValidation` computes dependencies.

### One authentication-and-entitlement boundary
`runWithApiKeyOrSession` performs the same product-entitlement check as `withApiKeyAuth` (`resolveProductApiBehavior` via `getTenantProduct`) before running the action, so every caller inherits it.

## Per-area fix approach

- Project actions (`projectActions.ts`): `updateProject` candidate authorization (F001, F020); `updatePhase` allowlist (F007); `updateProjectStructure` ownership + allowlists (F008); phase/tree redaction (F003, F018); list search (F010); `deleteProject` gate ordering (F021); migrate mutations off the read assertion (F016).
- Project task actions (`projectTaskActions.ts`): all child mutations through the action-aware boundary (F002, F016), destination-phase authorization (F019).
- Project status actions (`projectTaskStatusActions.ts`): shared fail-closed boundary (F004).
- Reference-data status actions (`statusActions.ts`): type-aware policy, resolving the effective status type (and requested type on update) before any mutation, aligned with `preCheckDeletion` (project:update for project/project-task statuses, settings permission otherwise) (F011).
- Deletion preflight (`preCheckDeletion.ts`, core deletion config) (F012, F021).
- Project templates (`projectTemplateActions.ts`, template routes): source project decision inside the cloning transaction, redacted fields not copied (F009); entitlement through the bridge (F014, F022).
- REST (`ApiProjectController.ts`, `ProjectService.ts`): action-aware assertion on all mutations (F013, F017); checklist and status-mapping projection (F005, F006).

## Data / API / Integrations

No schema migration is expected. Behavior changes are denials and masking where policy already says so. REST responses for redacted callers lose or null the redacted values; callers without redaction rules are unaffected. `POST /api/projects/templates` returns the product-denied error for ineligible products.

## Security / Permissions

Standards: use the shared module and existing helpers; do not add near-duplicates. Follow tenant-scoped query helpers (`tenantDb`) already in these files. Fail closed. Do not reveal existence or dependency metadata for records the caller cannot see.

## Rollout / Migration and ordering/risk notes

- Land the shared boundary and fail-closed change first (F015); everything else is a caller migration.
- Risk: users whose update rule is narrower than their read rule (for example the delivery-team starter bundle) will now be denied writes they could previously make; this is the intended fix. Check starter bundles and UI affordances so buttons for denied actions degrade gracefully.
- Risk: fail-closed rule resolution turns transient rule-lookup errors into denials; keep the error distinguishable in logs and not swallowed.
- Risk: allowlists can reject fields the UI sends today (for example `updateProjectStructure` payloads carrying extra keys); inventory UI callers before tightening, and strip rather than reject where the UI sends derived fields.
- Risk: `updateStatus` can change `status_type`; both types must pass.
- Search masking changes ranking for redacted callers only; benchmark the projected relation on a large index.
- The entitlement gate in the bridge also covers other callers (v1 client/asset notes routes); confirm none rely on the gap.
- Findings were written against earlier merge commits and `main` has moved: see SCRATCHPAD for per-finding status on current `main`. Nothing is dropped because it looks fixed; each feature is `verifyFirst`.

## Open Questions

- What exactly does `createProject` enforce for `client_id` on `main`? (F020: establish this before wiring "same mechanism as creation".)
- Which settings permission (create/update/delete) should interaction statuses require, to stay consistent with `deleteInteractionType` and `preCheckDeletion`?
- Should denied/hidden deletion targets map to not-found semantics for internal users too (as the ticket `conceal: 'all'` option does)?

## Acceptance Criteria (Definition of Done)

- Every feature in `features.json` is either fixed with a regression test that fails without the fix, or closed with a recorded refutation (file:line evidence) in SCRATCHPAD.md.
- A user whose read rule admits a project but whose update/delete rule excludes it cannot update, delete, bulk-edit, or edit phases, tasks, statuses, checklists, dependencies through actions or REST.
- Moving a project to an out-of-scope client, a phase or task to an unauthorized project, or a task to a foreign project via structure updates is denied with nothing written.
- Rule-lookup failures never produce an allow.
- Phase names, checklists, status mappings and search matches honor redaction; project list search cannot confirm hidden terms.
- Status CRUD requires the type-appropriate permission; ticket status rejection is unchanged.
- Hidden and missing projects are indistinguishable in deletion preflight and `deleteProject`; no dependency metadata leaks.
- Template creation from a denied project fails with no rows created; template routes enforce product entitlement for API keys.
- Existing contract tests updated, `tests.json` implemented, no private authorization-kernel copies remain in project action files.

## Source cards

Original review PRs are in `source-findings.md` (verbatim copy of every card; do not edit).

| Card id | Original title | Original PR |
|---|---|---|
| 2fcb6d41-6f2e-5bd2-a722-b54d51510492 | Security: tenant-scoping in updateProject | #4300 |
| fe608d41-c5d2-5fdf-b4b4-0397870722ac | Security: authz in updateTaskWithChecklist | #4283 |
| 6b5370a3-e0ab-5f5f-b028-7d8c7aa35ebc | Security: authz in getProjectsWithPhases | #4284 |
| 7a22d789-c11d-5636-aaa2-005f1bdfc685 | Security: authz in assertProjectReadAllowed | #4280 |
| eb965030-35db-59f3-903e-19c88b0ec3e9 | Security: 2 findings in ApiProjectController.ts | #4162 |
| 3ce07185-99ca-5d44-862b-8469e39d5535 | Security: 2 findings in projectActions.ts | #4034 |
| f04fd674-f392-5f29-890c-bc55a948e801 | Security: authz in createTemplateFromProject | #4233 |
| 52a6db80-e18d-5d88-bdb7-0126b24f32e9 | Security: authz in searchProjectListIds | #4040 |
| ff77d10c-5091-503d-bc15-657f81bacca5 | Security: authz in createStatus | #4065 |
| f68f29f8-57bc-5593-b0cb-90ca97e9ec78 | Security: authz in preCheckDeletion | #4157 |
| 5b2d6622-448d-5c5c-a288-8a6bff802081 | Security: authz in update | #4023 |
| c6562567-2d1b-5733-ba52-9256f89632f2 | Security: authz in POST | #4237 |

Every finding is a judgment with evidence, not proof: the implementer confirms by reading code, then fixes and adds a failing-without-the-fix regression test, or records why it is not real.
