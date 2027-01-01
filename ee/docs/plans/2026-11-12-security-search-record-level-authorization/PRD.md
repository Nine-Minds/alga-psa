# PRD — Enforce record-level and client-scope authorization in global and REST search

- Slug: `2026-11-12-security-search-record-level-authorization`
- Date: `2026-11-12`
- Status: Draft
- Standards: `docs/AI_coding_standards.md`. Reuse the existing authorization kernel, bundle provider, record-projection helpers and search seams; do not add near-duplicates.

## Summary

Global search (`searchAppAction`, typeahead, the REST endpoint `GET /api/v1/search`, smart search and the chat search tool) reads one shared index, `app_search_index`, and decides visibility from a coarse permission string plus a client scope column. Application read paths for the same records enforce much richer policy (authorization bundles, portal contact and board visibility, field redaction, per-key and act-as principals). The gap lets a caller read titles, subtitles, snippets, URLs and counts of records their normal screens would refuse.

This plan consolidates ten security follow-up cards (11 findings) that are all facets of that one gap into a single project. The fix is one mechanism applied consistently, not eleven patches: an exhaustive per-type search policy registry that drives permission filtering, bundle resolution, SQL predicate compilation and result verification, with fail-closed defaults and an authorization-aware relation for policy the index cannot express.

## Problem

Observed gaps (each is a judgment with evidence, see "Per-area fix approach" and the feature list for the exact locations):

1. Client-owned restriction does not cover every type. A selected-clients bundle admits NULL-owner rows of types absent from the hand-maintained strict list (assets with no client). A closed bundle does not deny types missing from the resource map (invoices, invoice items, invoice annotations and others are unrestricted).
2. Ticket search enforces only a client set and a board set. Portal contact-scoped visibility, bundle rules beyond client/board, and ticket read field projection are not applied to search hits, comments or counts.
3. The "internal user means unrestricted" shortcut has been replaced by a client/board readable-scope resolver, but rules the index cannot express as a client or board set (own, assigned, redactions) are still ignored, and verifiers for project, asset, document and their descendants check only client ownership, while any type without a verifier is admitted by default.
4. Client-portal principals can query internal-only project task comments through the permission and client-scope gate alone.
5. Index rows whose owner is derivable (clients, contacts, interactions, time entries, schedule entries, documents) historically carried no client scope, so scoped principals saw other clients' profile data. Most of this is fixed on main; residuals must be confirmed and closed.
6. The REST endpoint passes only the effective user into search. For an act-as request, the service principal's own permissions and row scope are never intersected with the borrowed human's, and the principal-specific (API key) bundle assignments must reach the subject used by search.

## Goals

- A single, exhaustive, compile-time-checked search type policy registry that is the only place a type's resource, ownership, permission gate, portal eligibility and record authorizer are declared; existing lists and maps derive from it.
- Fail closed everywhere: unclassified type, missing authorizer, closed-baseline bundle that does not name the type's resource, unresolvable scope, unknown owner under a client restriction -> no rows and no counts.
- Row-level policy beyond a client/board set is enforced before ranking, pagination, counts and snippet construction (authorized relation), reusing the canonical decision code (ticket read scope, project read decider, asset read, document authorization, record projection), with redaction applied before search vectors and snippets are built.
- One principal for search, built once from the full authenticated context (user, API key, act-as principal), used by the server action, typeahead, REST, smart search and chat. Act-as intersects both subjects' type permissions and row scopes.
- Client-portal principals cannot search internal-only project task comments.
- Complete the client-scope coverage for owner-derivable types and make the backfill reliable and repeatable.
- Behavioral regression coverage through both the server action and the REST endpoint.

## Non-goals

- Redesigning the search index schema, ranking, tokenization or the smart-search scoring pipeline.
- Changing what the canonical read paths allow; search must follow them, not redefine them.
- Adding a new search product surface, new indexed types, or new permissions.
- Requester-visible task-comment search for portal users (deferred until a canonical portal relation exists; see open questions).
- Operational/observability add-ons beyond what already exists (the existing `search.acl_drift` signal is reused, not extended).

## Users and Primary Flows

- MSP technician with coarse resource read permission narrowed by an authorization bundle (selected clients, selected boards, own/assigned, redactions, closed baseline) searching in the app.
- Client-portal user searching from the portal; must see only their own client's data and only portal-visible tickets.
- API caller using a user-owned or key-assigned API key, or a service principal acting as a human, calling `GET /api/v1/search` (also reached by MCP).
- Internal consumers of the index (typeahead, smart search, chat search tool) that must stay consistent with full search.

## UX / UI Notes

No new UI. Behavior changes are subtractive: some hits, snippets and group counts disappear for callers who were over-served. Type facet counts must match the rows a caller can actually open. A type that is not searchable for a principal is omitted from results and from the group counts, not shown as zero-with-error.

## Requirements

### Shared mechanism

`packages/search` gains `SEARCH_TYPE_POLICY: Record<SearchObjectType, SearchTypePolicy>` (exhaustive, so adding an object type without classifying it fails to compile). A policy entry declares:

- `resource`: the canonical authorization resource whose read decision governs the type (ticket, project, asset, document, client, contact, interaction, time_entry, invoice, contract, ...), or an explicit `none` with a stated reason for reference data.
- `ownership`: `client-owned` (a non-null client scope is required to match a client restriction; NULL is "unknown owner" and never matches) or `not-client-owned` (the type is not narrowed by client sets).
- `permission`: the coarse permission(s) gating the type (replaces `TYPE_REQUIRED_PERMISSION`).
- `portal`: whether client-portal principals may query the type at all, and under which extra predicate.
- `authorize`: the record authorizer: `permissionOnly` (explicit, for reference data), `clientOwned` (manifest-resolved owner check, as today), or a canonical adapter (ticket, project family, asset, document) that produces both a SQL relation or readable-id set and a per-row decision.

Derivations (no second lists): `STRICT_CLIENT_SCOPE_OBJECT_TYPES`, `SEARCH_TYPE_RESOURCE`, `SEARCH_CLIENT_RESOURCES`, `TYPE_REQUIRED_PERMISSION` and the verifier map are generated from or validated against the registry; a unit test asserts there is no type present in one but not the others. Under a closed baseline, a resource the bundle does not name yields an empty client set for that resource's types (deny-all) rather than "no restriction".

### Authorized relation (policy the index cannot express)

For types where the decision depends on more than a client/board set (ticket and ticket_comment; asset; project, phase, task; document and linked-asset documents), the principal's search index relation is built as a relation joined to the canonical readable set and passed through the existing `searchIndex` seam in `query.ts`, so ranking, pagination and counts see only authorized rows. Redactions use `recordProjection` to null or neutralize masked fields and the vector is rebuilt from the masked projection before ranking (the pattern `projectRelation` already uses for co-managed workspaces). Where the canonical decision cannot be compiled to SQL, the readable id set for the candidate rows is computed with the canonical per-row kernel path and applied before ranking, as `narrowTicketQueryToReadable` does. Per-row verification stays as defense in depth.

### Search principal

One function builds the search principal from the full API/session context: the effective user (stamped with `apiKeyId`), the optional via-principal for act-as, resolved type permissions for each, and the readable scope for each. For act-as, the effective permission set is the intersection and the row scope is the intersection of both subjects' scopes. `resolveClientAccess`, `resolveSearchPrincipal`, `resolveSearchAclPrincipal`, the server action, typeahead, REST, smart search and chat all call it. A scope that cannot be resolved (rule-load fault) fails closed.

### Per-area fix approach

Labels below are the feature ids in `features.json` (not the finding numbers in `SCRATCHPAD.md`, which number the source findings separately).

- Asset (feature F003): `asset` is client-owned under the registry; unassigned assets are hidden from any selected-clients restriction; the asset authorizer runs the canonical asset read decision on the current source record (not just the index scope).
- Unmapped types and closed bundles (feature F004): every type is in the registry; invoice, invoice_item and invoice_annotation map to the invoice resource and are client-owned; closed bundles deny resources they do not name. A test iterates every `SEARCH_OBJECT_TYPES` entry under a closed bundle and asserts none is returned.
- Ticket and ticket comment (features F005, F015): build the canonical authorized-ticket relation from `createTicketReadScope` / `narrowTicketQueryToReadable` (portal contact visibility, board visibility groups, bundle rules) and apply it to ticket and ticket_comment hits and counts; apply the ticket field projection so snippets and titles do not restore redacted fields. Remove the `LEVERAGE: friction portal-ticket-policy-in-search` marker once done.
- Client-owned types (features F006, F009, F010, F019): clients, contacts, interactions, time entries and documents already derive scope from the tenant table manifest; extend the same mechanism to schedule entries where an owner is derivable, keep `client`/`contact` strict with registered verifiers, and make the backfill job cover every type the registry marks client-owned, enqueued for every tenant and idempotent.
- Internal bundle scope (features F007, F011, F016, F017, F018): the `mode: all` shortcut stays gone; `resolveClientAccess` becomes a thin reader of the shared principal; row policy beyond client/board is enforced by the authorized relation; `verifyResultVisibility` drops rows whose type has no authorizer instead of admitting them; project, project_phase, project_task, project_task_comment, asset and document authorizers call the canonical decision code (project read decider, asset read, document authorization including linked-asset documents).
- Project task comments (feature F008): exclude `project_task_comment` from client-principal search; tighten the verifier to require an internal principal (or the portal predicate if later introduced). Native task comments remain internal-only.
- REST principal (features F012, F013, F014, F020): the controller passes the full authenticated context; act-as intersects both subjects; the API key's own bundle assignments reach the subject (verify the `apiKeyId` stamping already on main, add the regression test, fix any branch that loses it, such as the service-principal context).

### Non-functional Requirements

- Authorization must be decided before ranking, pagination and counts for policy-bearing types; filtering output afterward is not accepted for those types.
- No new unbounded per-request queries: the tenant-with-no-published-assignment fast path (one cached probe, `mode: all`) must remain a single probe for unrestricted tenants.
- A restricted principal's typeahead stays within the existing latency envelope; measure before choosing per-row vs SQL for a type.

## Data / API / Integrations

- No schema change expected. `app_search_index.client_scope_id` already exists; reindex/backfill updates data only. If a migration is needed it must follow the Citus guidance in `citus-migration-gotchas` (index data is tenant-distributed; avoid cross-shard unique/now() pitfalls).
- REST contract unchanged except that previously over-returned records are absent. Update the OpenAPI route description (`server/src/lib/api/openapi/routes/search.ts`) to state that results are the intersection of the effective user and the calling principal.
- Shared module surface changes in `packages/search`; callers in `server/src/lib/actions/searchActions.ts`, `server/src/lib/api/controllers/ApiSearchController.ts`, `ee/server/src/services/smartSearch/*`, `ee/server/src/services/chatCompletionsService.ts`.

## Security / Permissions

This whole plan is a permission project. Invariants:

1. A caller never receives a title, subtitle, snippet, URL, parent id or count derived from a record the canonical read path would refuse them, or from a field it would redact.
2. Client-portal principals are limited to their own client's data and to portal-visible tickets; internal-only content is never returned to them.
3. A principal acting as another user can never exceed the intersection of the two.
4. Absence of a policy decision is a deny.
5. No result leaks through ranking order, pagination boundaries or counts.

## Observability

Reuse existing `search.acl_drift`. A restricted-principal run of the regression suite should report zero drift (SQL and verifier agree).

## Rollout / Migration

- Order: (1) registry plus derivations with no behavior change (all existing tests still green); (2) fail-closed defaults (unmapped types, verifier default-admit, closed bundles); (3) principal builder and REST/act-as; (4) authorized relations per policy-bearing family (ticket first, then project family, asset, document); (5) client-scope completion and backfill; (6) project_task_comment portal exclusion. Each step is independently shippable.
- What could break legitimate callers: technicians whose searches were over-served will see fewer results and smaller counts (intended); typeahead on policy-bearing types may be slower if it needs the per-row path; unassigned assets and contacts with no client disappear from client-restricted users' results; portal users lose project_task_comment hits. Document these in the PR.
- Backfill: re-run the idempotent client-scope backfill per tenant after deploy; until it runs, strict types with NULL scope are hidden from restricted principals (fail closed), so the order of deploy vs backfill is safe.
- No feature flag requested.

## Source cards

| Card id | Original title | Original PR |
| --- | --- | --- |
| `6839068b-e8c8-58c6-bc96-0115965c546d` | Security: 2 findings in acl.ts | #4297 |
| `41016742-c4d7-5fbc-88ba-fd290adc0986` | Security: authz in ticketVisibleToPrincipal | #4298 |
| `b04ec46a-8f37-5add-9424-4f332163741c` | Security: authz in aclPredicateSql | #4282 |
| `07c462ff-b292-5128-b29f-5d197f528481` | Security: authz in resolveClientAccess | #4281 |
| `450c93d7-70fe-58fb-8c4e-8049b39856c9` | Security: authz in projectTaskCommentIndexer | #4055 |
| `683d6ed3-3733-569e-83a3-d6bf292ad5bc` | Security: authz in toSearchDoc (client indexer) | #4121 |
| `07455368-7149-5993-a8a8-a278167bb71c` | Security: authz in toSearchDoc (contact indexer) | #4121 |
| `2b2f638a-1941-5b1c-8c03-0fa14440df56` | Security: authz in verifyResultVisibility | #4038 |
| `5dda213a-bfbe-5b51-a215-eee29c1b0aeb` | Security: authz in search | #4067 |
| `27b2ebaf-2ce9-5bef-958b-e5c310940d4c` | Security: authz in ApiSearchController.search | #4297 |

Verbatim source text is in `source-findings.md` (do not edit). Per-finding status as of `origin/main` on 2026-11-12 is in `SCRATCHPAD.md`; the local checkout was stale when the plan was written.

## Implementer protocol

Every finding is a judgment with evidence, not proof. For each feature, the implementer confirms by reading the code on current `origin/main`, then either (a) fixes it and adds a regression test that fails without the fix, or (b) records why it is not real, with a file:line fact, and surfaces it to the reviewer. Features marked `verifyFirst` appear already fixed or partly fixed on main; they are kept, not dropped: re-confirm with a behavioral test and close with that evidence. Do not mark a feature implemented without its covering test.

## Open Questions

- May client-portal principals query invoice, invoice_item and invoice_annotation (and under which predicate)? The registry forces an explicit answer; default to deny-for-portal until confirmed.
- Typeahead: per-row canonical check for non-expressible policy vs restricting typeahead to SQL-expressible types. Decide with measurements.
- Contacts with no client: hidden from every client-scoped principal today; confirm that is the desired product behavior.
- Requester-visible task-comment search for portal users: out of scope here; if wanted, it needs its own plan built on the canonical portal project/task/audience predicates.

## Acceptance Criteria (Definition of Done)

1. Every `SEARCH_OBJECT_TYPES` entry is classified in `SEARCH_TYPE_POLICY`; adding an unclassified type fails type-check, and a unit test proves all derived lists agree with the registry.
2. Under a closed bundle that names only ticket read, no row of any other type is returned by full search, typeahead or REST (iterate all types).
3. A selected-clients restricted internal user cannot find an unassigned asset, an asset of another client, or a no-client strict-type record, and canonical asset read agrees.
4. Through both the server action and `GET /api/v1/search`, a restricted internal user cannot find tickets, ticket comments, projects, phases, tasks, assets or documents the canonical read path denies, nor a redacted field's content through title, subtitle, snippet or rank; counts equal visible rows (zero `search.acl_drift`); redactions are applied before search vectors and snippets are built for tickets, ticket comments, assets, projects and documents.
5. A portal user cannot find hidden same-client (contact-scoped or board-hidden) tickets or their comments, other clients' clients/contacts, or any project_task_comment; they can find their own client and visible tickets.
6. REST: a zero-permission service principal acting as a privileged human receives no results, and a principal with some grants but a narrower row scope than the human is bounded by that narrower scope; a key assigned a closed or restrictive bundle receives only what that bundle permits; a user-owned key behaves as before.
7. The server action, typeahead, REST, smart search and the chat search tool share one principal builder, each verified by a test.
8. Every source finding is either fixed with a failing-without-the-fix regression test, or refuted with file:line evidence recorded in `SCRATCHPAD.md`.
9. The client-scope backfill covers every registry client-owned type, is idempotent, and its enqueue path is confirmed.
