# Destination authorization when a ticket changes client

Status: plan only. No product code has changed and no test has been run. Line numbers are from `096db67621`.

- Card: `054d7fa0-f73e-5606-84ad-c8a29fc24abc`, PSA ticket `alga-2026-0003757`
- Source: security review of PR 4318, finding `updateTicketInTransaction` (authz, high)

## 1. Defect and callers

### What is wrong

The finding holds on current code, but the code has moved since the review. `updateTicketInTransaction` (`packages/tickets/src/actions/optimizedTicketActions.ts:3016`) now passes `proposed: validatedData` (`:3078`) to `authorizeTicketRecordAccess`. That covers co-managed seat technicians only: `assertProposedPlacementAllowed` returns when no built-in resolver governs the actor (`packages/authorization/src/ticketRecordAuthorization.ts:232`).

An internal user restricted by an authorization bundle is not governed by a resolver. For that user:

1. The stored ticket A is authorized, and passes.
2. `client_id: B` is accepted by `ticketUpdateSchema` and copied into `updateData` (`:3137`).
3. The row is written (`:3297`). The foreign key only proves that client B exists.

The client picker already hides B from this user (`packages/clients/src/actions/clientPickerActions.ts`), so the write accepts what the picker refuses.

Two related gaps sit on the same write:

- **Ownership.** This function never checks that a contact, location or billing profile belongs to the ticket's client. `updateTicket` checks location and billing profile only, and only when they are supplied (`ticketActions.ts:1598-1628`). Values the patch omits stay on the ticket, pointing at the old client.
- **Lock order.** Authorization reads the ticket before the `FOR UPDATE` read (`:3084`), so the row judged may not be the row written.

### Callers of `updateTicketInTransaction`

| Caller | Can change client? | Plan |
| --- | --- | --- |
| `updateTicketWithCache` (`optimizedTicketActions.ts:3758`), used by the ticket screen, `updateTicketWithCacheForCurrentUser` and `moveTicketsToBoard` | **Yes**, arbitrary patch | Fixed by the shared check |
| `addTicketCommentInTransaction` (`:4123`) | No, status only | Unchanged |
| Bulk assign, due date, status, priority (`ticketActions.ts:2763`, `2888`, `2985`, `3042`) | No, one fixed field each | Unchanged |
| `saveSharedTicketEditAction` (`server/src/lib/actions/coManagedTicketEditActions.ts:36`) | No, field allowlist refuses it | Unchanged, uses its own authority |
| `autoCloseTicketsHandler` (`packages/jobs/src/lib/handlers/autoCloseTicketsHandler.ts:378`) | No, status only | Unchanged, system actor |

### Sibling writers with the same gap

Fixing only the named function would leave the normal UI path open.

- **`updateTicket`** (`ticketActions.ts:1519`). The Change Client dialog calls this one (`TicketDetails.tsx:3269`). Its `assertTicketUpdateAllowed` returns early for everyone except seat technicians.
- **`TicketService.update`** (`server/src/lib/api/services/TicketService.ts:2300`), behind REST `PUT /tickets/{id}`. The controller hook judges the stored row; the destination check is again seat-only.

Both are in scope.

## 2. Mechanism

Add one helper in `packages/authorization/src/ticketRecordAuthorization.ts`, called by all three writers with the locked row:

```ts
assertTicketDestinationAllowed({ trx, tenant, user, current, proposed })
```

It compares `proposed` with `current` and returns without a query if client, contact, location and billing profile are all unchanged. `undefined` means "not supplied"; an empty string is treated as `null`. Otherwise it does two things.

**A. Scope: may this actor choose the destination?** Ordinary internal actors only.

1. For a changed `client_id`, require `createClientScopeContext(...).permits('client', id)`. This is the rule the picker uses.
2. For a changed, non-null contact, require `permits('contact', id)`.
3. Judge the resulting ticket with `authorizeMutation`, using the new client, contact and billing profile and the **stored** board. This catches bundles that restrict `ticket` without restricting `client`. It also decides `client_id: null`: a client-restricted rule refuses a ticket with no client.

Any refusal throws `Permission denied: Cannot access ticket`, with no client id or name. Errors while loading scope propagate, so the write fails closed. The existing seat check stays as it is, including its board and `billing:update` rules.

**B. Ownership: do the linked records belong to the resulting client?** All actors using the three writers.

| Linked record | Supplied in the patch | Omitted, and the client changes |
| --- | --- | --- |
| Contact, location, billing profile | Must belong to the resulting client, else refuse | Set to `null` in the same update if it belongs to another client |
| Linked assets (`asset_associations`, `entity_type = 'ticket'`) | Not part of this patch | Refuse if any asset with `ownership = 'client'` belongs to another client |

- Ownership is read from the database, never from the request. A missing row and a wrong-client row give the same message.
- The helper returns the fields to clear. Writers merge them into `updateData` before computing the audit diff, so the clearing is recorded.
- MSP-owned assets are exempt because loaners can legitimately sit on a customer's ticket.
- The asset message gives a count only, since the actor may not be allowed to see those assets.
- Existing mismatches do not block unrelated edits; only changed fields are checked.

## 3. Implementation steps

1. **Regression tests first.** Add the integration cases in section 6 and confirm the scope cases fail on current code.
2. **Shared helper.** `packages/authorization/src/ticketRecordAuthorization.ts`: add `assertTicketDestinationAllowed`, reusing `createClientScopeContext`, `createTicketAuthorizationContext` and `toTicketAuthorizationRecord`. Share one request cache.
3. **Core writer.** `optimizedTicketActions.ts`: call it after the locked read (`:3084`) and before any write, skipping the collaboration and system branches. Merge cleared fields into `updateData`. Pass the locked row to the existing record gate as `ticketRow`, so both checks judge the same row.
4. **Form writer.** `ticketActions.ts` `updateTicket`: call it after `assertTicketUpdateAllowed`; remove the inline location and billing-profile checks it replaces, keeping their messages.
5. **REST writer.** `TicketService.update`: call it after `assertTicketUpdateAllowed`. Take the row lock whenever a placement field is present, not only with `attributes` or an `authorize` hook. Map scope refusals to 403 and ownership refusals to 400.
6. **Error mapping.** `packages/tickets/src/actions/ticketActionErrors.ts`: add the `Invalid contact` and `Invalid billing profile` prefixes. `Invalid location` and `Invalid asset:` are already mapped; `Invalid billing profile` currently is not.
7. **UI.** `TicketDetails.tsx` `handleClientChange`: refresh `billing_profile_id` with the other fields after saving. It resets contact and location today but not the billing profile.
8. **Checks.** Run the suites in section 6, type-check the touched packages, and run the hot-path query budget.

## 4. Non-goals

- **Board moves by bundle-restricted users.** Handing a ticket to a board the sender cannot see may be a deliberate escalation. Seat technicians stay restricted as today.
- **Record-level authorization of other edits through `updateTicket`.** A bundle-restricted user can edit a ticket they cannot access through that action, for example its title. An existing test records this as intended (`coManagedSeatTicketCreateEdit.db.test.ts:374`). It is a separate and arguably larger gap that needs its own card.
- **Automation writers:** workflow `clients.assign_to_ticket`, `TicketModel.updateTicket` and inbound webhooks. They run under workflow or integration authority.
- **Asset-link endpoints** (`linkAssetToTicket`, REST `linkAsset`), which do not compare the asset's client with the ticket's.
- Ticket creation, client-portal paths, and repair of existing mismatched rows. No migration is needed.

## 5. Risks and compatibility

| Risk | Handling |
| --- | --- |
| API clients that send only `client_id` will see the old contact, location and profile cleared | Matches what the UI already does for contact and location. Note it in the API description |
| API clients that send a mismatched contact, location or profile now get a 400 | Intended; needs a release note |
| Correcting a misfiled ticket is refused while it has another client's assets linked | The message says to unlink them first. See decision 2 |
| A bundle that restricts `client` more tightly than `ticket` now blocks some client changes | Intended; it matches the picker |
| Extra queries on a hot path | None when placement is unchanged. The `ticket.update` budget (16 statements, 1 lock) must not move |
| A scope lookup failure blocks a client change | Intended; unrelated edits are unaffected |

### Decisions for the captain

1. **Omitted contact, location and profile: clear or refuse?** Recommended: clear, as the UI does. Refusing would break callers that send only `client_id`.
2. **Linked assets: refuse or allow?** Recommended: refuse, per the XO's order. This is the change ordinary users are most likely to notice.

## 6. Tests

### Unit: `packages/authorization/src/__tests__/ticketDestinationAuthorization.test.ts`

- Unchanged placement, or fields set to `undefined`, issues no query.
- An excluded client is refused, and the message contains no client id.
- A user restricted on `ticket` only, and one restricted on `client` only, are each refused.
- `client_id: null` is refused for a client-restricted user and allowed for an unrestricted one.
- Supplied contact, location or profile of another client is refused; a missing row gives the same message.
- Omitted mismatched values are returned for clearing; omitted matching values are not.
- Another client's asset is refused; an MSP-owned asset is not.
- An error while loading scope rejects; it never allows.

### Integration: `server/src/test/integration/ticketDestinationAuthorization.db.test.ts`

Real database and real bundles, following `coManagedSeatTicketCreateEdit.db.test.ts`. Run each case through all three writers: `updateTicketWithCache`, `updateTicket` and `TicketService.update`. The user may update ticket A under client A; client B is in the same tenant and outside the bundle.

**Must be refused, with the ticket row, audit log and events unchanged**

1. `{ client_id: B }`. **This is the card's regression test and must fail without the fix.**
2. `{ client_id: B, title }`: the title is not saved either.
3. `{ client_id: B, contact_name_id: <contact of B> }`: a consistent destination is still out of scope.
4. `{ contact_name_id }`, `{ location_id }` and `{ billing_profile_id }`, each belonging to B, with the client unchanged.
5. An unrestricted user moves a ticket that has a client-owned asset of A linked.

**Negative controls: must still succeed**

6. The restricted user moves the ticket to client C, which is in the bundle.
7. The restricted user edits the title, and re-sends the unchanged `client_id`.
8. An unrestricted user moves the ticket to B. Old contact, location and profile are cleared and audited.
9. An unrestricted user moves a ticket whose only linked asset is MSP-owned.
10. A ticket with an existing mismatched contact accepts a title edit.
11. The restricted user moves a ticket to a board outside their scope: behavior is unchanged.
12. Auto-close, and a co-managed shared edit, still succeed.

**Concurrency**

13. Another transaction moves the ticket out of scope while an update waits on the lock. The update is refused against the new row.

### Existing suites that must stay green

- `coManagedSeatTicketCreateEdit.db.test.ts`, including its "no policy snapshot" control for title edits
- `hotPathQueryBudget.db.test.ts`, with `ticket.update` unchanged
- `mutationRequiresRead.integration.test.ts`, `ticketServiceUpdateAuthorizeHook.test.ts`, `optimizedTicketActions.*.test.ts`

For the human review, record case 1 failing before the fix and passing after it on all three writers.
