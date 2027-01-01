# Plan: record-level ticket authorization for every search reader

Card 438e6451 · ticket alga-2026-0003762 · finding `packages/search/src/runAppSearch.ts#resolveClientAccess`.
Read against `0e32eb5133`. Everything below comes from reading the code; no exploit or test was run for this plan.

## Status of the finding

**Partly fixed on main already. One reader is still exposed.**

At the reviewed merge (`b42bbb537249`) no search reader applied `own`, `assigned`, `managed`, `own_or_assigned`,
`own_or_managed` or `same_team`. `d28d9d616b` (2026-12-11) added `prepareSearchVisibility`, which fixed the paths the
finding describes (palette, typeahead, REST). The in-app AI chat tool builds its own query and never calls it.

## 1. Defect and callers

`resolveClientAccess` (`packages/search/src/runAppSearch.ts`) returns only client and board sets, because
`resolveReadableScope` (`packages/authorization/src/subject/readScope.ts`) ignores every other template by design.
That is safe only if the reader also applies the ticket read policy.

| Reader | Principal from | Full ticket policy? |
| --- | --- | --- |
| `searchAppAction`, `searchAppTypeaheadAction` -> `runAppSearch` / `runAppTypeahead` | `resolveClientAccess` in `runSearch` | Yes, `prepareSearchVisibility` |
| `GET /api/v1/search` (`ApiSearchController`) -> `runAppSearch` | same | Yes |
| MCP `search_business_data` (`ee/server/src/lib/mcp/jsonRpcServer.ts`) -> loopback to REST | same | Yes |
| Smart search, tickets (`smartSearch/entities/ticket.ts`) | `resolveSearchPrincipal` | Yes, by ID: candidates come from `getTicketReadTargetsByIds`; comments load only for those tickets |
| Smart search, projects (`smartSearch/entities/project.ts`) | `resolveSearchPrincipal` | Not applicable: reads no ticket rows |
| **AI chat `search_business_data`** (`ChatCompletionsService.searchBusinessData`; three call sites, streaming and non-streaming) | `resolveSearchPrincipal` | **No** |

The chat tool calls `runSearchQuery`, `countSearchMatches` and `countSearchMatchesByType` with a principal whose
`sourceVisibility` is unset. `matchedRelationSql` (`query.ts`) treats unset as `TRUE`. The later
`verifyResultVisibility` checks a ticket's existence, board and client only. So a user limited to `assigned` can get
other users' ticket titles, numbers, URLs and comment snippets, internal comments included, and the totals count them.
Portal contact visibility is missed the same way if a portal user can reach the tool; that reachability is unverified.

## 2. Authorization mechanism

- `createTicketReadScope` + `narrowTicketQueryToReadable` (`packages/authorization/src/ticketReadAuthorization.ts`)
  are the shared ticket read policy. They compile all relationship templates, contact visibility, built-in resolvers
  and closed bundles to SQL. Policies SQL cannot express are decided per row by the kernel, then applied as an ID set.
- `prepareSearchVisibility` (`acl.ts`) turns that into `principal.sourceVisibility`. `matchedRelationSql` applies it
  inside `matched`, the one relation behind ranks, snippets, pages and counts. If policy resolution throws there,
  tickets and comments are excluded.
- `runSearch` also handles `fallbackTypes`, the types whose verifier has no SQL form. A reader that calls only
  `prepareSearchVisibility` would still get counts and pages wrong for those.

Therefore: **readers go through `runSearch`; the query layer refuses ticket rows for a principal nobody prepared.**
`resolveClientAccess` keeps its contract. Adding relationship templates to it would duplicate the shared policy.

## 3. Implementation steps

0. **Settle the overlap first (XO/captain decision).** Card 6d8ac522 (ticket alga-2026-0003547, branch tip
   `3526629f56`, unmerged) rewrites this same chat function and `runAppSearch.ts`, `acl.ts` and `readScope.ts`, using a new
   `buildAuthorizedSearchIndex`. Recommended: land this small fix first and have that branch keep the tests on rebase.
   If that branch will merge first, reduce this card to the tests in section 6.
1. **Failing test.** Add the chat integration test (6.1) and record it failing on current main. This is also the
   first runtime confirmation of the defect.
2. **`ee/server/src/services/chatCompletionsService.ts`.** In `searchBusinessData`, replace principal resolution, the
   three queries, `verifyResultVisibility` and cursor building with one `runAppSearch(knex, tenantId, currentUser,
   { query, types, limit, cursor, sort })`. Keep the user/tenant match check, the limit cap of 25 and the output keys
   (`totalCount`, non-zero `countsByType` from `groups`, `preview` from `snippet`, rounded `score`, `nextCursor`).
   Omit `types` when none were requested. Remove unused imports.
3. **`packages/search/src/query.ts`.** In `matchedRelationSql`, when `acl` is given and `acl.sourceVisibility` is
   undefined, use `s.object_type NOT IN ('ticket', 'ticket_comment')` instead of `TRUE`. No `acl` at all keeps its
   current meaning (trusted internal use).
4. **`packages/search/src/runAppSearch.ts`, `acl.ts`.** Correct the comments on `resolveClientAccess` and
   `resolveSearchPrincipal`: they carry client and board limits only and are not sufficient to read ticket rows.
5. **Update tests that query with a hand-built principal** to call `prepareSearchVisibility` first, as production
   does. Check `ticketSearchClientScope`, `commentAudienceSurfaces`, `searchRankingCursor`, both search benchmarks,
   `searchQuery` and `coManagedL3cScopeAndSearch`. Do not loosen the guard to make them pass.

No migration, reindex, API schema or UI change.

## 4. Non-goals

- Client/board scope semantics in `resolveReadableScope`.
- Card 6d8ac522's wider work: search policy for all types, field redaction, API-key and act-as scopes.

## 5. Risks and compatibility

- **Fewer chat results** for restricted users, which is the intent. Users with no narrowing rule keep their ticket results.
- **`metadata` leaves the chat result.** `runAppSearch` does not return it. Ticket numbers remain in `subtitle`, and the
  MCP version of the tool already omits it. No code consumer was found; the model sees the changed payload.
- **Type gating changes.** Chat would gain the per-type permission gate and registered-types filter. Indexed rows
  already carry `required_permission`, so results should match; the control tests check this.
- **The step 3 guard hides tickets, silently, from any reader that skips preparation.** That is the safe direction.
  `searchSharedProjects` hand-builds a principal but requests project types only, so it is unaffected.
- **Performance.** Three statements become one page-and-count statement, plus policy resolution. With no published
  bundles and no built-in resolver, the cached tenant probe skips subject and rule loading. Policies SQL cannot
  express evaluate candidate tickets in the kernel; the palette already pays that cost.
- **Cursors** gain `rankingAsOf`; old cursors still decode.

## 6. Tests

### 6.1 Integration, real Postgres: `server/src/test/integration/chatBusinessSearchAuthorization.integration.test.ts` (new)

Reuse the `searchAuthorizationProduction` fixture pattern, but index into the real `app_search_index`. Call
`ChatCompletionsService.searchBusinessData` with real bundles; mock only the LLM client and session lookup.

Every ticket shares one client, board and search term, so only the relationship rule can separate them. Each denied
ticket gets a public and an internal comment.

| Rule | Must return | Must not return (negative control) |
| --- | --- | --- |
| `own` | ticket entered by the user | ticket entered by another user |
| `assigned` | ticket assigned to the user | unassigned ticket; ticket entered by the user but assigned to another |
| `managed` | ticket assigned to a report | ticket assigned to a non-report |
| `own_or_assigned`, `own_or_managed` | each side of the OR | ticket matching neither |
| `same_team` | ticket of the user's team | ticket of another team; ticket with no team |

For each row assert exact IDs, `totalCount` and `countsByType`, and that no denied title or comment text appears
anywhere in the serialized output. Also:

- **Pagination:** denied tickets rank above readable ones; with `limit: 1`, following cursors yields every readable
  ticket once, and totals stay constant.
- **Unsupported constraint:** same IDs and counts through the kernel path.
- **Policy failure:** rejected rule resolution returns an error or no tickets, never ticket data.
- **Positive control:** a user with no bundle sees all tickets and comments, so the test cannot pass by returning nothing.
- **Existing limits:** `selected_clients` and `selected_boards` still narrow; another tenant's ticket never appears.
- **Parity:** chat and `runAppSearch` return the same IDs and totals for the same user and input.

### 6.2 Integration: extend `searchAuthorizationProduction.integration.test.ts`

Run the same rule table through `runAppSearch` and `runAppTypeahead`. The suite covers `selected_clients`, contact
visibility and an unsupported constraint today, not the templates the finding names. These should pass on current main
and are the evidence that the palette/REST part is already fixed.

### 6.3 Unit

- `server/src/test/unit/searchQuery.test.ts`: an unprepared principal yields the ticket-excluding predicate in page,
  typeahead and both count queries; a prepared principal uses its own predicate; no `acl` is unchanged.
- `server/src/test/unit/services/chatCompletionsService.unit.test.ts`: `searchBusinessData` calls `runAppSearch` once
  with the session user and capped limit, maps the output keys, and rejects a user or tenant mismatch before searching.

### 6.4 Proof that the tests bite

Record 6.1 failing before step 2 and passing after it. Then, with steps 2 and 3 in place, revert only step 3 and
confirm the 6.3 guard test fails. Finish with the existing search, smart search and MCP suites
(`restMcpClientScope`, `searchClientRestrictions`, `ticketSearchClientScope`, `commentAudienceSurfaces`).
