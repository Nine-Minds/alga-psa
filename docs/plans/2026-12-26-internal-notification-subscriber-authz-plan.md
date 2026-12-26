# Ticket notifications: authorize every recipient before creating the row

Card: `92a96581-984c-59a1-bd79-e868adc3b482` · ticket alga-2026-0003763
Source: security review of PR #4337 (merge `b9e027cd2338`), findings f1 and f2
Status: plan only, no product code changed. Line numbers are from `4473e84715`.

Unless another file is named, paths and lines refer to
`server/src/lib/eventBus/subscribers/internalNotificationSubscriber.ts` ("the subscriber").

## 1. What is broken

Both findings were confirmed by reading the code. Neither has been reproduced at runtime yet; the
regression tests in section 6 do that first.

### f1: ticket mentions reach users who cannot read the ticket

- `packages/ui/src/editor/MentionSuggestion.tsx` always offers `@everyone`, and inserts it as a mention with
  `userId: '@everyone'`.
- `resolveEveryoneMention` (L1376) expands that to every active internal user in the tenant.
- `handleTicketCommentAdded` (mention step, L1871-1935) then filters on user type, suppression and
  `comment.isInternal` only. It never asks whether the user can read the ticket.
- The row it creates holds the ticket number, title, preview and **full comment text** (`metadata.commentText`).
  The inbox returns a user's own rows without rechecking the ticket, and creation also triggers push hooks.
- A direct mention has the same hole. `searchUsersForMentions` suggests any active internal user, and the
  stored `userId` is client-supplied content.
- `handleTicketCommentUpdated` (L2273) repeats the defect for mentions added by an edit. It also lacks the
  `isInteractiveUserType` filter that the added path has.

**Part of f1 is already fixed.** PR #4339 (`4b16fa989d1f`) landed after the reviewed merge. For seat
technicians, `createNotificationRowFromTemplate` now checks `ticketAudience`, so they no longer receive
`organization_private` text while the `co-managed-seat` boundary applies. MSP staff restricted by an
authorization bundle are still exposed, and so is ticket-level access for everyone.

### f2: `ticket_resources` rows act as a read grant

- `handleTicketUpdated` (L1069) notifies everyone from `getAllTicketAssignees`, which includes every
  `ticket_resources.additional_user_id`.
- `toTicketAuthorizationRecord` (`packages/authorization/src/ticketRecordAuthorization.ts`) deliberately
  ignores those rows, because time entry creates them without a ticket access check
  (`applyTicketAssignmentSideEffects` in `timeDomain.ts`).
- A bundle-restricted user who logs time therefore keeps receiving title, status, priority and assignment
  changes for a ticket they cannot open.

### Every affected path

| Path | Line | Recipients | Today | Plan |
|---|---|---|---|---|
| Comment added: mentions | L1874 | direct and `@everyone` | no ticket check | **f1, fix** |
| Comment updated: new mentions | L2273 | direct and `@everyone` | no ticket check | **f1, fix** |
| Ticket updated | L1069 | assignee and resources | no ticket check | **f2, fix** |
| Ticket closed | L1185 | assignee and resources | no ticket check | same defect, fix |
| Comment added: assignees | L2018 | assignee and resources | no ticket check, sends preview | same defect, fix |
| Comment added: co-managed step | L1957 | local users from the same helper | no ticket check, sends preview | same defect, fix local users only |
| Shared IT note | `coManagedSeatNotifications.ts` | assignees, past authors, handoff actors | no ticket check | same defect, fix |
| Ticket created | L188 | assignee or team | no ticket check | same class, fix |
| Ticket assigned | L514, L616 | assignee, team members | no ticket check | same class, fix |
| Additional agent assigned | L710, L744 | new agent, primary agent | no ticket check | same class, fix |
| Board rules: created, status, client reply | L263, L377, L2140 | rule users | already filtered | keep |
| Task comments | L1521, L1588, L1727 | mentions and assignees | already filtered by project | keep |

## 2. Mechanism

**Rule:** assignment, participation and mentions only nominate candidates. A candidate gets a row only if they
can read the ticket now.

The check already exists as `filterRecipientsWhoCanReadTicket`
(`server/src/lib/notifications/boardNotificationAudience.ts`). It loads the user, requires RBAC `ticket:read`,
then calls `authorizeTicketRecordAccess`, the same kernel decision that guards opening a ticket. Only a
genuine denial drops a user; other errors propagate. Reuse it rather than write a second policy.

Extract its loop into an id-based function in the same file:

```ts
filterUserIdsWhoCanReadTicket(db, tenant, ticketId, userIds,
  { outOfScopeSeats: 'refuse' | 'external' }): Promise<string[]>
```

- Deduplicates ids and keeps their order.
- Drops missing and inactive users. `getUserWithRoles` returns `is_inactive` but does not filter on it.
- Loads the ticket's authorization columns once and passes them as `ticketRow`, so `@everyone` does not reload
  the ticket for each user.
- Runs sequentially, because `db` may be the inbound outbox transaction.
- `filterRecipientsWhoCanReadTicket` becomes a thin wrapper using `'refuse'`, so board rules keep their
  behaviour apart from the inactive-user check.

**Comment audience is a second, separate check.** Ticket access does not imply access to a private note.

- Seat technicians: keep the existing `ticketAudience` gate at row creation.
- Client users: admit a mentioned client only when the **stored** audience (`readTicketCommentAudience`) is
  `requester`. Today the code trusts `isInternal` from the event payload. Keep the payload check as well, so
  the stricter of the two wins.
- Other MSP staff who can read the ticket can read all of its audiences, so they need nothing further.

**Why not put the check inside `createNotificationFromTemplateInternal`?** It is shared by every notification
type and used across tenants for sponsor users, and `packages/notifications` would gain a dependency on ticket
authorization. Filtering in the subscriber follows the task-comment fix.

### Decision for the captain: out-of-scope seat technicians

The co-managed work (F083, decision of 2026-11-13) says an out-of-scope technician is never refused; they are
treated as an external party and told only requester-level content. A strict ticket-read check would silently
reverse that for assignment-type notifications. The existing F083 test would not catch it, because it mocks the
authorizer to always allow.

Recommended default, used in the steps below:

- **Mentions, board rules and shared IT notes: `'refuse'`.** Being mentioned is not a subscription.
- **Assignee, resource and team paths: `'external'`.** An active technician whom
  `resolveTicketNotificationRecipients` places out of scope is admitted, and the creation gate still limits
  them to `requester` content. This exempts seat technicians only; restricted MSP staff are always checked.

The alternative is `'refuse'` everywhere. It is simpler and matches the finding's wording, but changes F083.

## 3. Implementation steps

1. **Write the failing tests first** (section 6, tests 1-4) and record the failures on the unfixed code.
2. **`server/src/lib/notifications/boardNotificationAudience.ts`**: add `filterUserIdsWhoCanReadTicket` and
   make the existing function delegate to it.
3. **Subscriber, mentions (f1)**: in both comment handlers, after expansion and the cheap user-type and
   suppression filters, apply the stored-audience rule for clients, then the ticket filter with `'refuse'`.
   Add only admitted users to `notifiedUserIds`. Add the missing interactive-user filter to the updated path.
   Leave `resolveEveryoneMention` alone; task comments and documents share it.
4. **Subscriber, ticket updated (f2)**: remove the actor from the candidates, filter with `'external'`, then
   create rows.
5. **Subscriber, remaining staff paths**: do the same for closed, public-comment assignees, created, assigned
   and additional agent. In the co-managed step, filter `customerUsers` before `audienceRecipients`. Sponsor
   recipients live in another tenant and keep that plan's own authority.
6. **`server/src/lib/notifications/coManagedSeatNotifications.ts`**: filter shared-note recipients with
   `'refuse'` before any ledger claim. Leave handoff delivery unchanged.
7. **Update existing tests** whose fakes do not model authorization (section 6), then run the suites.

No change to `MentionSuggestion.tsx`, the database schema, event payloads or templates.

## 4. Non-goals

These are disclosed so they can be accepted or carded; none is fixed here.

- **Ticket emails have the f2 defect too.** `ticketEmailSubscriber.ts` mails additional resources from
  `fetchAdditionalTicketResources` (L2129, L2576, L2958, L3225, L4332) with no ticket-read check. It also has
  Cc/Bcc splitting, batching and dedupe to preserve. **Recommend a follow-up card at the same severity.**
- **Document `@everyone`** (`handleUserMentionedInDocument`, L2402) sends document names without a document
  access check. It needs the document authorizer, not this one.
- Notifications already stored in inboxes are neither removed nor rechecked on read.
- Time entry keeps creating `ticket_resources` rows, and those rows still grant no access.
- The mention picker still offers people who will not be notified. Hiding them is a UX change, not the
  security boundary.
- Notifications to the ticket's own client contact keep their current rules.

## 5. Risks and compatibility

- **Some people will stop getting notifications.** A legitimate additional agent whose bundle is
  `own_or_assigned` cannot open the ticket today, so they will no longer hear about it either, including the
  "you were added" notice. This is intended; mention it in the release note. Admins fix it through access.
- **Custom roles without `ticket:read`** lose ticket notifications for the same reason.
- **Nobody is told a mention was dropped.** Log counts of candidates and admitted users, without names, titles
  or comment text.
- **`@everyone` cost** grows with the number of internal users, at several queries each. Loading the ticket once
  helps. Measure a 200-user tenant before merge; if it is too slow, batch the user and role reads without
  changing the decision.
- **Connections:** `getUserWithRoles` opens its own connection even inside the outbox transaction. Board rules
  already do this, but `@everyone` does it more often, so watch pool use in that measurement.
- **Failures stay closed.** If authorization cannot be evaluated, the error propagates before that step creates
  rows. Outbox events roll back and retry. Ordinary events log the error and drop the rest of that handler's
  notifications, as other database errors do today.
- **Timing:** access is evaluated at delivery. Someone reassigned away before the event runs may be dropped.

## 6. Tests

Each negative case is paired with an authorized user who must still be notified, so a filter that drops
everyone fails.

### Integration: real database, real authorization kernel

New file `server/src/test/integration/internal-notifications/ticketNotificationRecipientAuthz.integration.test.ts`.
Reuse the bundle setup from `commentActions.mspBundleRestriction.integration.test.ts`. Do **not** mock
`authorizeTicketRecordAccess`. Assert on `internal_notifications` rows, and check first that the kernel denies
the restricted user.

| # | Scenario | Must not receive | Must receive |
|---|---|---|---|
| 1 | Comment added with `@everyone` | bundle-restricted user | unrestricted user |
| 2 | Comment added, direct mention of both | bundle-restricted user | unrestricted user |
| 3 | Comment edited to add `@everyone`, then a direct mention | bundle-restricted user | unrestricted user |
| 4 | Ticket updated; restricted user has a `ticket_resources` row | restricted resource user | primary assignee with the same restriction |
| 5 | Ticket closed and public comment added, same setup as 4 | restricted resource user | primary assignee |
| 6 | Created and assigned to a team; additional agent added | restricted member or agent | unrestricted member or agent |
| 7 | Mention of a user without `ticket:read`, and of an inactive user | both | authorized user |
| 8 | Restricted user is assigned the ticket, then mentioned | nobody extra | that user, exactly once |
| 9 | Internal note mentioning a client, with payload `isInternal: false` | client user | internal user |

Tests 1-4 must fail on the unfixed code. For denied users in 1-3, also assert that no row in their inbox
contains the ticket title or comment text.

### Seat technicians

Add to `seatNotificationAudience.integration.test.ts`, using the real authorizer for these cases:

- In scope: requester and shared IT mentions arrive; a private-note mention does not.
- Out of scope: a mention creates nothing; an assignment still creates one requester-level notification (F083).
- A shared IT note does not reach a restricted MSP user who has only a `ticket_resources` row.

### Unit

- `boardNotificationAudience.unit.test.ts`: deduplication and order, inactive user, RBAC denial, record denial,
  database error propagates, ticket loaded once for many users, both `outOfScopeSeats` modes, and the
  `'external'` mode still denying a restricted non-seat user.
- `internalCommentMentionAudience.test.ts`: with the filter mocked to deny one user, both handlers drop that
  user for direct and `@everyone` mentions; suppression and author exclusion still hold.
- Subscriber unit test: denied co-managed `customerUsers` are dropped and sponsor recipients are unchanged.

### Existing suites to update and run

Mocked suites need an explicit "allow" for the new check, not a weakened assertion: `internalCommentMentionAudience`,
`internalNotificationSubscriber.titles`, `mentionNotifications`, `eventSubscribers`, `ticketAssignedUserPriority.db`.
Also run the three `boardNotification*Delivery` suites, `coManagedSeatNotifications.db`, `ticketWatchers`,
`taskCommentAudience.behavior`, the subscriber's suppression and tenant-scoping tests, and the server typecheck.

## 7. Done when

- Tests 1-4 are shown failing before the fix and passing after it.
- Every "fix" row in section 1 goes through the shared filter.
- The review guide covers f1 and f2, states what #4339 had already fixed, and lists the email and document gaps.
