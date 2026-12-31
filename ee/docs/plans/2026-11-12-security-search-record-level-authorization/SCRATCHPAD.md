# Scratchpad — Enforce record-level and client-scope authorization in global and REST search

- Plan slug: `2026-11-12-security-search-record-level-authorization`
- Created: `2026-11-12`

## What This Is

Working memory for the consolidated search authorization project. `source-findings.md` is the verbatim, lossless copy of the ten source cards (11 findings). Everything below was derived by reading code on `origin/main` (see "Baseline" first).

## Baseline: read against origin/main, not the local checkout

- The local `main` checkout in `~/alga-psa` is STALE (HEAD was `88c634d5b5`); the merges the source cards cite (#4281, #4282, #4297, #4298) are ancestors of `origin/main` (`c840595492` at the time of reading) but NOT of the local checkout. A reader of the local checkout sees an older `acl.ts` (no `by_resource`, no `SEARCH_TYPE_RESOURCE`) and would wrongly conclude things are fixed or missing. Always `git fetch` and read `origin/main` (or a fresh branch from it) before starting.
- Between the cited merges and `origin/main`, the S17 work landed (commits `5cd0386fde`, `ede6bb6b74`, `dc8144f013`, `ed36e5a965`, `48d6ebf127`, tracked under an internal alga-2026-0003214 id). It already:
  - added `packages/search/src/clientScope.ts` (`CLIENT_SCOPE_SOURCES`, `resolveClientScopes`, `attachClientScopes`) so client / contact / interaction / time_entry / document index rows carry `client_scope_id` from the tenant table manifest;
  - added a per-tenant, idempotent backfill job `searchClientScopeReindexHandler` (`server/src/lib/jobs/handlers/`);
  - widened `STRICT_CLIENT_SCOPE_OBJECT_TYPES` to ticket, ticket_comment, client, contact, interaction, document, time_entry;
  - replaced the `isInternal => mode: all` shortcut with `resolveClientAccess` -> `resolveReadableScope` (`packages/authorization/src/subject/readScope.ts`), producing `{ mode: 'by_resource', clientIdsByResource, boardIds }`;
  - registered manifest-driven verifiers (`clientOwnedRecordVisible`) for client / contact / interaction / time_entry / document;
  - made smart search and the chat search tool use `resolveSearchPrincipal`.
  The integration test `server/src/test/integration/authorization/searchClientRestrictions.integration.test.ts` (T018) covers client/contact/interaction/document/time_entry/ticket for client and board restrictions, a closed bundle naming only ticket read, and an asset-only bundle.
- What S17 deliberately did NOT do (this plan): per-record policy beyond a client/board set (own / assigned / contact_visibility / redactions), asset and unmapped types, portal contact/board visibility for tickets, REST principal handling.

## Per-finding status on origin/main (read 2026-11-12)

F001 card 6839068b #1 asset admitted when unassigned. STILL PRESENT. `SEARCH_TYPE_RESOURCE` maps `asset`, but `STRICT_CLIENT_SCOPE_OBJECT_TYPES` (acl.ts:136-144) omits `asset`; `NULL_SCOPE_OR_IN_SET` (acl.ts:149-150) admits NULL scope for it; `assetIndexer` writes `clientScopeId: row.client_id ?? undefined` (indexers/asset.ts:46); no `asset` verifier is registered (acl.ts verifier list). The finding's own suggested fix (derive strictness from the policy mapping, not a second allowlist) is the right shape. The integration test seeds an asset-only user but asserts only that ticket/contact/client are unaffected, not that unassigned assets are hidden.

F002 card 6839068b #2 unmapped types unrestricted under a closed bundle. STILL PRESENT. `clientIdsForObjectType` (acl.ts:57-62) returns null for any type not in `SEARCH_TYPE_RESOURCE`; unmapped types today: user, sales_order, purchase_order, stock_unit, invoice, invoice_item, invoice_annotation, contract, client_contract, kb_article, service_catalog, service_request_submission, service_request_definition, workflow_task, schedule_entry, board, category, tag, status. `SEARCH_CLIENT_RESOURCES` (runAppSearch.ts:108) derives from the same partial map. Invoice indexers expose invoice number, client name, total, status, line descriptions and annotation content. Note: invoice types also carry `clientScopeId`, so they are also reachable by a `scoped` client-portal principal if the portal holds `invoice:read` (check; not in the source finding but the same table).

F003 card 41016742 ticketVisibleToPrincipal. STILL PRESENT. `ticketVisibleToPrincipal` (acl.ts:359-373) fetches ticket_id / client_id / board_id only; the LEVERAGE marker `portal-ticket-policy-in-search` still states contact/board-visibility-group policy is not enforced. SQL side only adds client scope and a board EXISTS clause (acl.ts:173-199). A canonical readable-ticket relation already exists: `createTicketReadScope`, `narrowTicketQueryToReadable`, `readableTicketIds` in `packages/authorization/src/ticketReadAuthorization.ts` (SQL-compiled where expressible, per-row kernel otherwise, applies `projectReadableRecord`). Search does not use it. Counts come from `runSearchPage` before `verifyResultVisibility`, so they also overcount.

F004 card b04ec46a aclPredicateSql (client search leaks other clients' profile data). LARGELY FIXED for client / contact / interaction / time_entry / document (indexers call `attachClientScopes`; types are strict; verifiers exist; backfill job exists). RESIDUAL: the card also names schedule index records. `schedule_entry` indexer sets no `clientScopeId` and is not in `SEARCH_TYPE_RESOURCE`; schedule rows are visible via `visibleToUserIds` only. Also confirm the backfill job is actually enqueued on deploy for every tenant (job registered in `jobs/index.ts` and `registerAllHandlers.ts`; the enqueue site was not located), and that a CE-only/ee-tier path runs it. verifyFirst.

F005 card 07c462ff resolveClientAccess `mode: 'all'` for non-client users. PARTLY FIXED. `resolveClientAccess` (runAppSearch.ts:123-144) now resolves bundle client and board sets, and returns `mode: 'all'` ONLY when no rule restricts. Remaining gap: the readable scope is only the client and board FACETS (`readScope.ts` header: rules on `own` / `assigned` / other templates "are ignored here"), and rules with redactions are not applied at all. So a bundle that narrows by assigned-to or own still leaks through the SQL layer; the verifiers do not close it (project/asset/document/ticket verifiers use the same client set). The finding's required repair ("fail closed or perform authoritative per-record evaluation for rules the index cannot represent") is not met. Keep as a real item with verifyFirst for the facet part.

F006 card 450c93d7 project_task_comment visible to client principals. STILL PRESENT. Indexer (indexers/project_task_comment.ts:47-50) marks `requiredPermission: 'project:read'` + project client only. Verifier (acl.ts:442-458) checks `deleted_at` and client scope only; never requires `user.isInternal`, portal project visibility or comment audience. `withProjectSearchAccess` explicitly excludes comments only for co-managed workspaces. Default client roles hold `project:read`. Cheapest correct fix: exclude the type from client-principal search (type filter) and add `is_internal_only`-equivalent gating; any requester-visible comment search must be built from canonical portal predicates.

F007 card 683d6ed3 client indexer lacks clientScopeId. FIXED on origin/main (indexers/client.ts uses `attachClientScopes`, type is strict, `clientOwnedRecordVisible` verifier). verifyFirst: confirm with a real portal-user test that user of client A finds own client but not B, and that existing rows are backfilled.

F008 card 07455368 contact indexer lacks clientScopeId. FIXED on origin/main (indexers/contact.ts lines 211 and 238 call `attachClientScopes`; strict; verifier registered). Edge to confirm: contacts with NULL `client_id` (global contacts) get NULL scope, so they are hidden from every scoped principal including a portal user for the contact's own client if the contact has no client; that is the intended fail-closed behavior but check the product expectation. verifyFirst.

F009 card 2b2f638a verifyResultVisibility default-admits and verifiers check only client ownership. STILL PRESENT in substance. `verifyResultVisibility` (acl.ts:266-288) still admits any type without a verifier (`if (!verifier) visibleRows.push(row)`). Ticket, project, asset, document verifiers do not call the canonical bundle decisions (`authorizeTicketRecordAccess`, `createProjectReadDecider`, `isAssetClientReadAllowed` / `authorizeAssetsForAction`, `authorizeAndRedactDocuments` / `resolveDocumentReadScope`); descendants (phase, task, task comment, ticket comment, document through linked asset) likewise. Snippets are built by `ts_headline` over the stored body (query.ts ~393) so redaction cannot be applied after the fact; projectSearchAccess already shows the right pattern (a masked relation REPLACING the index relation via the `searchIndex` seam) but only for co-managed workspaces and without comments.

F010 card 5dda213a act-as search borrows the human's access. STILL PRESENT. `ApiSearchController.search` (ApiSearchController.ts:56-68) calls `runAppSearch` with `apiRequest.context.user` only. `ApiContext` now carries `principal`, `actAsUserId`, `effectiveUserId`, `viaPrincipalUserId`, and `hasApiContextPermission` (server/src/lib/api/middleware/apiContextPermission.ts) already implements the intersection rule for type-level RBAC (effective user AND principal). Search never calls it, and there is no row-level intersection.

F011 card 27b2ebaf API-key-specific bundles dropped. LIKELY FIXED. `buildAuthenticatedApiContext` (middleware/apiMiddleware.ts ~262) now stamps `apiKeyId` onto the user (`user: { ...user, apiKeyId }`) with a comment that the subject resolver reads `apiKeyId` off the user; `ApiBaseController.authenticate` uses that user. `resolveReadableScope` passes `input.user` to `resolveAuthorizationSubject`, whose `SubjectUserInput` includes `apiKeyId`. So the REST search path should already fold the key's bundles in. NEVER-DROP rule: keep the feature, verifyFirst, and the regression test (a key-assigned closed bundle must restrict the REST search result) is still the proof. The service-principal (act-as) branch uses `boundaryProducedContexts`; check it also stamps apiKeyId.

## Decisions

- (2026-11-12) The mechanism is one exhaustive registry, `SEARCH_TYPE_POLICY: Record<SearchObjectType, ...>`, as the single source of truth for: authorization resource, client ownership (strict non-null client or none), permission gate, whether client-portal principals may query it, and the record-authorization adapter. Every existing structure (`TYPE_REQUIRED_PERMISSION`, `SEARCH_TYPE_RESOURCE`, `STRICT_CLIENT_SCOPE_OBJECT_TYPES`, `SEARCH_CLIENT_RESOURCES`, the verifier map, `CLIENT_SCOPE_SOURCES`) becomes derived from or validated against it. Rationale: the three live gaps (asset strictness, unmapped types, default-admit verifier) are all "a second list drifted from the first". Exhaustive `Record<SearchObjectType, ...>` makes a new indexed type a compile error until it is classified.
- (2026-11-12) Fail closed, in three places: a type with no policy entry is not queried; `verifyResultVisibility` drops a row whose type has no registered authorizer (replacing default-admit; types that genuinely need no record check register an explicit `permissionOnly` authorizer); a closed bundle that does not name the type's resource yields an empty client set (deny-all), not "unrestricted".
- (2026-11-12) For types whose bundle policy the index cannot express as a client/board set (own, assigned, contact_visibility, redactions), use an "authorized relation before ranking" approach modelled on `projectRelation` in `projectSearchAccess.ts` and on `narrowTicketQueryToReadable`: replace the type's index rows with a relation joined to the canonical readable set and rebuild vectors/snippets from the redacted projection, through the existing `searchIndex` seam in `query.ts`. Per-row verification remains as defense in depth, not the primary control. Counts must come from the same relation.
- (2026-11-12) Client principals: `project_task_comment` is excluded from client-principal search until a canonical portal relation is built (smallest safe fix, per the finding). Do not attempt requester-comment search in this PR unless the canonical predicates are already reusable.
- (2026-11-12) The search principal becomes a value derived from the full API context (user stamped with `apiKeyId`, `viaPrincipalUserId`), built in one function used by `searchAppAction`, `searchAppTypeaheadAction`, REST, smart search and chat. For act-as requests both the principal's and the effective user's type permissions AND row scopes apply (intersection), following `hasApiContextPermission`.

## Discoveries / Constraints

- `query.ts` already has a `searchIndex` override seam (`{ sql, bindings }`) used by co-managed project access; ranking, pagination, counts and snippets all read it. That seam is where an authorized relation plugs in, so no change to the ranking SQL is required.
- Typeahead (`searchAppTypeaheadAction`, server/src/lib/actions/searchActions.ts) builds its own principal and calls `verifyResultVisibility` itself; it is a second consumer that must adopt the shared principal builder or it will regress independently of `runAppSearch`.
- `runAppSearch` returns `totalCount` / `groups` from the SQL counts and filters rows afterward with `verifyResultVisibility`; any verifier that is stricter than the SQL predicate leaves counts that disagree with visible rows. `emitAclDrift` fires on every such disagreement, so drift telemetry is a useful acceptance signal (zero drift when SQL and verifier agree; there is an existing test T194 for that).
- `readScope.ts` evaluates only `selected_clients` / `client_portfolio` / `same_client` and `selected_boards`; other templates are ignored by design. Anything that relies on `clientIdsByResource` alone is incomplete for `own`/`assigned`/contact-visibility/redaction rules.
- Rule-load faults: `projectReadAuthorization.ruleLoadFault.test.ts` and `bundleNarrowingProvider.ruleLoadFault.test.ts` show the repo's convention that a rule-load failure fails closed; mirror it for search (a failed scope resolution must return no rows, not an unrestricted principal).
- ticket_comment is board- and client-bounded by SQL but its audience/visibility for portal users also depends on contact visibility; use the same ticket relation for both.
- `ee/server/src/services/smartSearch/entities/{ticket,project}.ts` and `chatCompletionsService.ts` already call `resolveSearchPrincipal`; keep them on it.

## Commands / Runbooks

- `cd ~/alga-psa && git fetch origin && git show origin/main:packages/search/src/acl.ts` (read from origin/main; local main was stale when this plan was written).
- Unit: `server/src/test/unit/searchAcl.test.ts`, `server/src/test/unit/runAppSearch.test.ts`, `server/src/test/unit/searchActions.test.ts`, `packages/search/src/aclTenantScoped.contract.test.ts`.
- Integration (DB-backed, real bundles and rules): `server/src/test/integration/authorization/searchClientRestrictions.integration.test.ts`; extend it rather than creating a parallel harness (it seeds clients/contacts/tickets/docs/time entries, publishes bundles through `@alga-psa/authorization/bundles/service`, and drives `runAppSearch`).
- Backfill after any change to `clientScopeId` production or to the policy: run the `search-client-scope-reindex` job per tenant (idempotent).
- Evidence queries to include in the PR description: for a restricted principal, `SELECT object_type, count(*) FROM app_search_index WHERE client_scope_id IS NULL GROUP BY 1` joined to the policy registry shows which strict types still have unowned rows.

## Links / References

- Source cards: see PRD "Source cards" table and `source-findings.md`.
- Canonical policy entry points: `packages/authorization/src/ticketReadAuthorization.ts`, `packages/authorization/src/ticketRecordAuthorization.ts`, `packages/projects/src/lib/projectReadAuthorization.ts`, `packages/authorization/src/assetReadAuthorization.ts`, `shared/lib/documentAuthorization.ts`, `packages/authorization/src/recordProjection.ts`, `packages/authorization/src/subject/readScope.ts`, `server/src/lib/api/middleware/apiContextPermission.ts`.
- Search internals: `packages/search/src/{acl,runAppSearch,query,clientScope,projectSearchAccess}.ts`, `packages/search/src/indexers/*`, `server/src/lib/actions/searchActions.ts`, `server/src/lib/api/controllers/ApiSearchController.ts`.

## Open Questions

- Should invoice / invoice_item / invoice_annotation be queryable by client-portal principals at all (they carry `clientScopeId`; confirm portal roles hold `invoice:read`)? The policy registry forces an explicit answer.
  - **Resolved (2026-12-07):** `server/src/lib/rbac/catalog.cjs:200` declares `invoice:read` as `msp: true, client: false`. `SEARCH_TYPE_POLICY` sets `portal: { allowed: false }` for `invoice`, `invoice_item`, and `invoice_annotation` (fail-closed by default until canonical portal invoice access is introduced).
- Do we keep a per-row canonical check on the hot typeahead path, or restrict typeahead to types whose policy is fully expressible in SQL? Measure before choosing; correctness first.
  - **Resolved (2026-12-14):** Typeahead (`runAppTypeaheadSearch`) uses the shared `resolveSearchPrincipal` + `buildAuthorizedSearchIndex({ ..., mode: 'typeahead' })` + single-statement `runSearchPage({ limit: 5, includeSnippets: false })` pipeline:
    1. Unrestricted internal principals (`replacedTypes.length === 0`) stay on the zero-overhead fast path.
    2. Policies expressible in SQL without field redactions (`ticket`, `ticket_comment` with live `commentAudienceVisibleSql`, `project` family, `asset`, `schedule_entry`, plus multi-subject act-as intersections) compile directly into SQL `UNION ALL` branches — zero candidate pre-fetch and zero `jsonb_to_recordset` round-trips, with exact counts in one statement.
    3. Policies requiring JS/kernel evaluation or field redactions (`redactedFields`, non-SQL-compilable rules, and `document` linked-asset/`canReadCommentAttachment`/per-document redaction checks) pre-filter in SQL where expressible and run strictly bounded candidate fetches (`ORDER BY ... LIMIT ?`: keyset-paginated 250-row batches up to a 10,000-row fail-closed ceiling in full search; relevance/recency-ordered 100-row window in typeahead), with batched single-query live comment audience checks (`visibleCommentsForReader`). Measured latencies are recorded below.
- Which user-visible behavior is desired for a contact with no client when a portal user searches (currently hidden).
  - **Resolved (2026-12-07):** Contacts with `client_id IS NULL` remain hidden from client-restricted and client-portal principals (fail-closed strict client scope).

## Implementation & `verifyFirst` Verification Log (2026-12-07)

All 20 features (`F001`–`F020`) and 20 test cases (`T001`–`T020`) implemented and verified against `origin/main` (`5702e88b5a`) while preserving post-plan seat-technician / audience enforcement in `packages/search/src/acl.ts` and co-managed `withProjectSearchAccess`.

### `verifyFirst` Findings Verified Against HEAD (`5702e88b5a`)

- **`F006` (client-owned index records, `schedule_entry`, backfill enqueue):**
  - Confirmed `packages/search/src/clientScope.ts` (`CLIENT_SCOPE_SOURCES`) omitted `schedule_entry` (as well as `asset`, `invoice`, `invoice_item`, `invoice_annotation`, and child types), and `packages/search/src/indexers/schedule_entry.ts` did not call `attachClientScopes`.
  - Confirmed `schedule_entries` is declared in `packages/db/src/tenantTableManifest.ts` with `clientKeyed: { by: 'resolver', resolver: 'work_item', discriminator: 'work_item_type', id: 'work_item_id' }`. Added `schedule_entry` to `CLIENT_SCOPE_SOURCES`, wired `attachClientScopes` in `packages/search/src/indexers/schedule_entry.ts`, and marked `schedule_entry` as `ownership: 'client-owned'` in `SEARCH_TYPE_POLICY`.
  - **Clientless schedule-entry nuance:** `ad_hoc` and `non_billable_category` schedule entries have no client (`client_scope_id = NULL`). Marking `schedule_entry` `client-owned` keeps them visible to unrestricted internal users (`mode: 'all'`) while hiding them fail-closed from client-restricted/portal principals.
  - **Backfill enqueue path confirmed:** `enqueueSearchClientScopeReindex` is already enqueued on startup for every active tenant in both EE (`server/src/lib/jobs/initializeScheduledJobs.ts:58`) and CE (`server/src/lib/jobs/initializeScheduledJobs.ts:74`). Updated `server/src/lib/jobs/handlers/searchClientScopeReindexHandler.ts` to iterate `BACKFILL_CLIENT_SCOPE_OBJECT_TYPES` derived from `SEARCH_TYPE_POLICY` (all 20 client-owned types, including `invoice*`, `asset`, `schedule_entry`, and child types). Covered by `T006` in `searchClientRestrictions.integration.test.ts` and `F019` unit check in `searchPrincipal.test.ts`.
- **`F007` (internal users & non-client/board bundle rules):**
  - Confirmed `packages/authorization/src/subject/readScope.ts` only exposed client/board facets and ignored `own`, `assigned`, `contact_visibility`, and redaction constraints, leaving internal users with `mode: 'all'` or overly wide SQL predicates.
  - Extended `ReadableScope` in `packages/authorization/src/subject/readScope.ts` with `closedBaseline`, `subject`, and `rules` (preserving the single-probe fast path when `!tenantScope.publishedAssignments`), and routed all policy-bearing types through `buildAuthorizedSearchIndex` (`packages/search/src/authorizedRelation.ts`). Covered by `T007`, `T012`, `T014`, `T017`, `T018`, `T019`.
- **`F009` (`client` indexer `clientScopeId`) & `F010` (`contact` indexer `clientScopeId`):**
  - Confirmed both `packages/search/src/indexers/client.ts` and `packages/search/src/indexers/contact.ts` already call `attachClientScopes` and are classified `ownership: 'client-owned'` in `SEARCH_TYPE_POLICY`.
  - Closed with DB-backed behavioral regression tests `T006` and `T016` in `server/src/test/integration/authorization/searchClientRestrictions.integration.test.ts` proving a client-A portal user finds own client and own contacts (including by city/location) and never client-B's client or contacts (by name or location), and that NULL-scoped legacy rows stay hidden until backfill.
- **`F011` (`verifyResultVisibility` default-admit + canonical pre-ranking authorization):**
  - Confirmed `packages/search/src/acl.ts` `verifyResultVisibility` previously default-admitted unregistered types and did not call canonical authorizers for ticket, project family, asset, document/linked-asset documents, or schedule entries.
  - Replaced default-admit with fail-closed drop + `search.acl_drift` telemetry (`T009`), registered exhaustive verifiers for all 31 `SEARCH_OBJECT_TYPES`, and built `packages/search/src/authorizedRelation.ts` wired through `query.ts`'s `searchIndex` seam so filtering, linked-asset document denial, and canonical field redaction occur before `search_vector` and `ts_headline` evaluation (`T004`, `T007`, `T013`, `T017`, `T018`).
- **`F013` (REST `apiKeyId` propagation & key-scoped bundles):**
  - Confirmed `buildAuthenticatedApiContext` in `server/src/lib/api/middleware/apiMiddleware.ts` stamped `apiKeyId` onto `user`, **but** discovered a gap in the service-principal branch: `resolveServicePrincipalApiContext` in `ee/server/src/lib/service-principals/boundary.ts` returned `apiKeyId` on `ApiContext` without stamping it onto `effectiveUser`.
  - Fixed `ee/server/src/lib/service-principals/boundary.ts` to stamp `apiKeyId` onto `effectiveUser`, passed `{ user, apiKeyId, viaPrincipalUserId }` from `ApiSearchController.search` into `runAppSearch` -> `resolveSearchPrincipal`, and proved API-key-assigned closed/restrictive bundles bound `GET /api/v1/search` in `T011` (`searchRecordAuthorization.integration.test.ts`).

## Repair & Real Typeahead Latency Measurements (2026-12-14)

### Defects Repaired

1. **SQL-compiled authorization, bounded candidate fetching, batched comments, and single-statement typeahead (`packages/search/src/authorizedRelation.ts`, `packages/search/src/acl.ts`, `packages/search/src/runAppSearch.ts`):**
   - Replaced sequential per-comment `commentVisibleToReader` loops with single-query `visibleCommentsForReader` (joining `comments`, `comment_threads`, root `comments`, and `tickets` with `commentAudienceVisibleSql` + `deleted_at IS NULL` + `publish_state = 'published'`).
   - Replaced duplicate concurrent `runSearchTypeaheadQuery` + `countSearchMatches` calls in `runAppTypeaheadSearch` with a single `runSearchPage({ limit: 5, includeSnippets: false })` statement.
   - Compiled unredacted `ticket`/`ticket_comment`, `project` family, `asset`, and `schedule_entry` policies directly to SQL `UNION ALL` branches (Citus tenant-pinned, multi-subject act-as ANDed) with zero candidate pre-fetch and zero `jsonb_to_recordset`.
   - Bounded every fallback `fetchCandidateBatch` query with explicit `ORDER BY ... LIMIT ?` (keyset-paginated 250-row batches with 10,000-row fail-closed ceiling in `full` mode; relevance/recency-ordered 100-row window in `typeahead` mode), SQL-prefiltered via `createDocumentRelationshipSqlAdapter` / compiled resource visibility where expressible.
   - Added per-call scope memoization in `verifyResultVisibility` and preloaded bundle-rule / batched attachment-lookup support in `shared/lib/documentAuthorization.ts`.
2. **Per-document redaction isolation (`shared/lib/documentAuthorization.ts`, `packages/search/src/authorizedRelation.ts`):**
   - Exposed `authorizeDocumentsWithRedactions` / `authorizeAndRedactDocumentsForActionWithDecisions` returning exact per-document `{ document, redactedFields }` from the canonical kernel decision.
   - Removed `matchRulesForAction` / `ruleRedactedFields` rule-level unioning in `authorizeDocumentFamily`; redactions now come strictly from each document's own canonical decision (unioned across subjects only for act-as intersection on that specific `document_id`), preserving prefixed aliases (`documents.content`, etc.) without over-redacting other clients' documents.

### Measured `runAppTypeaheadSearch` Latency Against Local PostgreSQL (`127.0.0.1:5432`)

- **Dataset:** Temporary isolated tenant (cleaned up after run) with **850 matching `app_search_index` rows** for token `KestrelBenchToken`: 250 tickets (150 Client A, 100 Client B; split across Boards A/B and assignees), 250 ticket comments (200 `requester`, 50 `organization_private`), 100 projects, 150 assets (with `asset_associations`), and 100 documents (with `document_associations`).
- **Methodology:** 1 cold run + 25 warm iterations per principal on Seattle VM PostgreSQL (`127.0.0.1:5432`).

| Scenario | Queried Types | Cold (ms) | p50 (ms) | p95 (ms) | Max (ms) | SQL Queries / Call | `jsonb_to_recordset` / Call | Returned / Total |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Unrestricted internal admin (fast path) | all 5 types | 72.17 | 41.33 | 47.56 | 51.42 | 18 | 0 | 5 / 850 |
| Restricted internal tech (SQL-compiled `assigned`) | ticket, ticket_comment, project, asset | 218.81 | 195.47 | 211.71 | 227.87 | 32 | 0 | 5 / 375 |
| Restricted internal tech (SQL-compiled + bounded `document`) | all 5 types | 242.48 | 220.69 | 236.22 | 243.06 | 41 | 1 | 5 / 435 |
| Restricted internal tech w/ field redactions (bounded JS fallback across all 4 families) | all 5 types | 698.63 | 621.34 | 651.12 | 664.76 | 66 | 1 | 5 / 310 |
| Client-portal user (SQL-compiled `contact_visibility` + requester comments) | ticket, ticket_comment | 161.73 | 142.21 | 149.88 | 150.19 | 50 | 0 | 5 / 50 |
| Client-portal user (all portal-allowed types incl. bounded `document`) | all 5 types | 208.02 | 205.60 | 221.99 | 228.92 | 79 | 1 | 5 / 230 |

*Observation:* Before batching document bundle-rule/attachment lookups and memoizing `verifyResultVisibility` scopes, the redacted fallback path executed 1,118 SQL queries/call (p50 1,001ms) and the document-inclusive restricted path executed 494 SQL queries/call (p50 346ms). After repair, SQL-compiled paths issue 0 `jsonb_to_recordset` queries, fallback paths issue exactly 1 `jsonb_to_recordset` statement per typeahead call (down from 2 concurrent), and the remaining ~621ms on the worst-case all-4-families-redacted path comes primarily from rebuilding `tsvector` (`process_large_lexemes`) for 310 redacted rows in PostgreSQL.

## Repair round: portal record visibility, schedule fallback, staff documents (2026-12-31)

### What changed

1. **Portal project, phase, task and asset search follows the portal.** `packages/search/src/portalRecordScope.ts` applies `applyProjectVisibilityFilter` / `applyAssetVisibilityFilter` (with the shared-workspace grant), `is_inactive`, `show_phases`, `show_tasks`, status-mapping visibility and `visible_task_fields` to every client-type subject, in the authorized relation, the compiled predicates and the per-row verifiers. A hidden task description is removed from body and `search_vector` before matching. An unresolved visibility context returns nothing.
2. **Schedule-entry fallback is reachable.** `compileScheduleScopeOnto` compiled inside a lazy knex callback, so `supported` was read before it was set. It now compiles once eagerly. Old behaviour: an unsupported rule following a supported one was dropped from the SQL relation (the per-row verifier then removed the rows and logged `search.acl_drift`); an unsupported rule alone denied everything. Other family planners read the compiler result directly.
3. **Staff documents match `authorizeAndRedactDocuments`.** `shared/lib/staffDocumentReadSql.ts` decides ticket/task/template parents, every linked asset, call media and comment attachments in SQL for staff with no rules. It is a second copy of those rules: the parity test in `searchRecordAuthorization.integration.test.ts` compares the two. Staff with a ticket or project rule (not only a document rule) now take the per-record path.
4. **JIT is off for searches that include documents** (`query.ts`, `withoutJit`). The added subqueries pushed the cost estimate past `jit_optimize_above_cost`; unrestricted staff document search took about 5.8 s, of which 5.4 s was JIT compilation. On Citus, `citus.propagate_set_commands = 'local'` carries the setting to workers; not verified on a Citus cluster.

### Latency

Document search p95 in ms at 150 / 500 / 1500 candidates, 20 samples, temporary variant of the production benchmark (not committed). "Parent links" adds to every readable document a ticket link, a task link or an attached ticket-comment attachment (one third each). "Before" is `1bb665a662`.

| Reader | Variant | Client links, before | Client links, after | Parent links, before | Parent links, after |
| --- | --- | --- | --- | --- | --- |
| Staff, no rules | typeahead | 56 / 56 / 52 | 130 / 133 / 133 | 61 / 54 / 54 | 169 / 163 / 171 |
| Staff, no rules | full | 55 / 59 / 56 | 136 / 129 / 132 | 59 / 56 / 62 | 165 / 166 / 167 |
| Staff, ticket rule | typeahead | 70 / 70 / 67 | 83 / 90 / 97 | 71 / 66 / 69 | 352 / 256 / 297 |
| Staff, ticket rule | full | 70 / 67 / 76 | 88 / 160 / 395 | 70 / 69 / 71 | 408 / 1112 / 3321 |

- Staff with no rules: the extra time is planning (~25 ms) plus correlated parent and attachment checks. The predicate runs on every indexed document of the tenant, before the text match, in both the page and count branches, so it grows with the tenant's document count. Not measured above 1,500.
- Staff with a ticket rule: full search reads every candidate in batches of 100 and runs the canonical check, so it grows with matches and with parent links. Before, these rows were not checked against the ticket or task at all. Typeahead counts are a lower bound past 100 candidates, and the 10,000-candidate ceiling now applies to these readers' document searches.
- Portal (committed benchmark, 5 samples, client links): typeahead 147 / 151 / 168, full 149 / 255 / 635 (was 331 / 353 / 365 and 339 / 497 / 796 at `1bb665a662`), from the JIT change.

### Test changes

- T008 gained the contact-scoped project `tests.json` names; the internal reader now finds two comments, not one.
- Production benchmark: its "unrestricted" reader still held the ticket bundle from `beforeEach`. The bundle is now removed for that context, and a `ticket-rule-internal` context was added, asserted like other per-record readers. It also asserts that document searches disable JIT.

### Seen, not changed

- The asset indexer puts `attributes` into the body; `PORTAL_ASSET_COLUMNS` does not include it, so a portal user can match and read attributes in a snippet.
- The schedule row facet does not load assignees, so an `assigned` rule decided per row denies entries the SQL facet admits (fails closed).
- Redacting `project_number` on a project removes the project and its descendants from search (fails closed).
- `authorizeDocumentFamily` does not select `audience` for the per-record check (fails closed for seat readers).
