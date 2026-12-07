# Scratchpad: Ticket bundle authorization (reads, mutations, search, propagation)

- Plan slug: `2026-11-12-security-ticket-bundles-authz`
- Created: `2026-11-12`
- Source cards: see `source-findings.md` (verbatim, lossless) and the "Source cards" table in `PRD.md`.

## What This Is

Working memory for the implementation. Append and curate. The source findings were written against earlier
merge commits; this file records what `main` (88c634d5b5 at planning time) actually looks like.

## Status of every finding on main (planning-time read, read-only)

All 11 findings are still present on main. Line numbers have moved; the table gives current locations.
Every finding keeps its own feature in `features.json`; those marked `verifyFirst` must be re-confirmed
by the implementer anyway (a finding is a judgment, not proof).

| # | Feature | Fingerprint | Status on main | Current location |
|---|---------|-------------|----------------|------------------|
| 1 | F001 | ticketBundleActions.ts#getBundleMasterClosedContextAction | Present. Only coarse `hasPermission(ticket, read)`; master loaded by tenant+id in `getBundleMasterClosedContext`; no row authorization. Child count (`openBundleChildrenCount`, shared/lib/ticketCloseRules/index.ts:68) is unscoped on main. | ticketBundleActions.ts:384-419; ticketBundleUtils.ts:117-175 |
| 2 | F002 | ticketBundleUtils.ts#propagateBundleMasterStatus | Present. Callers authorize only the master (`authorizeTicketRecordAccess` at optimizedTicketActions.ts:2566). Engine loads/updates every child (legacy path ~1411-1470, boundary path ~1497-1560). Only guard is `assertBundlePropagationAuthority` (collaborator flag) in lib/ticketBundlePropagation.ts:101. | ticketBundleUtils.ts:1359-1610; caller optimizedTicketActions.ts:3229 |
| 3 | F003 | ticketBundleUtils.ts#maybeReopenBundleMasterFromChildReply | Present. No actor authority check before `reopenBundleMasterOnly`. Callers: client-portal client-tickets.ts:758, commentActions.ts:552, optimizedTicketActions.ts:3551, TicketService.ts:3149. | ticketBundleUtils.ts:199-343 |
| 4 | F004 | TicketService.ts#getBundle | Present. Resolves master and all children with no record-level read decision. | server/src/lib/api/services/TicketService.ts:4243-4290 |
| 5 | F005 | ticketBundleActions.ts#findTicketByNumberAction | Present. `ilike` on raw input (wildcards work), no row authorization. UI caller (TicketDetails.tsx:~3404) comments "exact ticket number". | ticketBundleActions.ts:213-235 |
| 6 | F006 | TicketService.ts#update | Present. `options.authorize` runs once on `currentTicket` (TicketService.ts:~2162-2171); `propagateBundleMasterStatus` called at ~2492 without child authorization. Note the master row is written BEFORE propagation, so the guard must run pre-write. | TicketService.ts:2145-2520 |
| 7 | F007 | ApiTicketController.ts#getBundle | Present. Only `checkPermission(read)`; no `assertTicketReadAllowed`. | ApiTicketController.ts:2203-2217 |
| 8 | F008 | ticketBundleActions.ts#bundleTicketsAction | Present. Coarse update check then `attachChildrenToBundle` with attacker-supplied ids. | ticketBundleActions.ts:241-310 |
| 9 | F009 | ticketBundleActions.ts#searchEligibleChildTicketsAction | Present. Tenant-wide join, no record narrowing, unescaped `%${q}%`. | ticketBundleActions.ts:702-761 |
| 10 | F010 | ApiTicketController.ts#bundleTickets | Present, plus the other five REST bundle handlers (add children, unbundle, promote, settings, remove child). `removeBundleChild` never reads the path master id (ApiTicketController.ts:2290-2312). | ApiTicketController.ts:2222-2362; service TicketService.ts:3958-4241 |
| 11 | F011 | ApiTicketController.ts#createFromAsset | Present. Controller checks only `ticket:create` (via `hasApiContextPermission`); service loads any tenant asset, inserts `asset_associations`. | ApiTicketController.ts:2119-2200; TicketService.ts:2641-2730 |

PR note: the review-time merge commits for PR 4292 (`048f92da5377`) and PR 4298 (`5b6086a639d5`) are not
ancestors of main HEAD (4298 exists only on another ref: "ticket options and counts computed over readable").
Findings F001-F003 and F004 still reproduce on main by code reading. If 4298 lands first, its readable-scoped
child count should be reused by F001 rather than re-derived.

## Adjacent observations (not in any source card; kept as verify-first features / open questions)

- Preview/lookup surfaces return child `ticket_number` and `title` with no row authorization:
  `previewBundleStatusPropagationAction`, `previewBulkBundleStatusPropagationAction`
  (ticketBundleActions.ts:838-897, via `deriveBundleChildren`/`previewBundleStatusPropagation`), and
  `getBundleMasterStatusAction` -> `findBundleMasterIds` (ticketBundleActions.ts:69, 664). Covered by F018 (this
  is the "read authorization to bundle lookup/preview actions" clause of the bundleTicketsAction card).
- `attachChildrenToBundle` failure codes (`child_not_found`, `already_bundled` with ticket number,
  `children_are_masters` with ticket numbers, `master_is_child`) are an existence/identity oracle if returned before
  authorization. Authorization of the whole set must precede every invariant check (F019).
- A public comment on a sync_updates master is mirrored into every child via `mirrorCommentToChild`
  (optimizedTicketActions.ts:~3560-3600, TicketService addComment, commentActions). It writes into children the
  commenter may not be able to update. Tracked as F022 (verifyFirst, adjacent).
- `applyClosedMasterChoice` / `changeBundleSettings` (switch to sync_updates on a closed master) close or reopen
  every open child. Same write-set class as attach; handled inside F015 (settings) and F012/F019 (attach).
- `autoCloseTicketsHandler.ts` (jobs) is a system actor path through `propagateBundleMasterStatus`; it must stay exempt
  (`isSystemActor`), as it is today for the collaborator gate.
- List rows carry `master_ticket_id` and `bundle_master_ticket_number` (optimizedTicketActions.ts:1250, ~1775). The
  master id is not itself secret once the master is authorized on every by-id path, but the master's ticket number
  on a child row for an unreadable master is a minor disclosure. Open question OQ3 in the PRD.

## Existing building blocks to reuse (do not create near-duplicates)

- `authorizeTicketRecordAccess` / `authorizeTicketRecordAccessConcealed` / `createTicketAuthorizationContext`
  (packages/authorization/src/ticketRecordAuthorization.ts, re-exported by tickets/lib). Per-ticket; builds a
  kernel context on every call (loads snapshot each time), so a set helper must build the context once.
- `authorizeApiResourceAction` / `authorizeApiResourceRead` / `projectApiRecord` (REST kernel path, honors the
  API key's own bundle assignments via `apiKeyId` and field redactions) used by ApiTicketController
  (`assertTicketRowAllowed`, `buildTicketAuthorizeHook`, `authorizeTicketRows`).
- SQL narrowing: `compileTenantScopedResourceReadAuthorizationSql` + `createTicketRelationshipSqlAdapter`, used
  twice already with slightly different setup: `applyTicketReadAuthorizationSql` in optimizedTicketActions.ts:~385
  and the REST list helper at the top of ApiTicketController.ts (~L60-110, returns null when policies carry field
  redactions so the caller falls back to the kernel).
  // LEVERAGE: pattern ticket-read-sql-scope - same compile-and-fallback shape written in two places.
- `loadReadableAssetById` / `isAssetReadAllowed` (packages/authorization/src/assetReadAuthorization.ts) for F011.
- `isMspPrincipalUserType` (packages/types/src/constants/userTypes.ts) for the internal-only gate.
- `escapeLike` exists three times (predicates/sql/compile.ts, inventory/lib/unitQueries.ts, InventoryService.ts).
  // LEVERAGE: pattern escape-like - extract one shared helper rather than a fourth copy.
- Existing tests to extend (not duplicate): server/src/test/integration/ticketBundleRestParity.integration.test.ts,
  server/src/test/integration/authorization/ticketTimelineRecordAuthz.integration.test.ts (real DB + real kernel +
  bundle narrowing fixtures, withAuth/hasPermission stubbed),
  server/src/test/unit/api/ticketServiceUpdateAuthorizeHook.test.ts,
  packages/tickets/src/actions/ticketBundleUtils.collaboratorAuthority.test.ts,
  server/src/test/integration/commentActions.mspBundleRestriction.integration.test.ts.

## Decisions

- (2026-11-12) One shared mechanism, three layers: (1) a set-oriented ticket authorization helper in
  `@alga-psa/authorization` with a pluggable per-row decider (MSP kernel decider; REST decider using apiKeyId and
  field redactions); (2) a propagation planner that derives the write set once and is shared by preview, engine and
  pre-write guard; (3) one read-scope builder (SQL narrowing + kernel fallback) for lookup/search/bundle views.
  Rationale: the same defect appears on ~20 entry points; per-handler checks would drift (they already did).
- (2026-11-12) Denial semantics: reads and lookups conceal (missing and unauthorized are indistinguishable, per
  `authorizeTicketRecordAccessConcealed`, conceal 'all' for internal principals). Mutations reject the whole
  operation atomically, before any write, with the same not-found shape for hidden members.
- (2026-11-12) Derived child-reply reopen is NOT failed on denial: the reply itself must still succeed; the reopen
  is skipped. Policy is strict (ticket:update on master for every non-system principal, no client carve-out); see PRD OQ1.
- (2026-11-12) System actors (auto-close, workflow engine) stay exempt from per-row propagation authorization, as they
  are today from `assertBundlePropagationAuthority`.

## Commands / Runbooks

- Integration tests need the repo's test DB; see existing `TestContext.createHelpers()` suites under
  server/src/test/integration/authorization/.
- Find every bundle write entry point: `grep -rn "attachChildrenToBundle\|changeBundleSettings\|propagateBundleMasterStatus\|maybeReopenBundleMasterFromChildReply\|revertBundlePropagation" packages server/src shared --include='*.ts' | grep -v test`.

## Open Questions

See PRD "Open Questions" (OQ1 client-principal reopen policy, OQ2 hidden-master identifier shape in REST bundle
view, OQ3 master ticket number on child list rows).

- (2026-11-12) Review fixes: OQ1 resolved to strict ticket:update with no client carve-out (T005 pins read-only-visible and cross-client masters not reopened); preview applies the same planner write-set authorization as the engine (T003 asserts preview == engine write set); T009 asserts SQL-narrowed path == kernel fallback and hidden members never selected/counted.

- (2026-11-12) Review fixes: T011 narrowed to denial/same-404/authorized path; T014 added (conflicting supplied client_id/profile/contact must not override asset-derived values); T015 added (ticket and asset_associations roll back together when the association insert fails).

## Draft Implementation Verification (`codex/seattle-b2dcac6c-50bf-4b84-8605-c6d8783779c1`, base `5702e88b5a`)

### Verify-first audit on `5702e88b5a`
- **F001**: Confirmed present (`packages/tickets/src/actions/ticketBundleActions.ts`). PR #4298 (`5b6086a639`) had scoped `openBundleChildrenCount`, but `getBundleMasterClosedContextAction` still only checked coarse `ticket:read` and never authorized the master record. Fixed by authorizing the master with `authorizeTicketRecordAccessConcealed({ action: 'read', conceal: 'all' })` and narrowing `openBundleChildrenCount` via `narrowTicketQueryToReadable` (SQL + kernel fallback for redactions/unsupported rules).
- **F002 / F014**: Confirmed present (`packages/tickets/src/actions/optimizedTicketActions.ts` + `ticketBundleUtils.ts`). Extracted `planBundlePropagation` (commit `1662a7495d`, preserving non-locking previews from `87883d713b` and deterministic `ticket_id` `FOR UPDATE` locking), extended `BundleStatusPropagationContext` with `authorizeChildren` (`BundlePropagationAuthorityError` mapped in `ticketActionErrors.ts`), ran preflight before the master `UPDATE`, and re-checked inside `propagateBundleMasterStatus`. System actors (`isSystemActor`, e.g. auto-close) stay exempt.
- **F003 (OQ1)**: Confirmed present across all 4 call sites (`client-tickets.ts`, `commentActions.ts`, `optimizedTicketActions.ts`, `TicketService.ts`). Implemented strict shared policy (PRD OQ1 default, no client-principal carve-out): `maybeReopenBundleMasterFromChildReply` now takes explicit `BundleMasterReopenActorContext` (`{ kind: 'system' } | { kind: 'user', user } | { kind: 'actor', userId, canUpdateMaster }`), requires coarse `ticket:update` RBAC AND record-level `ticket:update` kernel authorization on the master, and silently skips reopen when denied (triggering reply succeeds).
- **F004 / F007 (OQ2)**: Confirmed present (`TicketService.ts#getBundle` still selected/counted hidden members in SQL and threw 404 on hidden master instead of OQ2). Implemented SQL narrowing via `buildTicketReadSqlNarrower` before selecting members, with per-row kernel fallback (`filterAllowedTickets` + `createRestTicketRecordDecider` + `projectApiResourceRead`) when policies carry field redactions or unsupported rules. Hidden seed returns the same 404 as missing; readable child with hidden master returns `200` with `master: null`, `master_ticket_id: null`, `settings: null`, and strips `master_ticket_id` from children (OQ2).
- **F005 / F009 / F020 / F021**: Confirmed present (`ticketBundleActions.ts`). Extracted shared `escapeLike` + `SQL_LIKE_ESCAPE_CHAR` in `packages/db/src/lib/escapeLike.ts` (reused in `packages/inventory/src/lib/unitQueries.ts`, `server/src/lib/api/services/InventoryService.ts`, `shared/lib/tickets/originSearch.ts`, and `ticketBundleActions.ts`). Enforced `isMspPrincipalUserType` on all 12 exported bundle server actions (`F020`). Hardened `findTicketByNumberAction` to exact `LOWER(t.ticket_number) = LOWER(?)` + escaped origin search + kernel `read` filtering (`F005`). Hardened `searchEligibleChildTicketsAction` with shared `escapeLike` + `narrowTicketQueryToReadable` before `ORDER BY`/`LIMIT` + redaction projection (`F009`).
- **F006**: Confirmed present (`TicketService.ts#update`, `ApiTicketController.ts#updateStatus/updateAssignment/update`). Wired `authorizeBundleChildren` preflight before master `UPDATE` and engine re-check via `buildBundlePropagationAuthorizeHook` using `createRestTicketRecordDecider`.
- **F008 / F015 / F018 / F019**: Confirmed present (`ticketBundleActions.ts` + `ticketBundleUtils.ts`). Authorized complete affected member sets via `assertAllTicketsAllowed` (`lock: true`, deterministic `ticket_id` order) inside the transaction before any invariant check or write so missing and unauthorized members return identical not-found errors (`F008`, `F015`, `F019`). Concealed hidden masters/tickets and scoped preview/status reads (`F018`).
- **F010 / F016 / F017**: Confirmed present (`ApiTicketController.ts` + `TicketService.ts`). Wired transaction-aware `buildRestBundleUpdateGuard` into all 6 REST bundle mutation handlers (`bundleTickets`, `addBundleChildren`, `unbundleMaster`, `promoteBundleMaster`, `updateBundleSettings`, `removeBundleChild`) and bound `removeBundleChild` to the path master ID.
- **F011**: Confirmed present (`ApiTicketController.ts#createFromAsset`, `TicketService.ts#createFromAsset`, plus `packages/authorization/src/assetReadAuthorization.ts` had omitted forwarding `user.apiKeyId` into `resolveAuthorizationSubjectForUser`). Added `asset:read` RBAC check in controller, forwarded `apiKeyId` in `createAssetReadContext`, ran `loadReadableAssetById` inside the same transaction as ticket + `asset_associations` insert, derived `client_id` from the authorized asset, and ignored conflicting cross-client `billing_profile_id`/`contact_name_id`.
- **F012 / F013**: Implemented `authorizeTicketRecordSet`, `assertAllTicketsAllowed`, `filterAllowedTickets`, `createTicketKernelRecordDecider` in `packages/authorization/src/ticketRecordAuthorization.ts` and `createRestTicketRecordDecider` in `server/src/lib/api/controllers/authorizationKernel.ts`. Consolidated `optimizedTicketActions.ts` and `ApiTicketController.ts` onto `compileTicketReadAuthorizationSql` / `buildTicketReadSqlNarrower` in `packages/authorization/src/ticketReadAuthorization.ts` (zero `LEVERAGE: pattern ticket-read-sql-scope` markers remain).
- **F022 (`mirrorCommentToChild`)**: Confirmed real at `packages/tickets/src/actions/optimizedTicketActions.ts` (`addTicketCommentInTransaction`). Fixed by filtering children via `filterAllowedTickets(..., action: 'update', createTicketKernelRecordDecider(user))` before calling `mirrorCommentToChild` so unauthorized children are skipped (preventing out-of-scope writes without introducing a comment-post existence oracle). Audited other comment paths: `commentActions.ts` and `TicketService.ts` do not call `mirrorCommentToChild`, and `applyClosedMasterChoice` callers already enforce update authz on all affected children. Verified by `T013`.

### Open Questions Surfaced for Human Review
- **OQ1**: Implemented strict shared `ticket:update`-on-master policy for derived child-reply reopen with no client-principal carve-out (`F003`, `T005`).
- **OQ2**: Implemented `master: null`, `master_ticket_id: null`, `settings: null` (with child `master_ticket_id` cleared) when seed child is readable and master is hidden in REST `GET /api/v1/tickets/{id}/bundle` (`F004`, `F007`, `T009`).
- **OQ3**: Ticket list-row `bundle_master_ticket_number` remains out of scope per PRD.

### Review Round 2 Hardening
- Filtered and projected both `affectedChildren` and `unaffectedChildren` before throwing `BundlePropagationConfirmationRequiredError` on the REST path (`TicketService.ts` via `filterAllowedTickets` + `createRestTicketRecordDecider` + `createRecordProjectionPolicy`), the MSP path (`optimizedTicketActions.ts` via `filterAllowedTickets` + `projectReadableRecord`), and inside `propagateBundleMasterStatus` (`ticketBundleUtils.ts`, supporting `projectPreviewChildren` / `filterReadableChildIds` and failing safe to `unaffectedChildren = []` whenever `authorizeChildren` is present on a non-system actor without a read filter).
- Closed the direct-caller defense-in-depth gap in `TicketService.update` by defaulting `authorizeBundleChildren` via `resolveBundlePropagationAuthorizer` whenever `options.authorizeBundleChildren` is omitted and `context` carries a principal.
- Added regression coverage in `T004` (`ticketBundleRestAuthz.integration.test.ts`: 409 confirmation hides out-of-scope already-closed child + redacts `title`, and direct `TicketService.update` without `options.authorizeBundleChildren` enforces propagation authorization) and `T003` (`ticketBundleActionsAuthz.integration.test.ts`: MSP confirmation error hides out-of-scope already-closed child + redacts `title`).


