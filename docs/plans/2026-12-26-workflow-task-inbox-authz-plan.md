# Design: workflow task inbox authorization

Card `9cdf9845`, ticket alga-2026-0003779, finding f1 (high, authz) from the PR 4312 review.
Base: `origin/main` at `0e32eb5133`. Paths are abbreviated after first use.

## 1. The defect

**Confirmed.** `ee/packages/workflows/src/actions/workflow-actions/taskInboxCore.ts` loads a task by tenant and id, then acts on it without asking whether the caller may. A throwaway probe against real Postgres (CE migrations, isolated database, since removed) called the cores directly and gave:

| Caller and task | Result on main |
| --- | --- |
| Internal user without the role, task assigned to another role | Not in their list, but detail returned `context_data` and submit completed the task |
| The same with `user_type: 'client'` | Same result |
| Client user, unassigned pending task | Included in their list |
| Outsider claims a role task, then releases it | Claim succeeds; the task stays in their list afterwards because release keeps `claimed_by` |
| Second submit on a completed task | Succeeds and overwrites `response_data` |

### Sibling audit

REST routes are under `server/src/app/api/v1/workflows/tasks`. They reach the core through `ee/server/src/user-activities/workflowTaskActions.server.ts`. There is no REST reassign route.

| Entry point | Today | Change |
| --- | --- | --- |
| `GET /tasks`, `getUserTasks` | Filters by user, role, pool and claimant; admits client users; trusts a stale `claimed_by` | Shared predicate |
| `GET /tasks/{id}`, `getTaskDetails` | No check (`_user` ignored) | Guard |
| `POST /tasks/{id}/complete`, `submitTaskForm` | No access or status check | Guard, conditional write |
| `POST /tasks/{id}/claim`, `claimTask` | Status check only, outside the write transaction | Guard, conditional write |
| `POST /tasks/{id}/unclaim`, `unclaimTask` | Checks claimant; keeps `claimed_by` | Guard, clear the claim |
| `dismissTask` (`taskInboxActions.ts`) | Status check only | Guard, conditional write |
| `hideTask`, `unhideTask` (same file) | No check | Guard |

A second set of session actions in `packages/user-activities/src/actions` writes `workflow_tasks` without using the core. Guarding only the core would leave these open:

| Action | Today | Change |
| --- | --- | --- |
| `workflowTaskActions.ts`: `fetchTaskFormData` | Returns any task's `context_data` | Guard |
| `submitTaskForm` | Completes any task, no form validation | Guard; see decision D5 |
| `cancelWorkflowTask` | Cancels any task | Guard, open tasks only |
| `reassignWorkflowTask` | No check; the write also fails, because a raw JS array is bound to a `jsonb` column | Guard, validate assignee, fix the write |
| `activityStatusActions.ts`: `updateActivityStatus`, `updateActivityStatusById`, `updateActivityPriority`, `reassignActivity` (workflow-task branches) | No check; the status actions accept any string | Guard; allow only `completed` and `cancelled` as status |

Checked and already restricted: the EE activity feed (`workflowTasks.server.ts`) filters by user or role, and `fetchWorkflowTask` searches that feed. Workflow runs resume through a path that requires `workflow:manage`; completing an inbox task does not signal a run.

## 2. Authorization mechanism

New file `shared/workflow/persistence/workflowTaskAccess.ts`. It lives in `shared` because the CE package `user-activities` must not import the EE workflows package. It exports:

- `canAccessWorkflowTask(subject, task)`: the pure rule.
- `applyWorkflowTaskAccess(query, subject)`: the same rule as SQL, for the list. One test matrix covers both so they cannot drift.
- `loadAuthorizedWorkflowTask(trx, tenant, subject, taskId, { forUpdate })`: loads and authorizes, or throws the not-found error. Mutations use `forUpdate` and write in the same transaction.

### The rule

1. The caller must be `internal`, or `service` for a service principal's own key. Everyone else is refused, whatever the assignment says.
2. **Assigned task** (`assigned_users` or `assigned_roles` non-empty): the caller is a listed user or holds a listed role. `claimed_by` grants nothing here, so claims already taken through this bug stop working.
3. **Unassigned task**: while pending, any caller who passes rule 1. Otherwise only the claimant or the person who completed it.

Workflow tasks have no team column, so there is no team rule. Role ids come from the user record, which both session and API-key authentication load fresh on each request.

Status rules run after access: submit, dismiss and cancel need `pending` or `claimed`; claim needs `pending`. Each write repeats the status in its `WHERE` clause and treats zero rows as a conflict (409).

### Client portal boundary

Client-owned API keys are already refused. Rule 1 refuses client browser sessions as well, on the task routes and in the task server actions. This was read in code, not exercised over HTTP.

### Acting as another user

Service principals can send `X-Alga-Act-As`. `resolveActivityAuthContext` currently drops `viaPrincipalUserId`, so the core cannot tell. The plan carries the principal through as an optional field. For a role-assigned task, both the effective user and the principal must hold a listed role, matching `hasApiContextPermission`. For directly assigned or unassigned tasks, the effective user decides (decision D2).

### 404, not 403

A refused caller gets the same 404 and message as for a missing task, so ids cannot be probed. Form errors (400) and state conflicts (409) appear only after access passes.

### Accounting exceptions and system callers

`syncExceptionService.ts` creates, updates and resolves tasks directly in the table for background sync. It has no user and stays outside the guard. No other delegated completion caller was found.

It has a related bug that this fix would expose. `getAdminRoleId` takes the first role named "admin" with no ordering, and tenants have two: MSP Admin and client-portal Admin. If it picks the client one, no MSP user will be able to open the task. The fix:

- Select the role with `msp = true`.
- Refresh `assigned_roles` when an open exception recurs, which repairs affected rows without a migration.

## 3. Files and compatibility

| File | Change |
| --- | --- |
| `shared/workflow/persistence/workflowTaskAccess.ts` (new), `index.ts` | Rule, SQL predicate, loader |
| `shared/workflow/persistence/workflowTaskModel.ts` | Conditional complete and status updates; clear claim on release; write `completed_by` |
| `taskInboxCore.ts`, `taskInboxActions.ts` | Use the loader in every operation |
| `workflowTaskActions.server.ts`, CE stub `packages/user-activities/src/server/workflow-task-actions.ts` | Accept the optional principal |
| `server/src/app/api/v1/activities/utils.ts`, the five task routes | Carry the principal |
| `workflowTaskActions.ts`, `activityStatusActions.ts` | Guard the workflow-task paths |
| `syncExceptionService.ts` | MSP Admin role, refresh on recurrence |
| `server/src/lib/api/openapi/routes/workflowTasksV1.ts` | Document 404 for no access and 409 for closed tasks |
| Existing tests and `permissionCoveragePinned.ts` | Add `user_type` to mocks; drop pins that no longer apply |

No migration is needed. Behaviour that changes:

- Integrations that complete tasks by id with an ineligible user's key start getting 404.
- Resubmitting a completed task returns 409 instead of overwriting the response.
- Someone who claimed a role task without holding the role loses it. Eligible users can still complete it.
- A manager viewing a colleague's activities can still see workflow tasks in the list, but opening one they are not eligible for fails (decision D3).
- `completed_by` starts being written. The column and its foreign key already exist.

Mobile needs no change: its claim and complete buttons already follow assignment.

## 4. Regression tests

Extend `server/src/test/integration/api/workflowTasks.test.ts`, which runs the EE cores on real Postgres. Write the tests first and record the failures on main. Every refusal also asserts that the task row and its history are unchanged.

| Case | Expected | On main |
| --- | --- | --- |
| Non-admin reads, submits, claims, dismisses or hides an Admin-role task | Not found | Fails |
| Unlisted user, task assigned to another user | Not found | Fails |
| Client user: assigned, role-matched and unassigned tasks | Not found; empty list | Fails |
| Refused task compared with a random id | Same error | Fails |
| Claim, then release, by an outsider | Claim refused; stale `claimed_by` grants nothing | Fails |
| Submit twice, and two concurrent submits | One success, one conflict, first response kept | Fails |
| Principal without the role acting as an Admin | Not found | Fails |
| MSP Admin reads and submits an Admin-role task | Allowed | Passes |
| Directly assigned user reads and submits | Allowed | Passes |
| Internal user claims, submits and releases an unassigned task | Allowed | Passes |
| List compared with the rule across the full matrix | Same answer | Fails |

The concurrent case needs two committed connections, not the shared test transaction.

Further tests:

- **`user-activities` actions:** the same refusals and one allowed case for each guarded action, on real Postgres.
- **Accounting:** with both Admin roles present and the client one inserted first, a new exception gets the MSP role. A recurring one is repaired. A non-admin cannot remove it from `countOpen`.
- **Routes:** a unit test that the principal reaches the core and that refusal maps to 404. Vitest resolves the route seam to the CE stub, so the EE route is checked over HTTP on the running stack during review.

A search of the tier-1 runner and the workflow files did not find this test by name. Confirm that CI runs it.

## 5. Decisions and follow-ups for Human Review

| | Question | Recommendation |
| --- | --- | --- |
| D1 | Should MSP Admins override assignment on any task? | No. Admins see tasks assigned to them or to their roles. |
| D2 | When acting as a user, must the principal also be eligible for directly assigned and unassigned tasks? | No. A principal is never a named assignee, so requiring it would disable act-as for these tasks. |
| D3 | Should managers with `user_schedule` access open a colleague's task? | Not in this fix. That permission would otherwise expose every task by id. |
| D4 | May an eligible user complete an assigned task someone else has claimed? | Yes, as today. Blocking it could lock Admins out behind claims made through this bug. |
| D5 | Keep the duplicate `submitTaskForm` in `user-activities`? No component calls it, and it skips form validation. | Remove it, along with its dead import. |

Follow-ups, not in this change:

1. **Status spelling:** cancel writes `cancelled`; the enum and API use `canceled`.
2. **Hide is global:** one role member hiding a task hides it for all of them.

Other follow-ups are tracked outside this repository.
