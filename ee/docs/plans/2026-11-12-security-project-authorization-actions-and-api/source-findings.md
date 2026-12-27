# Source findings (verbatim)
Lossless copy of every security follow-up card this plan consolidates. Do not edit; PRD.md and features.json are the working artifacts.

---

## Source card `2fcb6d41-6f2e-5bd2-a722-b54d51510492`: Security: tenant-scoping in updateProject

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4300** · merge `1d5e02cc4924` · review card `9f26c5c0-b550-5acc-9c75-735697c4081a`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **tenant-scoping** · high — `packages/projects/src/actions/projectActions.ts:1806-1806` (`updateProject`)
   - Check: An authorized project can be moved to an unauthorized client
   - Fingerprint: `packages/projects/src/actions/projectActions.ts#updateProject`

   **Evidence**
   `updateProjectSchema` permits `client_id` because it is a partial form of `projectSchema` (`packages/projects/src/schemas/project.schemas.ts:54-76,146-150`). The action authorizes only the stored pre-update project (`packages/projects/src/actions/projectActions.ts:1805-1807`) and immediately writes the validated patch. A user allowed to update a project for client A can submit client B's UUID and move the project, its phases, tasks, and related billing state into a client outside their portfolio. No decision is made against the post-update project. The PR did not introduce this defect; it was found by following the candidate-record trust boundary into update operations.

   **Suggested fix**
   After authorizing the current project, merge the patch with the stored authorization fields and authorize that candidate for mutation before writing it. Client changes should be evaluated using the same client-scope mechanism as creation.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `fe608d41-c5d2-5fdf-b4b4-0397870722ac`: Security: authz in updateTaskWithChecklist

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4283** · merge `5bc410b644d7` · review card `5791a559-4cd3-5c57-a84e-0de01d8f6649`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `packages/projects/src/actions/projectTaskActions.ts:624-624` (`updateTaskWithChecklist`)
   - Check: Project child mutations enforce only project read scope
   - Fingerprint: `packages/projects/src/actions/projectTaskActions.ts#updateTaskWithChecklist`

   **Evidence**
   An authenticated user with coarse project:update can submit a readable task from a project excluded by their project:update bundle rule. updateTaskWithChecklist passes the coarse check at packages/projects/src/actions/projectTaskActions.ts:614, resolves the owning project, but calls the default read-only authorizer at lines 624 and 504-518; it then writes the task at line 630 without evaluating project:update record rules. The same helper pattern is used by other task/checklist/dependency mutations. The merged PR did not introduce this defect and explicitly listed project child writes as a known gap. Risk check returned accepted=[] and sameFile=[].

   **Suggested fix**
   Add a shared assertProjectActionAllowed(projectId, action) boundary backed by createProjectReadAuthorizer(..., action), and route every project child update/delete through it so mutations use authorizeMutation and the appropriate action rules.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `6b5370a3-e0ab-5f5f-b028-7d8c7aa35ebc`: Security: authz in getProjectsWithPhases

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4284** · merge `d2237d793237` · review card `01f301da-5b14-5ded-8dfe-e4492001515d`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `packages/projects/src/actions/projectActions.ts:857-857` (`getProjectsWithPhases`)
   - Check: Project phase picker exposes phase names hidden by project read rules
   - Fingerprint: `packages/projects/src/actions/projectActions.ts#getProjectsWithPhases`

   **Evidence**
   An authenticated user assigned an allowing project-read rule with redactedFields ['phase_name'] or ['project_phases.phase_name'] can load the activity filter, which calls getProjectsWithPhases at packages/user-activities/src/hooks/useActivityFilterOptions.ts:77-86. The action projects only the project rows at packages/projects/src/actions/projectActions.ts:842-851, after phases were loaded separately at lines 799-808, and then returns the raw phase_id, phase_name and statuses at lines 853-858. Because phase data is attached after the project projection, the phase-name redaction has no object field on which to act. This was a pre-existing redaction bypass that the merged PR attempted, but failed, to cover.

   **Suggested fix**
   Preserve each project's redactedFields rather than reducing authorization to projected project rows, and project every attached phase through projectReadableRecord('phase', phase, redactedFields) before building the response. Apply the same mechanism to getProjectTreeData, which constructs labels from raw phases.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `7a22d789-c11d-5636-aaa2-005f1bdfc685`: Security: authz in assertProjectReadAllowed

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4280** · merge `b2cbeacab01d` · review card `28361a9d-a90e-5839-93e8-9d5da0b47196`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · medium — `packages/projects/src/actions/projectTaskStatusActions.ts:317-317` (`assertProjectReadAllowed`)
   - Check: Project status mutations fail open when project bundle rules are unavailable
   - Fingerprint: `packages/projects/src/actions/projectTaskStatusActions.ts#assertProjectReadAllowed`

   **Evidence**
   This pre-existing defect was found elsewhere and was not introduced by PR #4280. assertProjectReadAllowed catches bundle-rule failures and returns [] at packages/projects/src/actions/projectTaskStatusActions.ts:314-320, making the project decision unrestricted. An authenticated user with coarse project:update but an own/assigned project bundle can target an otherwise unreadable project while the authorization-rule query is failing; addStatusToProject checks only coarse update permission at line 392, trusts the fail-open helper at line 399, and inserts the mapping at lines 427-439. The same helper gates status copy, update, deletion, reordering, and project-status reads throughout the file.

   **Suggested fix**
   Construct this project boundary with createBundleNarrowingProvider and allow subject/rule lookup failures to deny or propagate. Reuse the shared project read decider introduced by the PR so project status actions cannot maintain a divergent authorization implementation.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `eb965030-35db-59f3-903e-19c88b0ec3e9`: Security: 2 findings in ApiProjectController.ts

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4162** · merge `bc7c384c1206` · review card `c0e11344-7986-53d4-9a3a-9ec18b926972`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (2)
1. **authz** · high — `server/src/lib/api/controllers/ApiProjectController.ts:1927-1927` (`getTaskChecklist`)
   - Check: Task checklist endpoint bypasses whole-task redaction
   - Fingerprint: `server/src/lib/api/controllers/ApiProjectController.ts#getTaskChecklist`

   **Evidence**
   GET /api/v1/projects/tasks/{taskId}/checklist resolves the task's parent and checks only whether the parent project is readable through assertTaskProjectAllowed (server/src/lib/api/controllers/ApiProjectController.ts:363-371, 1986-1993). It then returns the checklist without applying the task projector. The PR's projector explicitly treats project_tasks redaction as hiding the entire task resource (server/src/lib/api/controllers/apiRecordProjection.ts:120-144), so a targeted user or API key with redactedFields containing project_tasks can supply a known task ID and recover its checklist item names and descriptions. The merged PR did not introduce this defect; it left this subordinate collection outside the new projection boundary.

   **Suggested fix**
   Have the task guard return the parent read decision and project a minimal task through projectApiRecord('task', ...); return not-found when that projection is null. Apply a dedicated checklist projection before serialization, including suppression when the task or checklist relation is hidden.
2. **authz** · high — `server/src/lib/api/controllers/ApiProjectController.ts:700-700` (`getTaskStatusMappings`)
   - Check: Project status-mapping endpoint returns relations hidden by the project policy
   - Fingerprint: `server/src/lib/api/controllers/ApiProjectController.ts#getTaskStatusMappings`

   **Evidence**
   getTaskStatusMappings authorizes and projects only the parent project, then returns ProjectService.getProjectTaskStatusMappings verbatim (server/src/lib/api/controllers/ApiProjectController.ts:700-760). The service exposes mapping rows, custom names, status names, and closed-state data (server/src/lib/services/ProjectService.ts:1529-1554). Consequently, a project read rule with redactedFields such as project_status_mappings or project_status_mappings.custom_name still permits GET /api/v1/projects/{id}/task-status-mappings to return those values. The PR did not introduce the issue; it fixed project representations while leaving this related-resource response unprojected.

   **Suggested fix**
   Add a status-mapping projection definition and feed it the parent's redactedFields. Suppress the collection when the relation is hidden and redact dependent derived values such as status_name before returning individual mappings.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `3ce07185-99ca-5d44-862b-8469e39d5535`: Security: 2 findings in projectActions.ts

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4034** · merge `fc901b56ca94` · review card `29e75475-fc02-5da4-bd5a-0c2accc66735`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (2)
1. **authz** · high — `packages/projects/src/actions/projectActions.ts:970-970` (`updatePhase`)
   - Check: Phase mass assignment permits moving a phase into an unauthorized project
   - Fingerprint: `packages/projects/src/actions/projectActions.ts#updatePhase`

   **Evidence**
   updatePhase authorizes only the phase's current parent project (packages/projects/src/actions/projectActions.ts:970-983), then spreads the caller's Partial<IProjectPhase> into ProjectModel.updatePhase (lines 984-988). The model writes every supplied field, including project_id and tenant (packages/projects/src/models/project.ts:584-601). A user with project:update and access to one project can submit that project's phase ID with project_id set to a same-tenant project they cannot read, injecting or moving the phase into the unauthorized project without authorizing the destination. This was found elsewhere and was not introduced by the PR.

   **Suggested fix**
   Use a runtime allowlisted phase-update command excluding phase_id, project_id, tenant, and timestamps. If reparenting is supported, make it a separate operation that authorizes both source and destination projects.
2. **authz** · high — `packages/projects/src/actions/projectActions.ts:2248-2248` (`updateProjectStructure`)
   - Check: Project structure updates can modify tasks belonging to unrelated unauthorized projects
   - Fingerprint: `packages/projects/src/actions/projectActions.ts#updateProjectStructure`

   **Evidence**
   updateProjectStructure checks project:update and authorizes only the caller-supplied projectId (packages/projects/src/actions/projectActions.ts:2248-2257). ProjectModel.updateStructure then updates every supplied task using only task_id and tenant; it never verifies that the task belongs to projectId, and spreads the remaining Partial<IProjectTask> fields into the row (packages/projects/src/models/project.ts:1080-1118). An attacker can provide an accessible projectId plus a known task ID from a restricted same-tenant project and change its name, status, assignment, phase, or identity fields. This was found elsewhere and was not introduced by the PR.

   **Suggested fix**
   Resolve every addressed phase and task to its owning project inside the transaction and reject the whole command unless all belong to the authorized projectId. Apply separate runtime allowlists for phase and task mutations, excluding IDs, parent IDs, tenancy, and server-maintained fields.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `f04fd674-f392-5f29-890c-bc55a948e801`: Security: authz in createTemplateFromProject

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4233** · merge `0935c7bbef9e` · review card `75628fe6-55eb-5ca4-ac39-30674acde39b`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `packages/projects/src/actions/projectTemplateActions.ts:217-217` (`createTemplateFromProject`)
   - Check: Restricted projects can be cloned into globally readable templates
   - Fingerprint: `packages/projects/src/actions/projectTemplateActions.ts#createTemplateFromProject`

   **Evidence**
   createTemplateFromProject checks only tenant-wide project:create at packages/projects/src/actions/projectTemplateActions.ts:217. Despite the following comment saying it verifies access, lines 219-225 merely load the project by tenant and ID and never invoke the record-level project authorization kernel. It then copies phase names and descriptions at lines 247-280, task names, rich-text descriptions, assignments, and service IDs at lines 333-380, and dependencies and checklist content at lines 407-449. A user with project:create and project:read whose bundle or record rules deny a particular project can submit that project's UUID to POST /api/projects/templates, obtain the template ID, and retrieve the copied data through GET /api/projects/templates/{id}; template detail authorization checks only global project:read at lines 537-548 and returns all copied tasks and checklists at lines 554-608. The established record-level guard loads the project and rejects denied records at packages/projects/src/lib/projectReadAuthorization.ts:167-183. This defect predates the PR for session callers; the PR expanded it to API-key callers.

   **Suggested fix**
   Inside the cloning transaction, authorize the source project through the shared project read decider before reading or copying any child rows. Deny cloning when the record decision is denied, and ensure fields hidden by an authorization redaction decision are not reproduced in the template.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `52a6db80-e18d-5d88-bdb7-0126b24f32e9`: Security: authz in searchProjectListIds

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4040** · merge `afc3ef484b44` · review card `0bcfd420-0390-5dd2-8c2c-18f1fc38ec27`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · medium — `packages/projects/src/actions/projectActions.ts:658-658` (`searchProjectListIds`)
   - Check: Project-list search is an oracle for redacted names and content
   - Fingerprint: `packages/projects/src/actions/projectActions.ts#searchProjectListIds`

   **Evidence**
   `searchProjectListIds` searches the unmasked `app_search_index` vector, title, subtitle, metadata, and project-task comments before evaluating record authorization (`packages/projects/src/actions/projectActions.ts:658-721`). It subsequently checks only the boolean allow/deny result and returns matching project IDs (`packages/projects/src/actions/projectActions.ts:723-734`); per-project `redactedFields` never affect the searched relation. An authenticated user allowed to know a project exists but denied its name, description, task text, or comments can submit guessed terms and observe whether that project's ID is returned, disclosing hidden content through a match oracle. The project UI invokes this action for ordinary searches (`packages/projects/src/components/Projects.tsx:537`). The merged PR did not introduce this; the investigation found it elsewhere.

   **Suggested fix**
   Run matching against an authorization-projected search relation whose vector, title, subtitle, body, comments, counts, and ranking are built only from visible fields. Reuse the masked-relation approach in `withProjectSearchAccess` instead of filtering raw-index matches afterward.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.

Acceptance: the human review guide accounts for every security finding: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `ff77d10c-5091-503d-bc15-657f81bacca5`: Security: authz in createStatus

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4065** · merge `96d7ae3c3168` · review card `bd0a722d-6596-5fed-a471-55860185ddc7`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `packages/reference-data/src/actions/status-actions/statusActions.ts:110-110` (`createStatus`)
   - Check: Project and interaction status CRUD actions omit authorization
   - Fingerprint: `packages/reference-data/src/actions/status-actions/statusActions.ts#createStatus`

   **Evidence**
   This was found elsewhere and was not introduced by the PR. createStatus rejects ticket statuses but performs no permission check before inserting project, project-task, or interaction statuses (packages/reference-data/src/actions/status-actions/statusActions.ts:110-180). updateStatus changes those statuses at lines 203-306, and deleteStatus deletes them through deleteEntityWithValidation at lines 393-438, again after authentication alone. These actions are imported by project and interaction settings clients, so an authenticated user without settings authority can invoke their server-action references to add, rename, reorder, close, default, or delete workflow statuses. The established deletion policy requires project:update for project/project-task statuses and settings:delete otherwise (packages/auth/src/lib/preCheckDeletion.ts:22-34 and 83-99), demonstrating the missing boundary.

   **Suggested fix**
   Resolve the effective status type before any mutation and enforce a shared type-aware policy: project permissions for project/project-task statuses and settings permissions for interaction statuses, with action-appropriate create/update/delete checks.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `f68f29f8-57bc-5593-b0cb-90ca97e9ec78`: Security: authz in preCheckDeletion

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4157** · merge `6e7bf89f158d` · review card `22f47eab-cd4e-5afe-bdb6-93bae33db7af`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · medium — `packages/auth/src/lib/preCheckDeletion.ts:111-111` (`preCheckDeletion`)
   - Check: Hidden projects disclose dependency metadata before record authorization
   - Fingerprint: `packages/auth/src/lib/preCheckDeletion.ts#preCheckDeletion`

   **Evidence**
   preCheckDeletion applies record-level authorization only when entityType is `ticket` at packages/auth/src/lib/preCheckDeletion.ts:97-111. For projects it checks only coarse RBAC at :112-117 and then calls validateDeletion at :120. Project validation counts interactions, schedule entries, time entries, materials, stock claims, asset associations, and ticket links (packages/core/src/config/deletion/index.ts:442-477), returning their types and counts at packages/core/src/server/deletion/deletionValidation.ts:104-143. Thus a bundle-restricted user retaining a hidden project UUID but holding `project:delete` can distinguish it from a missing project and enumerate its dependencies. Calling deleteProject directly has the same leak because deleteEntityWithValidation runs at projectActions.ts:1880 before the record gate in its callback at :1881. The PR did not introduce this issue; it fixed the identical ordering defect for tickets while leaving other record-scoped entities unchanged.

   **Suggested fix**
   Introduce a record-authorization registry for deletion-capable entity types and invoke the appropriate `delete` gate before all dependency validation. Recheck the same gate inside the deletion transaction before mutation, and return a metadata-free denial for missing or inaccessible records.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `5b2d6622-448d-5c5c-a288-8a6bff802081`: Security: authz in update

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4023** · merge `1688b9a2a13a` · review card `d85d1b21-05a3-58dd-83e2-11020a906f2f`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `server/src/lib/api/controllers/ApiProjectController.ts:1907-1907` (`update`)
   - Check: Project updates authorize against read scope instead of update scope
   - Fingerprint: `server/src/lib/api/controllers/ApiProjectController.ts#update`

   **Evidence**
   PUT /api/v1/projects/{id} maps directly to update (server/src/app/api/v1/projects/[id]/route.ts:13). After coarse project:update RBAC, update calls assertProjectReadAllowed and then persists the update (server/src/lib/api/controllers/ApiProjectController.ts:1913-1923); that assertion invokes authorizeApiResourceRead for resource project (server/src/lib/api/controllers/ApiProjectController.ts:82-105). Bundle rules are selected by exact resource and action, with no matching rule falling through to allow-all (packages/authorization/src/kernel/providers/bundleProvider.ts:73-85). Consequently a user whose project:read rule admits a project but whose project:update rule excludes it can update it through this endpoint; the shipped Project Delivery Team bundle itself defines different read and update scopes (server/src/lib/authorization/bundles/starterBundles.ts:26-32). The merged PR did not introduce this defect; it explicitly identified the analogous project pattern.

   **Suggested fix**
   Add a shared project action assertion built on authorizeApiResource, require both readable scope and the requested mutation action, and migrate update, delete, bulk, phase, task, and checklist mutations to the corresponding action-aware check.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.

Acceptance: the human review guide accounts for every security finding: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `c6562567-2d1b-5733-ba52-9256f89632f2`: Security: authz in POST

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4237** · merge `7d63b44ba3b6` · review card `12dba9eb-12b4-57bb-80d7-fedd1f5dc970`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `server/src/app/api/projects/templates/route.ts:49-49` (`POST`)
   - Check: Project-template API-key routes bypass product entitlement gating
   - Fingerprint: `server/src/app/api/projects/templates/route.ts#POST`

   **Evidence**
   The project-template POST route delegates API-key authentication to runWithApiKeyOrSession (server/src/app/api/projects/templates/route.ts:49-55). That helper calls authenticateApiKeyRequest directly, which authenticates and rate-limits but does not apply product API behavior (server/src/lib/api/middleware/apiAuthMiddleware.ts:52-92). Normal API-key middleware separately invokes resolveProductApiBehavior (apiAuthMiddleware.ts:98-119). Unmatched API paths are permitted only for the PSA product and denied for algadesk and co_managed (server/src/lib/products/productSurfaceRegistry.ts:473-479); /api/projects/templates has no matching product rule. Consequently, an internal API key in a non-PSA deployment can invoke PSA-only template creation and related template operations if its user has project permissions. PR #4237 is documentation-only; referenced PR #4233 introduced the API-key calls that bypass the normal product gate.

   **Suggested fix**
   Make the general API-key/server-action bridge execute the same shared product-entitlement gate as withApiKeyAuth before invoking an action. Authentication and product authorization should be one reusable boundary rather than independently assembled route behavior.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.
