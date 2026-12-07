# PRD: Authorize ticket bundle reads, mutations, search and propagation against record-level scope

- Slug: `2026-11-12-security-ticket-bundles-authz`
- Date: `2026-11-12`
- Status: Draft
- Standards: `docs/AI_coding_standards.md`. Use existing shared helpers/components; do not add near-duplicates.
- Companion files: `features.json` (one feature per finding plus shared infra), `tests.json`, `SCRATCHPAD.md`
  (status of each finding on main), `source-findings.md` (verbatim source cards, do not edit).

## Summary

Ticket bundles (a master ticket with child tickets, optionally in `sync_updates` mode) are handled by a family of
server actions, REST handlers and derived-mutation helpers. All of them check only coarse RBAC
(`ticket:read` / `ticket:update` / `ticket:create`) and then act on caller-supplied or relationship-derived ticket
ids with tenant-scoped queries. The record-level authorization kernel (client, board, assignee, bundle narrowing,
portal visibility, API-key rules, field redaction) is never consulted for the *other* tickets a bundle operation
reads or writes. Result: a principal restricted to some clients/boards can read, enumerate, attach, detach,
reopen and mass-update tickets they are not allowed to see.

This plan consolidates nine security follow-up cards (11 findings) into one project that fixes the class with a
small shared mechanism instead of eleven per-handler patches.

## Problem

Eleven findings, grouped by failure mode (details and evidence in `source-findings.md`):

1. Propagation fan-out writes without authority over each child.
   - F002 `propagateBundleMasterStatus` (server actions) and F006 `TicketService.update` (REST): authorizing the
     master is enough to change status/priority/assignee/closure on every child, including hidden ones.
   - F003 `maybeReopenBundleMasterFromChildReply`: a reply on a child the commenter can see reopens a master the
     commenter has no authority over (portal, REST and MSP comment paths).
2. Bundle mutations without per-ticket update authorization.
   - F008 `bundleTicketsAction` (and its sibling actions) and F010 REST `bundleTickets` (plus add-children, unbundle,
     promote, settings, remove-child; remove-child also ignores the path master id).
3. Bundle reads/lookups without per-ticket read authorization.
   - F001 `getBundleMasterClosedContextAction`, F004 `TicketService.getBundle`, F007 `ApiTicketController.getBundle`.
   - F005 `findTicketByNumberAction` (also accepts `%`/`_` wildcards), F009 `searchEligibleChildTicketsAction`
     (tenant-wide search, client principals allowed, wildcard enumeration).
4. Create-from-asset without asset access: F011 `ApiTicketController.createFromAsset`.

## Goals

- Every bundle read, lookup, search, mutation and derived mutation evaluates the record-level decision for every
  ticket it exposes or writes, using the same kernel as the rest of the ticket surface.
- Bundle mutations and propagation authorize the complete write set (master plus every affected child) inside the
  transaction, before any write, and reject atomically if any member is denied.
- Hidden tickets are indistinguishable from missing ones on read/lookup surfaces (no existence, number, title,
  client, status or count oracle).
- One policy shared across MSP actions, REST and client-portal callers for the derived reopen mutation.
- `createFromAsset` requires asset read access (RBAC and record decision) and derives client/profile from the
  authorized asset in one transaction.

## Non-goals

- Redesigning the authorization kernel, bundle narrowing rules or RBAC catalog.
- Changing bundle product behavior (modes, close rules, closed-master choices) for authorized callers.
- Authorization of unrelated ticket sub-resources (comments, checklists, links) except where a bundle helper writes
  into them (see F022, verify-first).
- Production-readiness extras (metrics, audit-log additions, feature flags).
- Retrofitting system actors (auto-close job, workflow engine): they remain exempt, as they are for the existing
  collaborator gate.

## Users and Primary Flows

- Restricted MSP technician (own tickets / selected boards / selected clients) using ticket detail, bulk-bundle
  dialog and the ticket list: bundling, adding children, promoting, changing mode, status changes on masters.
- Unrestricted MSP user / admin: all flows keep working unchanged.
- Client-portal contact: replies on their own ticket, which may be a bundle child; must not be able to affect or
  learn about other clients' masters.
- API-key integrations (REST `/api/v1/tickets/...`) with bundle assignments that restrict read/update by client,
  board or assignee, or redact fields.

## Shared mechanism

Three small pieces, layered so surfaces compose them instead of re-deriving checks.

### 1. Set-oriented ticket authorization (`@alga-psa/authorization`)

Add a helper next to `authorizeTicketRecordAccess` (do not fork it), shaped roughly as:

- Input: `{ trx, tenant, ticketIds | ticketRows, action: 'read' | 'update', decider, lock? }`.
- Loads the rows with one query (ordered by `ticket_id`; optionally `FOR UPDATE` in that deterministic order so the
  decision applies to the exact rows the write will modify), builds the authorization context once, and evaluates
  every row.
- Returns per-row decisions plus helpers: `assertAllAllowed` (rejects atomically; unauthorized and missing ids
  produce the same not-found error, matching `authorizeTicketRecordAccessConcealed` with `conceal: 'all'`) and
  `filterAllowed` (for read projections).
- The per-row `decider` is pluggable because there are two legitimate decision sources: the MSP/portal kernel
  decider (`authorizeTicketRecordAccess` semantics) and the REST decider (`authorizeApiResourceAction` /
  `authorizeApiResourceRead` with `apiKeyId`, which also yields redacted fields). Both already exist; the helper only
  batches and orders them.

### 2. Propagation planner + write-set guard (`ticketBundleUtils.ts`)

Extract the affected-set derivation that `previewBundleStatusPropagation` and `propagateBundleMasterStatus` each
re-derive into one planner, `planBundlePropagation(trx, tenant, masterId, updateData, previousStatusId)`, returning
`{ settings, crossesBoundary, writeSet }` where `writeSet` is exactly the child rows the engine would write
(legacy non-boundary path: every child; boundary path: the affected subset). Then:

- Preview, preflight and engine all use the planner (so what is authorized is what is written). Preview therefore
  applies the same write-set authorization as the engine: for a restricted actor, the preview write set equals the
  authorized engine write set, and a preview of a propagation the actor could not execute is denied (same error as
  the engine), not a partial list. Read scoping of preview children (F018) applies on top for the read-only
  preview action.
- `BundleStatusPropagationContext` gains an `authorizeChildren(writeSet)` callback (generalizing the existing
  `collaborator` flag, which becomes "always denied"). It runs after planning and before any write.
- Callers that have a human principal run a preflight with the same planner *before* the master row is written
  (`TicketService.update` writes the master first today), then the engine re-checks against the rows it loads under
  `FOR UPDATE` (deterministic order) so a child added concurrently cannot slip between decision and write.
- `isSystemActor` callers (auto-close) bypass the callback; collaborator edits stay refused.

### 3. Read scope for bundle lookups (`@alga-psa/authorization` or tickets lib)

One builder that, for a principal, returns either a SQL narrowing function (via
`compileTenantScopedResourceReadAuthorizationSql` + `createTicketRelationshipSqlAdapter`) or `null` when the policy
cannot be represented in SQL or carries field redactions, in which case callers use the kernel per row. The same
shape is currently written twice (`applyTicketReadAuthorizationSql` in optimizedTicketActions.ts and the list helper
at the top of ApiTicketController.ts); this work consolidates it and reuses it for search and bundle views.
Narrowing is applied in SQL *before* ordering and `LIMIT`, so hidden rows cannot starve a page.

## Per-area fix approach

### A. Server actions (`packages/tickets/src/actions/ticketBundleActions.ts`)

- Internal-only gate: every bundle-management action (`findTicketByNumber`, `searchEligibleChildTickets`, bundle,
  add-children, promote, settings, remove-child, unbundle, previews, closed-context, master-status) rejects client
  principals (`isMspPrincipalUserType`). Verified: the only callers are MSP UI (TicketDetails, BulkBundleDialog).
- Mutations (F008 + siblings, F015, F019): inside the transaction and before any invariant check or write, resolve
  the whole member set (master, supplied children, and for promote/settings/unbundle/remove-child the current
  master and all existing children the operation rewrites or closes) and require `update` on every member (plus
  `read`, as the REST and asset paths do). Unauthorized and missing members return the same not-found result, so
  attach failure codes (`child_not_found`, `already_bundled`, `children_are_masters`) cannot be used as an oracle.
- Reads (F001, F018): authorize the master (`read`, concealed) before deriving context; scope child counts and
  preview children to readable children. A hidden master yields the same "Master ticket not found" as a missing one.
- Lookup (F005): resolve the candidate inside the transaction with an exact, case-insensitive match (no ILIKE
  metacharacters), authorize with `authorizeTicketRecordAccessConcealed` action `read`, return `null` for both
  missing and unauthorized, and return only the fields the UI uses.
- Search (F009): compile ticket `read` narrowing into the query before order/limit; escape `%`, `_`, `\` in the
  search term (one shared `escapeLike`, not a fourth copy). Final attach still re-authorizes `update`
  authoritatively.

### B. REST (`ApiTicketController.ts`, `TicketService.ts`)

- `getBundle` (F004, F007): authorize and project the seed ticket, master and every child with the REST read
  decider; SQL narrowing before selecting members, kernel fallback for unsupported policies and field redaction;
  hidden members and their identifiers are omitted, role/children/settings computed from visible members only.
  Hidden members are never selected (SQL path) nor counted; the SQL-narrowed path and the kernel fallback must
  produce identical member sets for the same policy.
  Seed unreadable: 404 shaped like a missing ticket.
- Mutations (F010, F016, F017): each handler runs the set guard with the REST update decider inside the service
  transaction (atomic with the write). `removeBundleChild` binds to both the path master id and the child id (404
  when the child does not belong to that master).
- `TicketService.update` (F006): the existing single-row `options.authorize` hook is generalized so the controller
  also supplies a write-set decider; the planner runs before the master write; no master or child write unless every
  decision allows. Cover `PUT /tickets/{id}`, `/status` and `/assignment`.
- `createFromAsset` (F011): add `asset:read` RBAC at the controller and, in the service transaction, load the asset
  through `loadReadableAssetById` (null when missing or unreadable, same 404 for both); derive ticket client and
  billing profile from the authorized asset rather than trusting independently supplied ids; create ticket and
  `asset_associations` row in that one transaction.

### C. Derived reopen (F003)

`maybeReopenBundleMasterFromChildReply` takes the verified actor authorization context (user/principal plus
decider). Before `reopenBundleMasterOnly` it requires `ticket:update` on the master (record-level decision, not
merely `read`) for every non-system principal: internal, REST and client. There is no client-principal carve-out:
a master that is merely readable under portal visibility is NOT reopened. A denied reopen is skipped, never an
error: the reply that triggered it must still succeed. All callers (client portal, MSP comment actions, optimized
comment path, REST comment) pass the context; system callers pass an explicit system marker. Consequence: portal
replies on a bundled child do not reopen an MSP-owned master unless the contact holds `ticket:update` on it
(see OQ1).

## Ordering and risk notes

- Land the shared helper and planner first (F012-F014); everything else is wiring plus tests. Wiring can be one PR;
  keep the diff reviewable by landing the planner extraction as a no-behavior-change commit first (existing
  preview/engine tests must pass unchanged).
- Behavior change for restricted users only: a master status change that previously "worked" while silently
  rewriting hidden children now fails with a clear permission error. Unrestricted users are unaffected. Document in
  the error message that bundle workflow edits need authority over every child (the collaborator path already uses
  this wording: `Shared bundle workflow edits require authority for every child ticket`).
- `TicketService.update` currently writes the master before propagation; the preflight must run before that write
  (rollback also protects, but the card requires no writes on denial and downstream publications must not queue).
- Locking: `FOR UPDATE` on master and children in `ticket_id` order everywhere to avoid deadlocks with concurrent
  bundle edits. Check interplay with the existing `forUpdate()` on the master in `TicketService.update`.
- Auto-close and workflow-engine propagation must keep working (system actor exempt). Test it.
- No migrations expected. If SQL narrowing needs an index for `master_ticket_id`, verify first (it is already used
  in child lookups); do not add one speculatively.
- Citus: all new queries stay tenant-scoped via `tenantDb(...)`; no `now()` in CASE/COALESCE.
- Existing UI expectations: BulkBundleDialog and TicketDetails treat action errors via
  `isReturnedActionError`; keep the `TicketActionError` shape for new denials (`ticketActionErrorFrom`).
- Every finding is a judgment with evidence, not proof. For each feature the implementer confirms the defect by
  reading the code on the branch, then either (a) fixes it and adds a regression test that fails without the fix,
  or (b) records why it is not real (file:line facts) in the PR and in `SCRATCHPAD.md`. Features marked
  `verifyFirst` must be re-confirmed and closed with evidence even if they look already fixed.

## Requirements

### Functional Requirements

See `features.json` (F001-F022). Summary by area: set-authorization helper (F012), read scope (F013), propagation
planner/guard (F014), MSP bundle actions (F001, F005, F008, F009, F015, F018, F019, F020, F021), REST bundle
reads/mutations (F004, F007, F010, F016, F017), propagation callers (F002, F006), derived reopen (F003),
create-from-asset (F011), adjacent comment-mirror write set (F022).

### Non-functional Requirements

- Authorization decisions use a single kernel evaluation per principal per request (context built once per set).
- Hidden/missing indistinguishability on read and lookup responses (status code, message, timing not required).
- Deterministic lock order; no new cross-tenant query paths.

## Data / API / Integrations

- No schema changes. Tables touched read-only for decisions: `tickets`, `ticket_bundle_settings`,
  `ticket_bundle_status_propagations`, `assets`, `asset_associations`.
- REST response shape for `GET /api/v1/tickets/{id}/bundle`: unchanged fields; hidden members omitted; see OQ2 for
  the hidden-master identifier.
- New REST failures: 403/404 on bundle mutation handlers when any member is out of scope; 404 for hidden seed on
  bundle read.

## Security / Permissions

- Coarse RBAC stays as the first gate; record-level kernel decision is added for every touched ticket.
- API keys: decisions evaluate the key's own bundle assignments (`apiKeyId`) and field redactions, not only the
  acting user's.
- Principal separation: bundle management is internal-only on the server-action surface.

## Observability

Out of scope.

## Rollout / Migration

Single release, no flag. Behavior only tightens for restricted principals. Release note: bundle workflow edits and
bundle management now require authority over every member.

## Open Questions

- OQ1 (resolved default: strict, no carve-out): the derived reopen applies the source card's rule exactly, one
  shared policy for portal, REST and MSP callers: `ticket:update` on the master, evaluated for the verified actor.
  Client principals do not normally hold `ticket:update` on MSP-owned masters, so portal replies stop reopening
  masters (the reopen is skipped, the reply still saves). This is a deliberate product consequence for
  `reopen_on_child_reply` on the portal path. A weaker rule (client principal may reopen when the master is merely
  readable under portal visibility) is NOT part of this plan. It may be added only as an explicit,
  captain-approved exception, in which case a separate feature and a separate test must pin it (read-only-visible
  master reopened only for the approved client case, cross-client master never reopened). Surface the consequence
  in the PR for captain confirmation.
- OQ2: REST bundle view when the master is hidden but the seed child is readable: return `master: null` and null the
  `master_ticket_id` (default) vs. keep the id. Default omits it (the finding calls out leaking identifiers).
- OQ3: should list rows hide `bundle_master_ticket_number`/`master_ticket_id` for an unreadable master? Default:
  out of scope here unless the implementer confirms it discloses a title/number the principal cannot read.

## Acceptance Criteria (Definition of Done)

- For each of the 11 findings: either a fix with a regression test that fails without it, or a recorded refutation
  citing file:line. `verifyFirst` items are explicitly closed with evidence.
- A principal restricted by bundle narrowing cannot: read context/previews/views for hidden bundle members; look up
  or search hidden tickets (wildcards included); attach/detach/promote/reconfigure bundles containing hidden
  tickets; change status/priority/assignee on a master whose children include a hidden ticket; reopen a master it
  has no authority over by replying on a child.
- All bundle mutations are atomic: on any denial, no master or child row changes and no publications are queued.
- Authorized flows (unrestricted users, system auto-close, fully in-scope bundles) behave exactly as before; existing
  bundle suites pass.
- `createFromAsset` fails (and writes nothing) for callers without `asset:read` or without record access to the
  asset.
- `createFromAsset` ignores (or rejects) any caller-supplied client_id/profile/contact that conflicts with the
  authorized asset (T014), and ticket plus `asset_associations` creation roll back together when the association
  insert fails (T015).
- `grep -rn "LEVERAGE: pattern ticket-read-sql-scope"` markers are either resolved by the consolidation or left in
  place deliberately.

## Source cards

| Card id | Original title | Original PR |
|---------|----------------|-------------|
| `b1da4902-c9b9-5d35-91a4-84b1a25b4ed3` | Security: authz in getBundleMasterClosedContextAction | #4298 |
| `009444c3-39a5-5ef7-85aa-2c081e98ead3` | Security: 2 findings in ticketBundleUtils.ts | #4292 |
| `6257f826-30bc-5972-9616-e5906a53b2f1` | Security: authz in getBundle (TicketService) | #4292 |
| `447bfa56-d394-5b0f-8d3f-0f4b52a1a35c` | Security: authz in findTicketByNumberAction | #4091 |
| `1a17c62a-66a9-5474-b76d-4a1e5af3bb87` | Security: authz in update (TicketService) | #4010 |
| `42842c74-d11e-5ed9-8822-a3dce613a533` | Security: authz in getBundle (ApiTicketController) | #4010 |
| `2720ea04-4028-5ab9-af8b-584a1449bc7c` | Security: authz in bundleTicketsAction | #4029 |
| `9de8b91f-0ab4-52c0-ac42-b4e5db9e55b0` | Security: authz in searchEligibleChildTicketsAction | #4025 |
| `6fa7831b-83a0-59b9-a41f-94eb6f134e1f` | Security: 2 findings in ApiTicketController.ts | #4023 |
