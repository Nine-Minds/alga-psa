# Portal comment mutation gate

Status: plan only. No product code is changed.
Ticket: alga-2026-0003789. Source: security review of PR #4332, findings f1 (edit) and f2 (delete).
Read against main at `0e32eb5133`.
This copy leaves out notes on work outside this change.

## 1. Is the defect real?

Yes, but it is narrower than the findings describe for the two portal actions, and wider elsewhere.

| Path | Edit or delete after the thread is already private | Race with the audience change |
| --- | --- | --- |
| `updateClientTicketComment` (f1) | Refused on main | **Open** |
| `deleteClientTicketComment` (f2) | Refused on main | **Open** |
| `addClientTicketComment` (reply) | Refused | Safe, but its lock order can deadlock with the audience change |
| Generic `updateComment` / `deleteComment` actions, client caller | **Open** (from code) | **Open** |
| REST `PUT /tickets/{id}/comments/{commentId}`, client caller | **Open** (from code) | **Open** |

- **Already fixed.** At the reviewed merge (`a5eacd94c8`) both portal actions looked up the comment by id and author only. `38535fa639` (2026-11-03) added `is_internal: false`, not system-generated, not deleted and no collaborator author. Disclosure sets `is_internal` on every comment in the thread, so a later edit or delete is now refused.
- **Still open: the race.** Both actions check with a plain, unlocked `SELECT`, then write by `comment_id` alone. `threadDisclosure.ts` can commit in between. The write waits for its row lock, then succeeds on the now-private comment.
- **Checks still missing.** Neither action checks `publish_state`, the thread's or root's flags, or `collaboration_audience`. A thread and comment that disagree can therefore be hidden from the portal but still editable.
- **Generic paths.** `assertMayChangeCommentByTicketRules` and `TicketService.updateComment` check ticket access and authorship. Neither checks visibility, so no race is needed.

Evidence: I replayed the statement shapes in a throwaway Postgres database with two sessions, then dropped it. The edit overwrote the private comment, the delete removed it, and a thread-first check refused. The product functions themselves were not run; tests 1 and 2 below do that.

### Related defect in delete

`comments_parent_comment_fk` is `ON DELETE CASCADE`, and the portal action hard-deletes the row. Deleting a comment that has replies therefore deletes the replies too, including staff replies and any reply staff have since marked internal. That is another way to destroy hidden content. The action also skips `comment_reactions`, whose foreign key does not cascade, so deleting a comment with a reaction should fail. `Comment.deleteRecord` already handles replies by leaving a tombstone.

## 2. The gate

One function, called inside the caller's transaction:

```ts
// packages/tickets/src/lib/portalCommentMutationGate.ts
withPortalCommentMutation(trx, {
  tenant, userId, contactId, commentId, operation: 'edit' | 'delete',
}, async ({ comment, thread }) => { /* write + attachments */ })
```

It throws if `trx` is not a transaction. Every refusal is the same "not found or not authorized" result, so a caller cannot learn that a hidden comment exists. The RBAC `ticket:update` check stays in the callers.

### Lock order

Each step is a separate statement.

1. Read `thread_id` for the comment, unlocked. This only finds the thread; nothing is decided from it.
2. Lock the `comment_threads` row, `FOR NO KEY UPDATE`.
3. Lock the root and target `comments` rows in `comment_id` order: `FOR NO KEY UPDATE` for an edit, `FOR UPDATE` for a delete.
4. Decide, in a fresh statement joining thread, root and target:
   - the target is still in that thread, and the thread, root and target are on the same ticket
   - target `publish_state = 'published'`, `deleted_at` is null, not system-generated
   - `user_id` is the caller, with no `actor_reference_id` or `actor_display_name`
   - the thread is not a named conversation (`conversation_id` is null)
   - `commentAudienceVisibleSql(trx, { kind: 'requester', tenant }, …)` is true
5. Check ticket visibility with the filter `resolveVisibleTicket` uses, without `sharedWorkspaceTickets`.
6. Run the callback: comment write, then attachment rows.

Why this order:

- **It matches disclosure.** Disclosure locks relationship, ticket, thread, then comments by `comment_id`, then files. The gate takes thread, comments, then attachments: the same order without the ticket. `changeThreadAudience` and `mutateCoManagedTicketComment` also lock the thread first.
- **The decision must be its own statement.** Under READ COMMITTED, a single joined `FOR UPDATE` that waits can still use old values from joined tables it did not lock.
- **The ticket is not locked.** Native replies update the thread, then the ticket. Taking ticket before thread here would add a new deadlock.
- **`NO KEY UPDATE` for edits.** It blocks disclosure but not the `KEY SHARE` locks a new reply's foreign keys take on its parent and thread.

### Remaining deadlock

A delete can meet a new staff reply to the same comment on an unlabelled thread. The reply holds `KEY SHARE` on the parent and then updates the thread; the delete holds the thread and needs the parent. I reasoned this from the lock rules and did not reproduce it. The two portal actions should retry the whole transaction once on SQLSTATE `40P01`. Publish the live update after commit, so a retry cannot publish twice.

## 3. Changes by file

| File | Change |
| --- | --- |
| `packages/tickets/src/lib/portalCommentMutationGate.ts` (new) | The gate, plus a thread-lock helper the reply path reuses. Export it the way `clientPortalVisibility.server` is exposed |
| `packages/client-portal/.../client-tickets.ts` | Edit and delete use the gate. Convert BlockNote to markdown before opening the transaction, so locks are held briefly. Reject malformed ids with `isUuidShaped` |
| Same file, `addClientTicketComment` | Lock the parent's thread before the parent comment, then apply the audience check. Reproduced: the current comment-then-thread order deadlocks with disclosure, and would with the gate |
| Same file, delete | Clear reactions and reply tokens, then call `Comment.deleteRecord`, so a comment with replies becomes a tombstone |
| `packages/tickets/.../commentActions.ts` | Client callers of `updateComment` and `deleteComment` go through the gate; MSP callers unchanged (decision 1) |
| `server/src/lib/api/services/TicketService.ts` | Client callers of `updateComment` go through the gate (decision 1) |

Not changed: `packages/search/`, `threadDisclosure.ts`, `commentAudience.ts` and the attachment helpers. `reconcileCommentAttachments` and `withdrawCommentAttachments` run inside the callback; the row lock reconcile takes is already held by then.

Other portal-reachable paths:

- `discardCommentAttachmentDrafts` touches only the caller's unclaimed drafts, so there is no comment audience to check.
- `finalizeClientTicketDescription` changes the ticket, not a comment.

## 4. Compatibility

- No migration, API shape, permission or translation change. Existing error messages are kept.
- Unlabelled threads work as before: the audience check treats a null label with all flags public as requester-visible.
- A surviving reply under a deleted root stays editable, as it is readable now. The gate checks the root's visibility flag, not whether the root was deleted.
- Visible change: deleting a comment that has replies leaves a "deleted" placeholder instead of removing the replies.
- Cost: about three extra short statements per edit or delete, and two per reply. Check any statement-count tests.
- Production uses Citus. All rows share the tenant shard, but confirm that `FOR NO KEY UPDATE` is accepted there. `FOR UPDATE` is the fallback, at the cost of more deadlock retries.

## 5. Tests, written first

New file: `server/src/test/integration/portalCommentMutationGate.integration.test.ts`. It uses real Postgres through `createTestDbConnection` and the real portal actions, with `withAuth` stubbed as in `clientReplyResponseState.integration.test.ts`. Races are ordered by polling for a lock waiter, as in `creditDrawdownConcurrentApply.test.ts`, not by sleeping. Each action needs its own pool connection.

| # | Test | On main today |
| --- | --- | --- |
| 1 | Edit races narrowing: a second session holds the disclosure locks and updates, the edit starts, narrowing commits. Note and attachments unchanged | Fails |
| 2 | Delete races narrowing, same setup. Row, attachments and reply tokens survive | Fails |
| 3 | Reverse order: the edit holds the gate, narrowing waits, then hides the edited comment | Guard |
| 4 | Thread private but comment flag still public: edit and delete refused | Fails |
| 5 | Scheduled or canceled own comment: edit and delete refused | Fails for scheduled |
| 6 | Client caller of generic `updateComment` / `deleteComment` and REST `PUT` on a narrowed thread: refused | Fails |
| 7 | Delete a comment that has a staff reply: the reply survives | Fails |
| 8 | Delete a comment that has a reaction: succeeds | Fails |
| 9 | Portal reply races narrowing, both start orders: no `40P01`, no public comment in a private thread | Fails |
| 10 | Delete races a staff reply on an unlabelled thread: both finish and the reply is kept | Guard for the retry |
| 11 | Sequential narrowing to `shared_it` and to `organization_private`: refused | Passes; pins `38535fa639` |
| 12 | Normal edit and delete on labelled and unlabelled threads, including attachments; another author and a hidden ticket are refused | Passes |

At least one run of tests 1 and 2 must call the real `discloseCoManagedThread`, reusing the fixtures in `coManagedConversationAttachments.integration.test.ts`. That proves the lock order against the real command, not a copy of it. The mocked query builders in `client-tickets.visibility.test.ts` and `client-tickets.responseSource.test.ts` will need the new lock and join methods.

To show the tests detect the defect, run them before the change and record the failures, then run them again after.

## 6. Order of work

1. Add the tests and record which fail.
2. Add the gate; move edit and delete onto it.
3. Fix the reply lock order.
4. Move the generic and REST client paths onto the gate, if approved.
5. Run the new file, the client-portal and tickets suites, and the co-managed conversation integration tests.

## 7. Open decisions

1. **Include the generic actions and REST path?** Recommended: yes. They allow the reported edit or delete without a race, so leaving them out leaves the finding open by another route. The cost is touching two more files. If not, file a separate card.
2. **Tombstone when a deleted comment has replies?** Recommended: yes. It stops hidden replies from being destroyed and matches staff deletes. It does change what portal users see.
3. **Refuse named-conversation threads?** Recommended: yes, matching how replies are refused since `c892963109`. The portal conversation work (alga-2026-0003166) can open this deliberately.
