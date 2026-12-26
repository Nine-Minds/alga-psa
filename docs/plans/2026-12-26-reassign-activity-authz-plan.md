# Authorize activity reassignment and the other activity writers

Status: design plan, written before implementation. Read against `0e32eb5133` (`origin/main`). Findings come from reading the code and the local database schema; no test or exploit was run.

Source: security review of PR #4329, finding f1 (high), `packages/user-activities/src/actions/activityStatusActions.ts#reassignActivity`. Ticket alga-2026-0003783.

## 1. Defect

**Confirmed on main.** `reassignActivity` (`activityStatusActions.ts:603`) writes `tickets.assigned_to` (`:641-652`) from a caller-supplied ticket ID and assignee ID. `withAuth` only establishes the user and tenant. Any signed-in user of the tenant, including a client portal user, can reassign any of its tickets by UUID.

The same write has two more faults:

- **The assignee is not validated.** An inactive, client or service user is accepted.
- **Additional agents are not moved.** `ticket_resources` has a foreign key on `(tenant, ticket_id, assigned_to)`, so reassigning a ticket that has additional agents should fail with a database error.

`ticket:update` alone is not enough: client portal roles also hold a `ticket:update` permission. The check must refuse client users explicitly.

### Every exported action in the file

| Action | Ticket | Project task | Schedule | Workflow task | Time entry |
| --- | --- | --- | --- | --- | --- |
| `updateActivityStatus` `:49` | **No check** | Checked | **No check** | **No check** | **No check** |
| `updateActivityStatusById` `:167` | **No check** | Checked | **No check** | **No check** | Refused |
| `updateActivityPriority` `:446` | **No check** | Checked | Refused | **No check** | Refused |
| `updateActivityPriorityById` `:542` | **No check** | Checked | Refused | Refused | Refused |
| `reassignActivity` `:603` | **No check** | Checked | **No check**, and broken | **No check** | Refused |
| `getActivityStatusOptions` `:363` (read) | **No check** | **No check** | Returns `[]` | Returns `[]` | Returns `[]` |

- **Project task writes are sound.** `assertTaskEditAllowed` checks permission, project read and update rules, fields and the actor's assignee scope. `updateProjectTask` validates the assignee.
- **Time entry status is the most serious sibling.** `updateActivityStatus(id, TIME_ENTRY, 'APPROVED')` sets `approval_status` directly, so a user could approve their own time.
- **Schedule reassignment cannot work today.** It writes `schedule_entries.assigned_user_ids`, a column that does not exist. Assignees live in `schedule_entry_assignees`.
- **Status by name can pick the wrong status.** `updateActivityStatus` takes the first status with that name, from any board or status type.

### What the UI uses

| Caller | Action | Types |
| --- | --- | --- |
| `InlineStatusPicker.tsx` | `getActivityStatusOptions`, `updateActivityStatusById` | Ticket, project task |
| `InlinePriorityPicker.tsx` | `updateActivityPriorityById` | Ticket, project task |
| `ActivityActionMenu.tsx` | `updateActivityStatus` | No working path found |

`ActivityActionMenu` offers "Complete" only for workflow tasks that have a form, and those open the drawer. It imports `reassignActivity` but never calls it. Searches of `packages`, `server/src` and `ee` found no other product caller. The unguarded schedule, workflow task and time entry branches therefore appear unused, but remain exported server actions.

## 2. Design

### One shared ticket assignment command

Add `shared/services/tickets/ticketAssigneeCore.ts`, beside `teamAssignmentCore.ts`, with two functions:

**`authorizeTicketUpdate(trx, tenant, user, ticketId)`**

1. Refuse a user who is not an MSP principal (`isMspPrincipalUserType`).
2. Require `ticket:update`, using `hasPermission` from `@alga-psa/authorization/rbac`.
3. Lock the ticket row with `FOR UPDATE`.
4. Call `authorizeTicketRecordAccess` with `action: 'update'` and the locked row.
5. Return the row.

**`assignTicketToUser(trx, tenant, user, ticketId, assigneeId | null)`**

1. Call `authorizeTicketUpdate`.
2. If the assignee is unchanged, stop without writing.
3. Refuse a bundled child whose master is in `sync_updates` mode (`TicketBundleAssignmentLockedError`).
4. Call `assertActorMayAssign`, which limits whom a seat technician may assign.
5. Call `TicketModel.updateTicket`.

`TicketModel.updateTicket` already validates the assignee (`assertHumanWorkAssignee`), moves additional agents, keeps the team rule and advances the seat work revision. It does not authorize the caller, check the bundle lock or check whom the actor may assign, so the new function adds those.

### Why not `updateTicketInTransaction`

It is the fullest path: it also publishes `TICKET_ASSIGNED`, writes the activity timeline and copies the change to bundled children. But it lives in `@alga-psa/tickets`, which `@alga-psa/assets` may not import (tickets → inventory → assets). Assignment callers there could not use it, and there would be two mechanisms. `shared` already depends on `@alga-psa/authorization`, and both packages already depend on `shared`.

### Coordination

The shared file is added here so that other ticket assignment callers can reuse `assignTicketToUser`, which accepts `null` for unassigning.

### Per activity type

- **Ticket:** `reassignActivity` calls `assignTicketToUser`. The four status and priority writers call `authorizeTicketUpdate` before any lookup or write. Their write behaviour does not change.
- **Project task:** no change to writes.
- **Schedule, workflow task, time entry:** refuse as unsupported, before any query (decision D1). Each type already has its own rules for calendar access, task access or time approval. Copying those here for unused branches would create a second version to maintain.
- **`getActivityStatusOptions`:** require ticket read, or project read for tasks, and return `[]` when refused.

## 3. Files

| File | Change |
| --- | --- |
| `shared/services/tickets/ticketAssigneeCore.ts` | New: the two functions above |
| `packages/user-activities/src/actions/activityStatusActions.ts` | Use them; refuse the three unused types; check reads |
| `packages/projects/src/lib/projectTaskWriteAuthorization.ts` | Add a small task read check, if no existing helper fits |
| `packages/user-activities/src/actions/activityStatusActions{Reassign,StatusUpdates,Priority,Options}TenantScoped.contract.test.ts` | Update source-text assertions that name the removed queries |
| `server/src/test/unit/product/support/permissionCoveragePinned.ts` | Remove the `getActivityStatusOptions` pin; the list must shrink once a check exists |
| `server/src/test/unit/product/support/readCoveragePinned.ts` | Same, if its contract reports the pin as stale |
| `server/src/test/integration/itilUpdateWriters.integration.test.ts`, `itilSecondBoardSurfaces.integration.test.ts` | They mock `@alga-psa/auth` permissions, not `@alga-psa/authorization/rbac`; give their user `ticket:update` |
| `server/src/test/integration/authorization/reassignActivityAuthz.integration.test.ts` | New regression suite |

No migration, role or API change.

### Compatibility risks

| Risk | Handling |
| --- | --- |
| Users without `ticket:update`, or narrowed by a bundle, lose inline status and priority edits | Intended. Both pickers already show the error through `handleError`. Mention it in the release note. |
| Reassigning a bundled child now fails | Matches the ticket screen. |
| Clearing or changing an assignee now follows the team and additional-agent rules | Matches other ticket writers and removes the foreign key failure. |
| An unknown caller uses a refused type | None found. The error names the type, and the branch can be restored with its own check. |
| One extra policy read per ticket edit | Accepted, as on every other ticket write. |
| A failed policy lookup blocks the edit | Intended: the transaction rolls back. |

Rollback is a code revert.

## 4. Regression tests

Write the suite first and record its failures on unfixed code. Use real Postgres, real role and permission rows, the real authorization kernel and published bundles. Stand in only for the session, the database handle, cache revalidation and event publishing. Model it on `commentActions.mspBundleRestriction.integration.test.ts`, but do not mock `hasPermission`.

Every refusal must assert the error, an unchanged row (including `updated_at` and `updated_by`), unchanged `ticket_resources`, and no live update.

### Reassigning a ticket

| # | Case | Expected | On main |
| --- | --- | --- | --- |
| R1 | Internal user without `ticket:update` | Refused | Fails |
| R2 | Client portal user holding the client `ticket:update` permission, on their own client's ticket | Refused | Fails |
| R3 | `ticket:update`, but the bundle excludes the ticket | Refused | Fails |
| R4 | Bundle allows read but not update | Refused | Fails |
| R5 | Same bundled user, ticket in scope | Succeeds | Passes |
| R6 | Unrestricted user with `ticket:update` | Succeeds; stamp and live update correct | Passes |
| R7 | Assignee is inactive, a client user or a service user | Refused | Fails |
| R8 | Ticket has an additional agent | Succeeds; agent moved to the new assignee | Fails |
| R9 | New assignee is already an additional agent | Succeeds; duplicate row removed | Fails |
| R10 | Child of a `sync_updates` bundle; then a `link_only` child | Refused; succeeds | First part fails |
| R11 | Unknown ID; ID from another tenant | `Ticket not found`; other tenant's row unchanged | Fails |
| R12 | Seat technician assigns outside their client | Refused | Fails |

### Siblings

| # | Case | Expected |
| --- | --- | --- |
| S1 | R1 to R4 through each of the four ticket status and priority writers | Refused |
| S2 | R5 and R6 through the same writers | Succeed |
| S3 | Project task: no permission, then permitted, for status, priority and reassignment | Refused, then succeeds. Extends `projectTaskEvents.myActivities.integration.test.ts` |
| S4 | Schedule, workflow task and time entry, through every action that accepts them today, as an administrator | Refused; row unchanged |
| S5 | A user sets their own time entry to `APPROVED` | Refused; still `DRAFT` |
| S6 | `getActivityStatusOptions` for an excluded and an allowed ticket and task | `[]`; options |

### Proof for review

Run R3 and R5 with the fix, then remove only the record check. R3 must fail and R5 must still pass. This shows the test detects the defect and the fix does not simply refuse everyone. Also check the two inline pickers in the browser as an allowed and a refused user.

## 5. Decisions for human review

| # | Question | Recommendation |
| --- | --- | --- |
| D1 | Refuse schedule, workflow task and time entry changes here, or authorize each one? | **Refuse.** No working caller was found. The alternative is to call each type's own rules, which adds work. |
| D2 | Fix the four sibling ticket writers on this card? | **Yes.** Same file, same defect, one shared call. Fixing only `reassignActivity` leaves status and priority open. |
| D3 | Should reassigning from Activities notify the new assignee and write the ticket timeline? | **Not on this card.** It does neither today, and nothing in the UI calls it. |

## 6. Follow-ups outside this card

Tracked outside the repository.
