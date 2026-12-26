# Enforce record-level authorization in `updateTicket`

Status: plan only, no product code changed. Read against `096db67621`. Findings come from reading the code; no test or exploit was run.

Source: security review of PR #4318, finding `packages/tickets/src/actions/ticketActions.ts#updateTicket`.

## 1. Defect

**Confirmed, but narrower than the finding says.** An internal user with `ticket:update` whose authorization bundle excludes a ticket can still change that ticket by calling `updateTicket` with its UUID.

`updateTicket` (`ticketActions.ts:1519`) does this:

1. Refuses non-internal users.
2. Checks tenant-wide `ticket:update`.
3. Loads and locks the row by tenant and caller-supplied ID.
4. Calls `assertTicketUpdateAllowed` (`:1558`), then writes.

Step 4 was added after the reviewed merge (`60bb99929b`, 2026-11-14). It does not close the hole. `assertTicketUpdateAllowed` (`packages/tickets/src/lib/ticketCreateAuthorization.ts:54`) returns early at `:64` unless a built-in rule resolver governs the user:

| Caller | Stored ticket checked? |
| --- | --- |
| Co-managed seat technician | Yes |
| Internal user narrowed by a bundle | **No: this is the defect** |
| Internal user with no narrowing | Nothing to enforce |
| Client portal user | Refused earlier |

The sibling path, `updateTicketInTransaction` (`optimizedTicketActions.ts:3016`), calls `authorizeTicketRecordAccess` for every ordinary actor.

**An existing test locks in the bypass.** `server/src/test/integration/coManagedSeatTicketCreateEdit.db.test.ts:374` expects `updateTicket` to succeed for a user whose bundle excludes the ticket's board. The fix must change that expectation on purpose.

### Callers

`updateTicket` is exported from `actions/index.ts` and reached in the UI through `nativeTicketDataSource.ts:111`. As a server action, it can also be called directly.

| Call site | Writes | When |
| --- | --- | --- |
| `TicketDetails.tsx:3272` `handleClientChange` | client; clears contact and location | Always |
| `TicketDetails.tsx:2865` `applyContactChange` | contact | Always |
| `TicketDetails.tsx:3310` `handleLocationChange` | location | Always |
| `TicketDetails.tsx:3337` `handleBillingProfileChange` | billing profile | Always |
| `TicketDetails.tsx:1989` | any single field | Host passes no `onTicketUpdate` |
| `TicketDetails.tsx:2622` | description | Host passes no `onUpdateDescription` |
| `TicketDetails.tsx:3068` | several fields, with suppression flags | Host passes no `onBatchTicketUpdate` |
| `QuickAddTicket.tsx:1255` | description, after pasted images upload | After ticket creation |

The fallback rows matter for the ticket drawers in `packages/msp-composition`, which render `TicketDetails` directly. `TicketDetailsContainer` supplies its own handlers, which use `updateTicketWithCache`. Co-managed shared tickets replace `updateTicket` in `sharedTicketDataSource.ts:209`.

## 2. Authorization check

### Stored ticket (required)

Call `authorizeTicketRecordAccess` with `action: 'update'` for every caller. Its kernel mutation check requires both the read and the update rules to allow the ticket, and a failed policy lookup throws instead of granting access.

Pass the row already locked by `FOR UPDATE` as `ticketRow`, so the decision is made on the row being written. The check must come before any other validation or write.

### Destination client (recommended, separate commit)

Checking the stored ticket does not stop a user scoped to client A from moving an allowed ticket to client B. `assertProposedPlacementAllowed` (`packages/authorization/src/ticketRecordAuthorization.ts`) also returns early for users no resolver governs. The gap therefore exists on three paths:

- `updateTicket`
- `updateTicketWithCache`, through `updateTicketInTransaction`
- REST `TicketService.update` (`TicketService.ts:2318`): the controller hook judges the stored row only

Fixing only `updateTicket` would leave the other two open. Add one shared helper that runs **only when `client_id` actually changes**. It asks `authorizeRecordCreate` whether this user could create a ticket at the destination, using the new client, board and contact with the acting user as owner. That applies the client-scope read rules and any `create` rules, matching what `addTicket` already enforces.

Do not reapply every update rule to the destination. That would also block moving a ticket to a board outside the user's scope, which may be normal triage.

**Decision needed:** ship the destination check on this card (recommended) or as a follow-up. The reported finding is closed by the stored-ticket check alone.

## 3. Implementation steps

1. **Add failing tests first.** Create `server/src/test/integration/authorization/updateTicketRecordAuthz.integration.test.ts`, modelled on `ticketTimelineRecordAuthz.integration.test.ts` (real database, kernel and bundles). Record the failure on unfixed code.
2. **Fix the stored-ticket check** in `packages/tickets/src/actions/ticketActions.ts`. Replace the `assertTicketUpdateAllowed` call with:

   ```ts
   await authorizeTicketRecordAccess({
     trx, tenant, user, ticketId: id, action: 'update',
     ticketRow: currentTicket,
     proposed: /* the existing normalised billing-profile object, unchanged */,
   });
   ```

   Keep the billing-profile normalisation: it stops an empty or `undefined` key from skipping the seat billing check. Remove the unused import and correct the comment. Seat technicians keep the same stored-row and placement checks.
3. **Leave `assertTicketUpdateAllowed` in place** for `TicketService.update`. All three REST controller calls to that method already supply a stored-row `authorize` hook. Update its doc comment to say it is not a full record check.
4. **Update the tests that encode the old behaviour:**
   - `coManagedSeatTicketCreateEdit.db.test.ts:374`: the form update action is now refused. The REST service row stays as is.
   - `coManagedSeatTicketCreateEdit.db.test.ts:411`: remove the form update action from the "loads no policy snapshot" case. Keep REST.
   - `ticketActions.authorizationNarrowing.test.ts`: its bundle-service mock has no snapshot query, so the mutation-actor test needs one.
   - `ticketActions.teamAssignment.test.ts`: it stubs only the old guard, so stub the new one too.
5. **Add the destination check**, if approved, in its own commit:
   - `packages/authorization/src/ticketRecordAuthorization.ts`: add the helper and call it from `assertProposedPlacementAllowed` for users no resolver governs. This covers both server actions.
   - `packages/tickets/src/lib/ticketCreateAuthorization.ts`: call it from the early-return branch of `assertTicketUpdateAllowed`. This covers REST.
6. **Run** the suites in section 6, the other suites that call `updateTicket`, and type checks for the changed packages.

No UI change is planned. Permission errors are already returned as `permissionError`, and the four direct edit handlers display them.

## 4. Non-goals

- **Routing `updateTicket` through `updateTicketInTransaction`.** The two differ in bundled-child locks, watch-list preservation, bundle propagation prompts and location or billing validation. Merging them is a behaviour change, not a security fix.
- **Hiding whether a ticket exists.** Missing and forbidden tickets keep distinct errors, as in `updateTicketWithCache`.
- **Restricting board moves** for bundle-narrowed users.
- Schema, migration, role or bundle-editor changes.

## 5. Risks and compatibility

| Risk | Handling |
| --- | --- |
| Users with bundles lose edits they could make before | Intended. Users with no narrowing rules are unaffected. Mention it in the release note. |
| Read scope wider than update scope: the drawer opens but saves are refused | Correct result; the direct edit handlers show the permission error. |
| Quick Add: a user may create a ticket they cannot then update | The error is caught and logged. The ticket remains, but pasted images may not display. Test it; do not add an exemption. |
| Policy lookup failure now blocks the save | Intended: fail closed, and the transaction rolls back. |
| Extra policy query per `updateTicket` call | One snapshot replaces the current probe and subject lookup. Measure it; do not assume it is free. |
| Destination check blocks cross-client moves | Only for users whose rules exclude the destination. Isolated in its own commit so it can be reverted alone. |

No API, schema or data change. Rollback is a code revert.

## 6. Tests

Each refusal must assert **both** the returned `permissionError` and an unchanged row. It must also show that no audit entry or event was written.

### Integration (real database, kernel and published bundles)

| # | Case | Expected |
| --- | --- | --- |
| I1 | Bundle excludes the ticket; change the title by ID | Refused, row unchanged. **Fails without the fix.** |
| I2 | Same, using the client-change payload from `handleClientChange` | Refused; client, contact and location unchanged |
| I3 | Same, for status, assignee and attributes | Refused; ticket resources unchanged |
| I4 | Read allowed, update excluded | Refused |
| I5 | Same bundled user, ticket in scope | Succeeds, row changed |
| I6 | User with no bundle | Succeeds |
| I7 | User without `ticket:update`, ticket in scope | Refused by the coarse check |
| I8 | Unknown ID, and an ID from another tenant | `Ticket not found`; the other tenant's row is unchanged |
| I9 | `updateTicket` and `updateTicketWithCache` on the I1 and I5 tickets | Same decision from both |
| I10 | Existing seat technician cases | Still pass, including billing profile |

If the destination check is approved, run these through `updateTicket`, `updateTicketWithCache` and `TicketService.update`:

| # | Case | Expected |
| --- | --- | --- |
| D1 | Client-A user moves an A ticket to client B | Refused, row unchanged |
| D2 | User allowed A and B moves A to B | Succeeds |
| D3 | Client-A user resends client A with a new title | Succeeds |
| D4 | User with no bundle moves A to B | Succeeds |
| D5 | Client-scoped user moves the ticket to another board, same client | Succeeds |

### Unit (`packages/tickets`)

- **U1:** the check receives the locked row, `action: 'update'` and the normalised proposal, and runs before any write.
- **U2:** when it throws, there is no update, audit entry or event, and a `permissionError` is returned.
- **U3:** a client portal user is still refused before any database access (existing T007).
- **U4:** a policy lookup failure rejects the save and writes nothing.

### Proof for review

Run I1 and I5 with the fix, then temporarily restore the old guard. I1 must fail and I5 must still pass. This shows that the test detects the defect and that the fix does not simply refuse every edit.
