# Plan: search counts and typeahead for comments that have become private

Card 59c80d5b · ticket alga-2026-0003768 · finding f2 `packages/search/src/runAppSearch.ts#runAppSearch`.
Read against `0e32eb5133` (current `origin/main`).

## Status of the finding

**Real when reviewed. Already fixed on main. Recommendation: add regression tests, change no product code.**

At the reviewed merge (`5bf7c3ba77`), `runSearchPage` counted index rows and `runAppSearch` then live-checked only the
page, so a comment made private after indexing still counted. Commit `d28d9d616b`, merged in PR #4133 on 2026-12-13,
moved the live check inside the relation that hits, pages and counts all read. No test covers this exact case for a seat
technician, so the fix could be lost without a failure.

## 1. Confirmation on current main

- `runSearch` (`runAppSearch.ts:219-297`) serves both `runAppSearch` and `runAppTypeahead`. It calls
  `prepareSearchVisibility` (line 234) before any query.
- `prepareSearchVisibility` (`acl.ts:374-420`) builds the ticket and comment source predicates. The comment one
  requires a live row that is published, not deleted, on a ticket the reader may read, with a **live** audience the
  reader may see.
- `matchedRelationSql` (`query.ts:299-359`) puts that predicate in `matched` (line 327). The page and the per-type
  counts are two reads of `matched` in one statement.
- `searchAppTypeaheadAction` (`searchActions.ts:117-127`) returns the hits and total of one `runAppTypeahead` result.
  It no longer calls `countSearchMatches`.

### Runtime check

A temporary test, since deleted, ran the real functions on an isolated Postgres database. The seat technician starts
with two visible comments. One is then made private in `comments` and `comment_threads`. Its index row was read back
and still said `audience: requester`, `is_internal_only: false`.

| Reader and state | Full: hits / group / total | Typeahead: hits / group / total |
| --- | --- | --- |
| Seat, before | 2 / 2 / 2 | 2 / 2 / 2 |
| Seat, after, index stale | 1 / 1 / 1 | 1 / 1 / 1 |
| Seat, after, `prepareSearchVisibility` disabled | 2 / 2 / 2 | 2 / 2 / 2 |
| MSP staff, before and after | 10 (page limit) / 12 / 12 | 5 (page limit) / 12 / 12 |

The third row shows that this predicate, not the index, is what hides the comment. The existing
`searchAuthorizationProduction` suite also passed (6 of 6).

### Other callers in scope

| Reader | Result |
| --- | --- |
| `searchAppAction`, `GET /api/v1/search`, and MCP search through REST | Safe: `runAppSearch` |
| `searchAppTypeaheadAction` | Safe: `runAppTypeahead` |
| `searchSharedProjects` (`projectSearchAccess.ts`) | Not affected: project types only; hits and counts share one admitted relation |

Apart from the runtime table, these rows come from reading the code. Readers outside this finding are not covered here.

## 2. Overlap with other work

- **PR #5019 (open).** Does not alter prepared searches. The tests here call the public functions, so either order works.
- **PR #4652 (alga-2026-0003547, open, conflicting).** Predates `d28d9d616b` and rewrites `acl.ts` and
  `runAppSearch.ts` around `buildAuthorizedSearchIndex`. It also checks live comment audience before counting, so its
  design is compatible. Its conflict resolution could drop the current predicate, so it must keep these tests.

This card should touch no file under `packages/search/src`. That avoids conflicts with both.

## 3. Mechanism, files and cost

Files to change:

- `server/src/test/integration/commentAudienceSurfaces.integration.test.ts`: new cases (section 4). It already has a
  live seat arrangement, ten private notes, a shared note, a requester comment and real index rows.
- `server/src/test/integration/searchAuthorizationProduction.integration.test.ts`: in the existing portal audience
  test, also assert `groups.ticket_comment` and typeahead. Its private comment is already indexed as public.

No migration, reindex, API, schema or UI change, and no new query. Costs that already exist on main:

- **Query plan.** `matched` is `NOT MATERIALIZED`, so the live check runs for the page and again for the counts,
  once per candidate comment, by comment ID. `searchAuthorizationProductionBenchmark` covers mixed ticket, comment and
  project searches up to 1,500 candidates. It was not rerun for this plan, and very common words in large tenants
  remain unmeasured.
- **Policies SQL cannot express.** `narrowTicketQueryToReadable` decides them ticket by ticket, over all the tenant's
  tickets, then binds the readable IDs. Counts stay correct; cost grows with ticket count.
- **Verifiers with no SQL form** (`fallbackTypes`). `runSearch` checks every match in batches of 100 before counting.
  Correct, but unbounded for broad queries. Built-in ticket and comment checks do not use this path.
- **Citus.** Each source table is filtered by the same tenant, which should keep the statement on one shard group.
  This was not tested on Citus.

## 4. Tests

In `commentAudienceSurfaces`, give both readers a role with `ticket:read`, then call `runAppSearch` and
`runAppTypeahead` with `types: ['ticket_comment']`. Restore every changed row in `finally`.

1. **Baseline.** The seat technician gets exactly the shared and requester comments; group and total are 2.
2. **Stale index.** Give one requester comment a unique word and index it. Confirm the seat technician finds it. Make
   the comment and its thread private without reindexing, and assert the index row is unchanged. Searching the word
   must now give no results, `groups.ticket_comment` 0, `totalCount` 0 and no `nextCursor`, in full search and typeahead.
3. **No oracle.** That response must equal the response for a word that appears nowhere.
4. **Pagination.** With `limit: 1`, `sort: 'recent'` and the private comment newest, following cursors returns each
   visible comment once, with the same totals on every page and no empty page.
5. **Other stale states.** Repeat case 2 for a deleted comment and for one returned to `scheduled`.
6. **Portal user.** The same zero counts for a client user, in `searchAuthorizationProduction`.

Negative controls, so an empty result cannot pass by accident:

- MSP staff still find the private comment, with count 1.
- The other visible comments stay counted for the seat technician.
- Restoring the comment to requester-visible brings the hit and count back without reindexing.

**Proof that the tests fail without the fix.** They will pass on main, so failing-first needs the old behaviour put
back temporarily: skip `prepareSearchVisibility` and run `verifyResultVisibility` on the page after `runSearchPage`.
Expected: case 2 returns no hit but a count of 1, which is the reported leak. Record that failure, restore the source,
and record the pass. Do not commit the altered source.

## 5. Decision for Human Review

**Close as already fixed, with tests only?** Recommended. The alternative is to close with evidence and no tests, which
leaves the seat case unprotected while other branches edit this code.

**Known limits, not changed here:**

- Edited comments: visibility is live, but matched text comes from the index. Old wording of a comment the reader may
  still read stays searchable until it is reindexed.
- A failed reindex event leaves the index stale. Search is safe because it checks live rows.
