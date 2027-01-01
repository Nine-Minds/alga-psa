# Teams action registry: record-level ticket authorization

- **Date:** 2026-12-26
- **Status:** Proposed design; no product code changed, no product tests run
- **Card:** 1677a540-14b6-5dab-a77e-7e7f18b45e7d (PSA ticket alga-2026-0003764)
- **Source:** security review of PR #4329, merge `10af40c78088` (2026-11-13)
- **Code read at:** `0e32eb5133` (card branch HEAD, equal to `origin/main` when fetched for this plan)

Paths used below:

- **Registry:** `ee/packages/microsoft-teams/src/lib/teams/actions/teamsActionRegistry.ts`
- **Data layer:** `ee/packages/microsoft-teams/src/lib/teams/teamsPsaData.ts`

## 1. Defect confirmation and sibling audit

### Finding 1, `assign_ticket`: real at the merge, core write already fixed on main

At `10af40c78088`, `updateTeamsTicketAssignee` took no user and wrote `tickets.assigned_to` with no record decision.
The finding was correct.

Commit `5597ece2cc` (S16, merged by PR #4709 on 2026-12-10) fixed the assignment write:

- The registry passes `user: context.request.user` (Registry:1547).
- The data layer locks the ticket `FOR UPDATE` and calls `authorizeTicketRecordAccess` with action `update` in the
  same transaction, before any write (Data layer:887-930).
- `server/src/test/integration/teamsBotCardClaimAndAssign.integration.test.ts`, test 5b, covers a denied claim by a
  user narrowed to another board.

Two weaknesses remain:

1. `user` is optional (Data layer:883, 1008). Omitting it silently skips authorization. That is how
   `update_from_message` below is still exposed.
2. The optional assignment note is a second transaction, called without `user` (Registry:1581-1589). It follows an
   authorized assignment, so it is not an independent bypass, but it is not covered by the same lock.

### Finding 2, `create_ticket_from_message`: real and still open

The action checks `ticket:create` (Registry:1313), checks that the references exist and are active, and then calls
`TicketModel.createTicketWithRetry` (Registry:1357-1384). It never calls `assertTicketCreateAllowed`. The message
extension takes `boardId`, `clientId` and `contactId` from submitted form data. The bot "new ticket" command reaches
the same action with a client matched by name.

**Correction to the finding's wording on boards.** The gate applies existing policy semantics:

- `read` rules that scope by client (`same_client`, `client_portfolio`, `selected_clients`) also fence `create`.
- A `selected_boards` rule on `read` does **not** fence `create` (`kernel/candidateRecord.ts:31-43`). Board scope
  applies when the bundle has a `ticket:create` rule, or through a built-in resolver such as co-managed seats.

This plan adopts those semantics, which match the ticket REST service. It does not change them.

### Sibling audit of every registry action that touches tickets

| Action | Record check on main | Verdict |
| --- | --- | --- |
| `assign_ticket` | Yes, in transaction | Core fixed; close the two weaknesses above |
| `change_status` | Yes, in transaction, `user` required | OK |
| `add_note`, `reply_to_contact` | Yes, in transaction | OK; optional `user` is fragile |
| `update_from_message` (note, reply) | **No.** Registry:1487 omits `user` | **Live write bypass**, including customer-visible replies |
| `update_from_message` (`continue_in_tab`) | **No** | Resolves a hidden ticket and returns its link |
| `open_record` (ticket) | **No.** Coarse `ticket:read` only | **Live read bypass:** number, title, status, priority |
| `log_time` (ticket) | **No.** Coarse `time_entry:create` and `ticket:read` | **Live bypass:** time logged on a hidden ticket |
| `my_tickets` | **No** | Lists assigned tickets even when a bundle hides them |
| `create_ticket_from_message` | **No** | Finding 2 |

Two related defects:

- **`log_time` target mismatch.** The registry resolves `request.target`, but the write uses `normalized.workItemId`
  (Registry:1803-1807), and input overrides the target's default. The bot's natural-language confirmation card
  supplies both `target` and `input` from the submitted value, so they can differ. Checking only the resolved target
  would leave a bypass.
- **Create replay lookup.** `findTicketByMessageActionIdempotencyKey` (Registry:620) matches any ticket in the tenant
  with that key and returns its number and title, whoever created it. Keys are random UUIDs, so this is low risk, but
  the lookup runs before any record decision.

### Landed on main since the merge

- `837e2c377f` (S8): `change_status`, authorized from the start.
- `98eaef8a10` (S9): guarded claim. `5597ece2cc` (S16): assignment authorization.
- `620fb28656` (S17): `add_note` and `reply_to_contact` authorization.
- `04ab7138a1`: time-entry scope for UI and REST. It did not change the Teams `createTeamsTimeEntry` write.

None of these fixes Finding 2, `update_from_message`, `open_record`, `log_time` or `my_tickets`.

## 2. Shared authorization mechanisms

| Need | Reuse | Import |
| --- | --- | --- |
| Read or update one ticket | `authorizeTicketRecordAccess` | `@alga-psa/authorization/ticketRecordAuthorization` |
| Create a ticket | `assertTicketCreateAllowed` | `@alga-psa/tickets/lib/ticketCreateAuthorization` |
| Narrow a ticket list | `createTicketReadScope`, `narrowTicketQueryToReadable` | `@alga-psa/authorization/ticketReadAuthorization` |

The Teams package already depends on both packages. No new policy or dependency is needed.

**Keep the authorized Teams assignment core; do not move to `TicketService.update`.** That service lives in `server/`,
which this package does not depend on. The Teams core already locks, authorizes and writes in one transaction, and
carries guarded-claim behaviour. This is the finding's "equivalent authorized assignment core".

**Two layers for ticket targets:**

1. A central stage in the registry covers every action that resolves a ticket, including future ones.
2. Writers keep their own check inside the transaction. For mutations that check is authoritative, because the ticket
   can change between the two.

## 3. Implementation steps

### Step 1. Data layer: one ticket access helper

Add `authorizeTeamsTicketAccess({ tenantId, user, ticketId, action, trx?, ticketRow?, message? })`:

- Calls `authorizeTicketRecordAccess`.
- Maps a permission denial to `ForbiddenError` and `TicketRecordNotFoundError` to `NotFoundError`.
- Rethrows everything else, so a policy lookup fault never allows access.

Use it in the three existing writers in place of their repeated `try/catch` blocks, passing their current messages so
user-visible text does not change.

### Step 2. Data layer: make `user` mandatory

- Make `user: IUserWithRoles` required on `updateTeamsTicketAssignee` and `addTeamsTicketComment`, and remove the
  `if (params.user)` branches.
- Extract the comment insert into a private helper that takes a transaction.
- Add optional `note` to `updateTeamsTicketAssignee` and insert it through that helper after the assignment, in the
  same transaction. Skip it on a claim conflict, as today.

The note moves because a second check after commit could wrongly fail: an actor whose scope is "assigned to me" loses
update access by reassigning the ticket. One decision on the locked row should cover both writes.

### Step 3. Registry: central ticket stage

In `executeTeamsActionInternal`, after `definition.authorize` succeeds and before `definition.execute`:

- If the resolved target is a ticket, call `authorizeTeamsTicketAccess`.
- Take the action from a new optional `ticketAccess(normalized)` on the definition, **defaulting to `update`**, so an
  undeclared action gets the stricter check.
- Declare `read` for `open_record`, `log_time`, and `update_from_message` when `updateType` is `continue_in_tab`.

The existing `catch` already maps the errors and writes the failure audit row.

### Step 4. Registry: individual actions

- **`update_from_message`:** pass `user` to `addTeamsTicketComment`.
- **`assign_ticket`:** pass `note` to `updateTeamsTicketAssignee` and remove the second call.
- **`log_time`:** require a resolved target. Reject with `validation_error` when `entityType` differs from the target
  type, or when `workItemId` identifies a different record. Write and link with `target.id`. Accept a ticket number
  that resolved to the same ticket.
- **`my_tickets`:** pass `user` to `listAssignedOpenTeamsTickets` and narrow the query before `limit`.

In `createTeamsTimeEntry`, require `user` and, for tickets, check `read` inside the write transaction before the
insert.

### Step 5. Registry: gate creation

Inside the existing `withTransaction` callback, before `createTicketWithRetry`:

```ts
await assertTicketCreateAllowed(trx, tenantId, user, {
  client_id: clientId,
  board_id: boardId,
  contact_name_id: contactId ?? null,
  assigned_to: null,
  assigned_team_id: null,
  entered_by: user.user_id,
});
```

- Build the ids once and use the same values for the gate and the insert.
- Map `RecordCreateDeniedError` (`isRecordCreateDeniedError`) to `ForbiddenError` with a plain Teams message.
- Restrict the replay lookup to `entered_by = user.user_id`. The creator still gets their confirmation on a retry;
  another user's key no longer matches.

Do not move the gate into `TicketModel` here. The model also serves inbound email, guest intake and other system
paths with no MSP user to judge. See section 4.

### Step 6. Existing tests to update

- `teamsActionRegistry.test.ts`: add the new helper to the `teamsPsaData` mock; expect the assignment note as an
  argument of `updateTeamsTicketAssignee`; expect `user` on time entries.
- `ticketModelTeamAssignment.test.ts` and `teamsTicketCardContextAndGuardedClaim.integration.test.ts`: supply `user`
  in their direct `updateTeamsTicketAssignee` calls.
- `ticketCreatedPublishers.afterCommit.contract.test.ts`: it matches the literal `withTransaction(knex, (trx: any) =>`.
  Update it for the async callback, keeping the `ServerEventPublisher(trx)` assertion.

## 4. Non-goals and follow-ups

Not in this change:

1. **Ticket search outside the registry.** `searchTeamsTickets` feeds bot search and natural-language matching and
   returns titles, status and client names with no record narrowing. The message extension also uses it, but renders
   hits through `open_record`, so Step 3 covers what it displays. See decision A.
2. **Teams tab access.** `resolveTeamsTabAccessState.ts:81` reports a ticket ready after coarse RBAC and an existence
   check. Whether the page behind it applies its own record check was not established.
3. **Client lookup by name.** `searchTeamsClientsByName` and `listTeamsActiveClients` can reveal client names outside
   the caller's scope.
4. **Assignee eligibility.** `TicketService.update` calls `assertHumanWorkAssignee`; the Teams writer checks only that
   the assignee is an active internal user, so it may accept a seat technician another surface refuses.
5. **Non-ticket targets.** Project tasks, contacts, time entries and approvals use coarse checks in this registry,
   and `log_time` does not apply `time_entry:create` bundle rules. Approvals deserve their own review.
6. **Central create gate.** Putting the gate in a shared creation service, as the review suggests, needs an explicit
   system-actor path for callers without an MSP user.

## 5. Risks and compatibility

- **Intended behaviour change:** narrowed users lose access they should not have had. Tenants with no published
  bundles and no seat technicians should see no difference in results.
- **Existence disclosure:** a hidden ticket returns `forbidden` and a missing one `not_found`. This matches existing
  Teams writers and the shared helper's default for internal users. Ticket details are not returned.
- **Cost:** ticket mutations evaluate policy twice, once centrally and once under the lock. This adds a small number
  of queries per user-initiated action.
- **Assignment note:** a failed note now rolls back the assignment. Today the assignment stays and the action reports
  failure.
- **Create events:** a denial happens before the insert, so no ticket or creation event results.
- **Rollout:** no migration, configuration or API change. Reverting the commit restores the old behaviour.

## 6. Regression tests

### New integration suite

`server/src/test/integration/teamsActionRecordAuthorization.integration.test.ts`, using the real database, kernel and
`executeTeamsAction`. Reuse the fixture pattern from the T009 Teams suite. Do not mock authorization.

Every user below holds the coarse permissions, so a denial can come only from the record rules:

- **Unrestricted:** no bundle.
- **Board-limited:** `read` and `update` limited to board B.
- **Client-limited:** `ticket:read` limited to client A by `selected_clients`.
- **Create-board-limited:** a `ticket:create` rule limited to board B.

| # | Case | Denied result | Control that must succeed |
| --- | --- | --- | --- |
| 1 | `assign_ticket`, by UUID and by number, with a note | `forbidden`; assignee and comments unchanged | Same user on board B; unrestricted user on board A |
| 2 | `create_ticket_from_message` for client B | `forbidden`; no ticket row or creation event | Same user for client A; unrestricted user for client B |
| 3 | Create on board A with the create-board rule | `forbidden`; no ticket row | Same user on board B |
| 4 | Create with only a **read** board rule | Not denied; records the semantics in section 1 | n/a |
| 5 | `update_from_message`, note and customer reply | `forbidden`; no comment or thread | Same user on board B |
| 6 | `update_from_message`, `continue_in_tab` | `forbidden`; no link | Same user on board B |
| 7 | `open_record` | `forbidden`; title absent from the serialized result | Same user on board B |
| 8 | `log_time` on a hidden ticket | `forbidden`; no time entry | Same user on board B |
| 9 | `log_time`, visible target with hidden `workItemId` | `validation_error`; no time entry | Matching id, and matching ticket number |
| 10 | `my_tickets` with visible and hidden assigned tickets, limit 1 | Only the visible ticket, even if the hidden one is newer | Unrestricted user sees both at limit 2 |
| 11 | "Assigned to me" user reassigns with a note | n/a | Assignment and note both succeed |
| 12 | Create replay with another user's key | Other user's ticket is not returned | Creator's retry returns the original, no duplicate |

Mutation denials also assert one failure row in `teams_audit_events` with `error_code = 'forbidden'`.

### Unit coverage

- A ticket-target action with no `ticketAccess` declaration is checked as `update`.
- An unexpected error from the access helper stops execution.

### Failing-first proof

1. Write the suite before the fix and run it on unmodified product code. Save the output.
2. **Expected to fail:** the denial assertions in 2, 3, 5 to 10 and 12. **Expected to pass already:** 1, 4, 11 and the
   success controls.
3. Case 1 cannot fail first on current main. Prove it separately: temporarily disable the central stage and the
   writer's check, confirm case 1 fails because the assignee changed, restore both, and confirm it passes. Never
   commit the disabled state.
4. Apply the fix and run the new suite, the existing Teams integration suites, the unit tests listed in Step 6, and
   the Teams package typecheck.
5. For Finding 2, remove only the create gate and confirm that cases 2 and 3 fail again.

Record exact commands, revisions and results for the review guide. If any expectation in item 2 is wrong,
investigate it before continuing.

## Open decisions

- **A. Include `searchTeamsTickets` narrowing in this card?** Recommended: yes. It already receives the user, uses the
  same helper as `my_tickets`, and otherwise leaves hidden titles visible through bot search. It is outside the
  registry, so it stays out unless approved.
- **B. Include the registry siblings (`update_from_message`, `open_record`, `log_time`, `my_tickets`)?** Recommended:
  yes, as planned above. `update_from_message` should not be deferred: it is a live write bypass that can send a
  customer-visible reply.
