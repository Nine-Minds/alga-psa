# Design: ticket authorization in asset maintenance actions

Card 2a891d21, ticket alga-2026-0003784, finding f5 (high) from the PR 4329 security review.
Read against `origin/main` at `0e32eb5133`, which contains merge `10af40c78088`. The finding's line
numbers have moved; those below are current. Findings come from reading code. No exploit has been run yet.

## 1. Defect: confirmed

Two facts make the coarse checks insufficient:

- A ticket write needs both `hasPermission('ticket', 'update')` and the ticket record check. These actions made
  neither before writing.
- `linkMaintenanceOccurrenceTicket` states that its caller authorizes the actor. It checks only that the ticket
  exists in the tenant.

| Path | Checks today | Verdict |
| --- | --- | --- |
| `createOccurrenceTicket`, `packages/assets/src/actions/assetActions.ts:2493` | `asset:update`, coarse `ticket:read`, asset record | **Defect.** Accepts any ticket id in the tenant, hidden ones included |
| `setOccurrenceTicketAssignee`, same file `:2556` | `asset:update`, asset record | **Defect.** No ticket permission or ticket record check before `TicketModel.updateTicket` |
| `linkMaintenanceOccurrenceTicket`, `shared/services/assets/maintenanceLifecycle.ts:68` | Ticket exists in tenant | Session-free by contract. Fix the caller, keep the contract |
| Workflow `assets.create_maintenance_ticket` | Not part of this finding | Links the ticket it creates. Not changed here |
| `completeOccurrence`, `skipOccurrence`, `setSchedulePaused`, REST maintenance recording | Asset checks | Do not write tickets |

`setOccurrenceTicketAssignee` also omits `assertActorMayAssign`, which the main ticket update calls. A client IT
(seat) technician is limited to assigning technicians of their own client; this path does not enforce that.
`TicketModel.updateTicket` already validates the assignee, re-keys additional agents, drops the team on
unassignment and advances the seat work revision, all in the transaction.

## 2. One shared mechanism with card 420aed49

Card 420aed49 uses the same ticket assignment step. Both cards should call one new function in `shared/services/tickets/assignTicketAuthorized.ts`:

```ts
assignTicketAuthorized(trx, { tenant, user, ticketId, assigneeUserId: string | null })
  => { previousAssigneeId: string | null; assigneeId: string | null }
```

In order, inside the caller's transaction:

1. Require `ticket:update` through `@alga-psa/authorization/rbac`, passing `trx`.
2. Lock the ticket row (`FOR UPDATE`) with the authorization columns. A malformed id counts as not found.
3. Call `authorizeTicketRecordAccessConcealed` with `action: 'update'`, `conceal: 'all'` and the locked row.
   Missing and hidden tickets both answer `Ticket not found`.
4. If a new assignee is set, call `assertActorMayAssign`.
5. Call `TicketModel.updateTicket` with `assigned_to` and `updated_by`. It runs `assertHumanWorkAssignee`.

`shared` is the right home: it already depends on `@alga-psa/authorization`, and the calling packages already
depend on `shared`. `assets` cannot import `@alga-psa/tickets` because of the
`tickets -> inventory -> assets` cycle. The function publishes nothing, so each caller keeps its current events.

**Coordination.** I have not seen 420aed49's plan. Proposal: whichever card starts implementation first adds the
function and its tests; the other rebases and only adopts it. Neither should ship a private copy. The XO needs to
name the owner. Other ticket assignee writers stay as they are.

## 3. Changes

| File | Change |
| --- | --- |
| `shared/services/tickets/assignTicketAuthorized.ts` | New function above |
| `packages/assets/src/actions/assetActions.ts` | `setOccurrenceTicketAssignee`: keep the asset checks, replace the ticket lock and model call with the function. `createOccurrenceTicket`: require `ticket:update`, and after the asset check lock and authorize the supplied ticket for `update` in the same transaction, before linking |
| `packages/assets/src/actions/assetActions.recordAuthorization.test.ts` | Mock the shared RBAC import; add call-order and denial cases. Existing team re-key tests must still pass |
| `server/src/test/integration/assetServiceRepair.integration.test.ts` | Its stub user has only `user_id`. Give it `user_type: 'internal'` so the real record check can run |
| `server/src/test/integration/authorization/occurrenceTicketAuthorization.integration.test.ts` | New real-Postgres suite, section 4 |

No migration, API, locale or dependency change. `Ticket not found` already maps to a localized asset error, and the
Maintenance screen already shows a returned refusal as a toast. Update the comment in
`server/src/test/unit/ticketStatusWriteSites.contract.test.ts` only if its wording becomes wrong.

Linking uses `update`, not `read`, to match `linkAssetToTicket` and REST `AssetService.linkTicket`, which already
treat the link as a change to the ticket.

### Compatibility

- **Asset operator without `ticket:update`:** loses reassignment and linking on the Maintenance screen. Completing,
  skipping and pausing are unaffected. In this workspace's seeded database every role holding `asset:update`
  (Admin, Manager, Technician) also holds `ticket:update`, so the impact is on custom roles. Customer role data was
  not checked.
- **Creator without `ticket:update`:** the screen creates the ticket first and links it second. A role with
  `ticket:create` but not `ticket:update` would now get a created ticket, already associated with the asset, and an
  unlinked occurrence. A retry would create a second ticket. See decision 1.
- **Record policy:** a user whose `update` rule excludes the ticket they just created hits the same gap.
- **Locks:** linking takes schedule, occurrence, then ticket. Assignment takes only the ticket among those rows. I
  found no path that takes them in reverse.

## 4. Regression tests, failing first

Real Postgres, real RBAC rows, real authorization bundles and the real exported actions. Stub only the session
wrapper, the connection factory, `revalidatePath` and event publishing. Use the bundle fixture pattern from
`mutationRequiresRead.integration.test.ts`, but do not copy its RBAC stub. Every denial also asserts that the
ticket, `ticket_resources`, `asset_associations` and occurrence rows are unchanged.

| # | Case | Expected | On current main |
| --- | --- | --- | --- |
| 1 | Link a policy-hidden ticket, holding `asset:update` and `ticket:update` | `Ticket not found`, nothing written | Fails: links |
| 2 | Reassign an already linked policy-hidden ticket | `Ticket not found`, assignee unchanged | Fails: reassigns |
| 3 | Asset-only operator reassigns a visible ticket | Permission denied | Fails: reassigns |
| 4 | Operator with `ticket:read` only links a visible ticket | Permission denied | Fails: links |
| 5 | Ticket readable but excluded by the `update` rule, link and reassign | `Ticket not found`, nothing written | Fails: both succeed |
| 6 | Client IT technician assigns an MSP user to a ticket they may work | Assignee refused | Expected to fail |
| 7 | Hidden, missing and other-tenant ticket ids on link | Same error for all three | Fails for hidden |
| 8 | Authorized user links, reassigns, then clears | Succeeds; resources and team follow existing rules | Passes (control) |
| 9 | Authorized on the ticket, not on the asset | Asset denial | Passes (control) |
| 10 | Inactive or client-portal assignee | Assignee refused, nothing written | Passes (control) |
| 11 | Two concurrent links by an authorized user | One association, one linked ticket | Passes (existing test) |

Case 6 needs the co-managed seat fixture; if it will not fit this suite, put it beside
`coManagedSeatAssignment.db.test.ts`. The owner of the shared function also tests it directly for cases 2, 3, 5, 6,
8 and 10. Evidence for Human Review: the suite's output on the unfixed code and on the fixed commit, plus a
Maintenance screen check of one allowed and one refused reassignment.

## 5. For Human Review

### Decisions

1. **Is `ticket:update` right for linking?** Recommended: yes, for parity with the other link paths. The cost is the
   create-without-update case above. The alternative is `ticket:read` plus a record `read` check, which closes the
   hidden-ticket hole and avoids that case, but lets a read-only ticket user attach tickets to occurrences.
2. **Should maintenance reassignment notify the new assignee?** It publishes no ticket event today, so nobody is
   told. The card asks for consistent events. Recommended: keep this fix silent and handle notification separately,
   because adding `TICKET_ASSIGNED` starts new emails and workflow triggers.
3. **Who owns the shared function**, this card or 420aed49? For the XO.

### Follow-ups, not in this change

1. The Maintenance screen offers the assignee control to users who will now be refused. Hiding it is a UI follow-up.
