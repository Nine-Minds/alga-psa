# Time-entry auto-assignment: ticket authorization (674e2694, PR #4329 f2)

PSA ticket alga-2026-0003793. Base `0e32eb5133` (origin/main).

Shortened for the public repository.

## Verdict

**The finding as written is already fixed on main.** PR #4653 (`04ab7138a1`, its F011/F015) landed after the
reviewed merge `10af40c78088`. The same function still has gaps next to that fix, and the workflow runtime has an
ungated copy of the side effect. This card should record the first and fix the second.

| Question | Main today | Evidence |
| --- | --- | --- |
| Auto-assign without `ticket:update`? | No. The entry saves; the ticket is unchanged | `timeEntryWriteCore.ts:686-696`, `timeEntryAuthorization.ts:333-368`; T007 passes |
| Log against a policy-hidden ticket? | No. The whole save is rejected before any write | `timeEntryWriteCore.ts:343`, `:369` (move); T005, T006 pass |
| Does an update auto-assign? | No. Staffing is in the insert branch only | `timeEntryWriteCore.ts:609-746` |
| Other `work_item_type` side effects? | `project_task` sets `assigned_to` / `task_resources`, gated by `project:update` plus project policy. Interaction, ad hoc and non-billable assign nothing | `:630-684` |
| Other entry points? | UI save, stopwatch, comment composer and REST all use `persistTimeEntry`. The workflow time actions staff tickets through their own copy (G3) | `timeDomain.ts:813-868` |

T005-T007 are in `server/src/test/integration/authorization/timeEntryWriteAdmissionAndLifecycle.integration.test.ts`;
all 5 tests in that file passed here on real Postgres.

### Gaps reproduced on main

A temporary real-Postgres probe (deleted, not committed) showed:

- **G1, lost assignment.** `ticketRow` is read without a lock at admission and reused at `:710-738`; the UPDATE
  filters on `ticket_id` only. A ticket assigned to someone else in between was overwritten with the entry owner.
  The permission decision uses the same stale row. From the code (not probed): the `ticket_resources` insert at
  `:719` can carry a stale `assigned_to`, which its foreign key would reject, failing the save.
- **G2, bundle lock bypassed.** An unassigned child of a `sync_updates` master was assigned directly. The normal
  ticket update paths refuse this.
- **G3, workflow copy is ungated.** The workflow time actions assigned a ticket without checking that the actor may
  update it. This is the original finding on another path.
- **G4, no `ticket:read` check.** A user holding only `time_entry:create`, with no bundle, saved time on a ticket and
  received its title. Nothing was assigned. The stopwatch start action already requires `ticket:read`
  (`stopwatchActions.ts:73`).
- **G5, existence leak.** A hidden ticket returns `Permission denied: Cannot access ticket`; a missing one returns
  `Ticket not found`.

Also, `canStaffTicketOnTimeEntry` catches every error, so a database fault is treated as "not allowed".

## Shared helper

Reuse `shared/services/tickets/ticketAssigneeCore.ts`, **owned by 420aed49** and also adopted by 2a891d21:
`authorizeTicketUpdate` and `assignTicketToUser` (MSP principal check, `ticket:update` on the transaction,
`FOR UPDATE`, `authorizeTicketRecordAccessConcealed` with `conceal: 'all'`, `TicketBundleAssignmentLockedError`,
`assertActorMayAssign`, `TicketModel.updateTicket`).

- If it has landed, import it. If this card lands first, create that path and contract. Never keep a private copy.
- The 420aed49 plan (`ac6165a7b6`) is unpushed; I have only the contract recorded on the board. Compare exact
  signatures before coding.
- Two needs to agree with 420aed49:
  1. Refusals must be distinguishable from faults, so this caller can skip on refusal and rethrow anything else.
     `conceal: 'all'` currently yields a plain `Error('Ticket not found')`. Prefer a typed error over matching text.
  2. All refusals must be raised before the first write, so the caller's transaction can still commit the entry.

## Changes

1. **`packages/scheduling/src/lib/timeEntryWriteCore.ts`**, ticket staffing branch:
   - Keep the unlocked "already on this ticket" check first, so the common case takes no lock.
   - Otherwise call `authorizeTicketUpdate`, and use the row it locked, not `workItemAccess.ticketRow`.
   - Unassigned: `assignTicketToUser`. Assigned to someone else: insert `ticket_resources` from the locked row.
   - Drop the raw `tickets` UPDATE and the direct `recordTicketAssigneeChange`; `TicketModel.updateTicket` does both.
   - Remove the `kind: 'system'` authorization bypass. No caller in the repo passes it.
2. **`packages/scheduling/src/lib/timeEntryAuthorization.ts`**:
   - Replace `canStaffTicketOnTimeEntry` with the shared helper. In `canStaffProjectTaskOnTimeEntry`, stop
     swallowing faults.
   - `assertTimeEntryWorkItemAccess`, ticket case: require `ticket:read` (D2) and conceal hidden as not found (G5).
     It is also called by `packages/jobs/src/lib/migrations/apply/entityAppliers.ts:2855`; check that import actor.
3. **`shared/workflow/runtime/actions/businessOperations/timeDomain.ts`**, `applyTicketAssignmentSideEffects`:
   load the actor's user row and apply the same helper and the same skip rule (D1).
4. Update the three unit tests that mock `canStaffTicketOnTimeEntry`. No migration, API shape or UI change.

## Save and skip, or reject?

| Case | Result | Reason |
| --- | --- | --- |
| Ticket not visible | Reject the entry | Existing behaviour |
| Visible, no update authority | Save, do not staff | Existing, deliberate (F011). Time is real work, and logging it needs no ticket edit right |
| Bundle-locked child | Save, do not staff | The user did not ask to assign; the lock should not block their time |
| Assigned by someone else meanwhile | Save, add as additional agent | Same as logging on an assigned ticket |
| Database or policy-load fault | Fail the save | Must not look like a denial |

Yes, visibility must be checked before the insert. The record policy check already is; only the `ticket:read`
permission is missing.

**Compatibility.** Users with `ticket:update` see no change except on bundle-locked children. Keep it silent (no
`TICKET_ASSIGNED`), as now and as decided on both sibling cards. Lock order stays time sheet, then ticket; today's
assignment already locks the ticket at that point.

## Tests (real Postgres)

Extend the T005-T007 file. The suite's own hook timed out while building a cold schema template on this guest, so
warm it first.

**Fail on main, pass after the fix:**
1. G1: hold the time-sheet lock, assign the ticket to B, release. B stays assignee; the entry owner becomes an
   additional agent.
2. G2: `sync_updates` child. Entry saved, child unassigned. A `link_only` child is still assigned.
3. G3: workflow create by an actor without authority to update the ticket. Ticket unchanged. An authorized actor
   still assigns.
4. G4: `time_entry:create` without `ticket:read` is rejected with no row.
5. G5: hidden and missing tickets return the same error.

**Pass on main; they pin the reported finding:**
6. Policy-hidden unassigned ticket through `saveTimeEntry`: rejected, no row, no assignment.
7. No `ticket:update` permission: saved, not assigned (T007).
8. Permission held, but the bundle allows read and not update: saved, not assigned. T007 does not cover this.
9. Allowed actor: assigned, `updated_by` set.
10. Seat technician: own client and in-scope board assigns self and advances the seat work revision; another client
    or an unshared board is rejected. Reuse the `stopwatchSeatLog` fixtures.

Main already passes 6-8, so show they guard the finding by removing the gates locally and recording the failures.
The review guide should say plainly that #4653 fixed the reported path, not this card.

## Decisions for the XO / captain

- **D1. Fix the workflow copy (G3) here?** Recommend yes: it is the same defect. Gate staffing.
- **D2. Require `ticket:read` to log ticket time (G4)?** Recommend yes, matching the stopwatch. Custom roles with
  `time_entry:create` but no `ticket:read` would lose ticket time entry. If that is not acceptable, move it to a
  follow-up.
- **D3. Landing order.** Recommend 420aed49 first, so its owner settles the helper contract.
