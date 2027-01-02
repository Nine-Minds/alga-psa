# Plan: live comment authorization in ticket smart search

Card df71d7f6 · ticket alga-2026-0003767 · finding `ee/server/src/services/smartSearch/entities/ticket.ts#loadVisibleCommentRows`.
Read against `0e32eb5133` (`origin/main` when fetched). Everything below comes from reading the code. No test, exploit or
query plan was run, so the failing test in section 6 will be the first runtime confirmation.

## 1. Defect

**Confirmed, and still present on main.**

1. `loadVisibleCommentRows` (`ticket.ts:176-206`) filters `app_search_index` with `aclPredicateSql(principal)` and
   selects `s.body`. That predicate reads only columns cached in the index, including the cached audience.
2. `loadTicketCandidates` (`ticket.ts:208-258`) puts the bodies into candidates. `buildRelevanceRequest` copies each
   candidate's state into the request (`scoreBatch.ts:89-91`), and `client.systemOne(request)` sends it to the external
   scorer (`scoreBatch.ts:131`).
3. `updateComment` commits the edit, then publishes `TICKET_COMMENT_UPDATED` in a `try/catch` that only logs a failure
   (`packages/tickets/src/actions/comment-actions/commentActions.ts:872-908`). The index can therefore stay stale after
   a successful edit.

So when a requester-visible comment is made private, a seat technician's smart search still sends its text to the
scorer until the row is reindexed, and the text can still affect that reader's scores. Deleted and unpublished comments
have the same gap. MSP staff may read every audience, so for them only the deleted and unpublished cases matter.

The ticket itself is already authorized: enumeration uses `getTicketReadTargetsByIds`, and redacted tickets skip
comments. The missing check is on the comment. The tests also cover a portal reader.

**Since merge `5bf7c3ba77f2`:** `d28d9d616b` added `prepareSearchVisibility` (`packages/search/src/acl.ts:374-416`),
which checks tickets and comments against live rows. Only `runAppSearch.ts:234` calls it. Smart search builds its
principal with `resolveSearchPrincipal`, which does not. Later smart search work added field redaction, not this check.

## 2. Design

**Admit a comment only if its live source row is visible to this reader, inside the query that selects the body.**

- **One definition of the rule.** Move the comment part of `prepareSearchVisibility` (`acl.ts:390-403`) into a helper
  used by both ordinary and smart search. It requires: the comment exists, is not deleted, is published, is on a
  readable ticket, and has an audience this reader may see. The audience test stays `commentAudienceSql` with
  `contentAudiencesVisibleTo`.
- **Bounded to the chunk.** Build the readable-ticket query from the group's ticket ids (at most 200), then apply
  `createTicketReadScope` and `narrowTicketQueryToReadable`. When a policy cannot be expressed in SQL, the narrowing
  function loads and evaluates every candidate ticket. Calling `prepareSearchVisibility` as it stands would do that for
  the whole tenant on every chunk.
- **Before ranking.** Apply the predicate in the inner query, before `ROW_NUMBER()`. Hidden rows are then never
  selected and never use up the 40-row limit.
- **Same ticket.** Also require the live `c.ticket_id::text = s.parent_id`, so a row with an outdated parent cannot
  attach to the wrong ticket. This applies to smart search only; ordinary search keeps its current behavior.
- **Keep the index ACL.** A row must pass both checks. The live check can only remove rows.
- **Fail closed.** The helper returns `FALSE` when the tenant is missing, policy resolution throws, or a custom
  `ticket_comment` verifier has replaced the built-in one. The search then runs on ticket fields without comments. If a
  database error has aborted the transaction, the chunk fails and nothing from it is sent. Nothing falls back to the
  index ACL alone.

## 3. Implementation steps

1. **Failing test first.** Add the main regression test (6.1) and record it failing on unchanged code.
2. **`packages/search/src/acl.ts`**
   - Extract `ticketCommentAdmissionSql(knex, principal, readableTickets, { matchIndexedParent })`, returning a
     `SqlFragment`. Call it from `prepareSearchVisibility` with `matchIndexedParent: false`. Its SQL must not change.
   - Export `prepareTicketCommentAdmission(knex, principal, identity, ticketIds, requestCache)`. It checks that the
     built-in verifier is active, builds the bounded ticket query, narrows it and calls the helper with
     `matchIndexedParent: true`. It owns the fail-closed rule and logs the reason without comment text.
3. **`ee/server/src/services/smartSearch/entities/ticket.ts`**
   - In `loadTicketCandidates`, create one `RequestLocalAuthorizationCache` per chunk. For each unredacted group,
     prepare the admission predicate and pass it to `loadVisibleCommentRows` as a **required** argument.
   - Add it to the inner query beside `aclPredicateSql`, keeping the `s` alias.
   - Correct the file header, which says the index columns alone keep internal notes out.
4. **Existing tests.** `ticketSmartSearch.redaction.integration.test.ts` mocks `@alga-psa/search/acl` with only
   `aclPredicateSql` and uses a temporary index table without `object_id`. `smartSearch.ticketEntity.test.ts` also mocks
   this module. Update both; do not make the new argument optional to keep them passing.
5. **Verify.** Run the tests in section 6 and the query plans in section 5.

No migration, reindex, API or UI change. `query.ts`, `runAppSearch.ts`, `scoreBatch.ts` and `commentActions.ts` stay as they are.

## 4. Non-goals

- Reliable reindexing after a comment edit, for example with an outbox. This plan makes a lost event safe for
  visibility in ticket smart search; it does not repair the index.
- Readers of the search index other than ticket smart search.

## 5. Risks, compatibility and cost

- **Old text of a comment that is still visible.** The body still comes from the index, so text removed by an edit can be
  sent until reindex. See open decision 2.
- **Short remaining window.** A comment made private after the chunk is read but before the batch is sent is still sent.
  Closing it would need another check before each send.
- **Results.** Restricted readers may see different scores because hidden text no longer counts. Staff results should
  change only for deleted, unpublished or moved comments.
- **Query cost (not measured).** Each chunk gains one ticket-scope resolution, and each unredacted group gains a
  correlated lookup by comment id, which is in the `(tenant, comment_id)` primary key. Policies that SQL cannot express
  also load up to 200 tickets per group. Compare `EXPLAIN (ANALYZE, BUFFERS)` before and after for staff, seat and
  unsupported-policy readers, on a 200-ticket chunk with long threads.
- **Citus.** Every joined table must be constrained to the tenant through `tenantDb`. The shape matches ordinary
  search, but this query adds a window function, so check the distributed plan or state that it was not tested.

### Overlapping branches

- This card does not touch `query.ts`.
- **#4652 (ticket alga-2026-0003547):** rewrites much of `acl.ts` and edits `ticket.ts`; GitHub reports it as conflicting
  with main. Its `ticket.ts` change returns no candidates for denied scopes but adds no live comment check. It adds
  `visibleCommentsForReader`, an id-based version of the same rule. If it merges first, reuse its rule inside this
  bounded query and drop the extraction in step 2.

## 6. Tests

### 6.1 Main regression, real Postgres

Extend `server/src/test/integration/commentAudienceSurfaces.integration.test.ts`. It already has a staff user, a seat
technician, comments of each audience and the real indexer. Smart search can be imported by relative path, as
`ticketChipHydration.integration.test.ts` does. Give the seat user a real role with `ticket:read`; the current helper
adds that permission to the principal by hand, which `loadTicketCandidates` would not see.

1. Create a requester-visible comment containing a unique marker and index it with `ticketCommentIndexer` and `upsertSearchDoc`.
2. As the seat technician, load candidates and confirm the marker is present.
3. Make the live comment and its thread private. Do not reindex. Confirm the index row still holds the marker and the
   old audience.
4. Load candidates again and pass them through `scoreBatch` with a fake client that captures the request.
5. Assert that the marker is in neither the candidates nor the captured request, and that the request was still made.

### 6.2 Controls and edge cases

| Case | Expected |
| --- | --- |
| Unchanged requester and `shared_it` comments, seat reader | Sent |
| The comment made private, MSP staff reader | Sent |
| Private comment, seat reader | Not sent |
| Private comment whose index row wrongly says `requester`, seat reader | Not sent |
| Deleted or unpublished after indexing, any reader | Not sent |
| Live ticket differs from the indexed parent | Not sent under either ticket until reindex |
| Seat arrangement ended | No comments sent |
| Portal requester: requester comment / internal or `shared_it` comment | Sent / not sent |
| 40 newer hidden rows and one older visible row | The visible row is sent |
| Policy that SQL cannot express | Same admitted comments, and only the chunk's tickets are evaluated |
| Policy resolution throws, or a custom verifier is registered | Ticket fields sent, no comment text |
| Same ids in another tenant | Not sent |

Also assert that ordinary search returns the same comment ids as before the extraction, using this file's existing
search cases and `searchAuthorizationProduction.integration.test.ts`.

### 6.3 Proof that the tests catch the defect

1. Run 6.1 on unchanged production code. Expect only the marker assertion to fail, with the marker in the captured
   request. A setup or permission failure does not count.
2. Apply the fix and run everything again. Expect it to pass.
3. Remove only the new predicate from `loadVisibleCommentRows`. Expect 6.1 and the hidden, deleted and moved cases to
   fail while the positive controls pass. Restore it and rerun.
4. Move the predicate outside the ranked subquery. Expect the 40-row case to fail. Restore it.

Record the commands, revision and results for the review guide.

## 7. Open decisions

1. **Bounded helper or direct reuse?** Recommended: the bounded helper. Calling `prepareSearchVisibility` directly is a
   smaller change, but for some policies it evaluates every ticket in the tenant on each chunk.
2. **Should smart search read comment text from the live row?** Recommended: not in this card. It would also fix old
   text of edited comments, but it adds rich-text conversion and changes what is scored. Accepting this leaves the first
   risk in section 5 open.
3. **Merge order with #4652.** Recommended: land this fix first, and have #4652 keep the 6.1 test when it rebases.
