# Scratchpad — Ticket create, update, delete and association authorization

- Plan slug: `2026-11-12-security-ticket-create-update-and-association-authz`
- Created: `2026-11-12`
- Source findings: `source-findings.md` (verbatim; do not edit). Findings were written against earlier merge commits; this log records what current main (`88c634d5b5`, 2026-11-12) shows. Line numbers below are main's, not the cards'.

## How to use this file

Per finding: status on main = **present** (still reproduces by reading), **moved** (same defect, code relocated), or **apparently fixed / partly fixed** (kept in `features.json` with `verifyFirst: true`; confirm with evidence before closing). Nothing here is a proof; confirm by reading code and by a test that fails without the fix.

## Per-finding status on main (2026-11-12, read-only review)

| Feature | Finding | Status on main | Evidence on main |
|---|---|---|---|
| F001 | REST create accepts out-of-scope client | present | `server/src/lib/api/services/TicketService.ts` `createTicket` (~1903-2070): validates status/board/priority/assets, then `TicketModel.createTicketWithRetry` with `client_id: data.client_id`; no kernel/candidate check. Controller `ApiBaseController.create` (~316-335) checks only coarse `ticket:create`. |
| F002 | `canAccessTicket` update bypasses read prerequisite | present (premise partly unverified) | `packages/authorization/src/portal/ticketAccess.server.ts` internal branch calls `kernel.authorizeResource` for both `read` and `update`. In `packages/authorization/src/kernel/engine.ts`, `authorizeMutation` does not evaluate a read prerequisite either; the update-requires-read rule is applied in the REST layer (`alsoRequireRead` in `ApiTicketController`). So the defect (update-only check on attachment writes) is real, but the source's description of `authorizeMutation` is inaccurate; hence `verifyFirst`. Consumer: `shared/lib/ticketCommentAttachments.ts` `canWriteAttachmentTicket`. |
| F003 | Team assignment authorization not serialized | present | `packages/tickets/src/actions/teamAssignmentActions.ts` `authorizeTeamAssignment` -> `authorizeTicketRecordAccessConcealed` (unlocked `.first()` in `packages/authorization/src/ticketRecordAuthorization.ts` `resolveTicketRecord`); `shared/services/tickets/teamAssignmentCore.ts` re-reads ticket then unconditional update. REST equivalents at `TicketService.ts` ~1407 and ~1451. |
| F004 | Telephony picker lists hidden tickets | present | `packages/integrations/src/actions/integrations/telephonyActions.ts` `listTelephonyLinkableTickets`: only `hasPermission(ticket, read)`; raw `t.client_id = matched_client_id` query, limit 50. No client-principal rejection (other call actions use `isClientPortalUser`). |
| F005 | Call can link to hidden ticket | present | same file `linkTelephonyCallToTicket`: only `ticket:update`; compares `client_id` then updates `interactions.ticket_id` and `telephony_call_records.ticket_id`. `canResolve` is computed near lines 438-441 (interaction read/create/manage). |
| F006 | Delete recheck unlocked (TOCTOU) | present | `packages/tickets/src/actions/ticketActions.ts` `performTicketDelete` (~2394) calls `authorizeTicketRecordAccessConcealed` (unlocked), then child cleanup, then id-only delete; `deleteTicket`/`deleteTickets` also pre-check outside the transaction. `TicketService.delete` (~558-620) repeats the sequence. Bundle `{ lock: true }` support exists in `resolveBundleNarrowingRulesForEvaluation` (`packages/authorization/src/bundles/service.ts` ~1030) and is used in `packages/co-managed`, but `createTicketAuthorizationContext` uses `loadAuthorizationEvaluationSnapshot` with no lock option. |
| F007 | Import reference data readable by client users | present | `packages/tickets/src/actions/ticketImportActions.ts` `getTicketImportReferenceData` (~210): only `hasPermission(ticket, read)`; returns boards, clients, contacts, internal users (username/email). No `user_type` check anywhere in the file. |
| F008 | Client users can import tickets for other clients | present | same file `importTickets` (~380-400): only `ticket:create`; `resolvedClientId` from payload (~648) goes to `CreateTicketInput`; silent creation path. |
| F009 | No-op status update forges closed_at/closed_by | present | `TicketService.update` (~2145): `cleanedData` keeps `closed_at`/`closed_by`; `updateData = { ...cleanedData, ... }` (~2370). Derived/validated closure applies only inside `if (statusChanged)` and open-to-closed crossing (~2380-2415). New since the finding: `options.honorSuppliedClosure` and `options.authorize` (locked row) exist; `updateTicketSchema` omits `closed_*` but `updateTicketStatusSchema` accepts them; the status controller has no internal-principal gate for the closure fields. |
| F010 | Batch duplicate stale contact snapshot | present | `ticketActions.ts` `duplicateTicketBatch` (~1192): preflight Set from one transaction, per-copy transaction reloads only the source. `shared/models/ticketModel.ts` `validateBusinessRules` (~878) validates location/category/status only, no contact/client check. |
| F011 | Cached update bypasses record authorization | apparently partly fixed (`verifyFirst`) | `packages/tickets/src/actions/optimizedTicketActions.ts` `updateTicketInTransaction` (~2513) now calls `authorizeTicketRecordAccess({ action: 'update' })` for non-system, non-collaboration callers (~2566); `updateTicketWithCache` (~3263) and the bulk wrappers (`ticketActions.ts` ~2621, 2690, 2815, 2912, 2969) route through it. Remaining gaps: the check is an unlocked read, record read is not required, and the row lock (`forUpdate`, ~2582) only applies when `attributes` is updated or in collaboration mode. |
| F012 | Legacy updateTicket bypasses record scope and watcher authorization | present | `ticketActions.ts` `updateTicket` (~1525): internal-user + coarse `ticket:update`, loads by tenant+id, writes `validatedData` (~1752) with no kernel decision and no `preserveStoredWatchList` (that helper is applied only in `optimizedTicketActions` ~2627). |
| F013 | Update schema mass assignment | present | `packages/tickets/src/schemas/ticket.schema.ts` `ticketUpdateSchema = ticketSchema.partial().omit({tenant, ticket_id, ticket_number, entered_by, entered_at, duplicated_from_ticket_id, created_from_template_id, updated_at, updated_by})`: still accepts `master_ticket_id`, `closed_by`, `closed_at`, `source`, `ticket_origin`, `email_metadata`, `assigned_team_id`, `escalated*`. |
| F014 | Client-portal users can call MSP `addTicket` | present | `ticketActions.ts` `addTicket` (~622): `hasPermission(ticket, create)` only; `user_type !== 'internal'` rejection exists only for extras, duplicate and template branches; copies board/client/contact/status/assignee from FormData. |
| F015 | Document attach authorizes read, not update | present | `server/src/lib/api/services/documents/entityAdapters.ts` `ticketAdapter.assertCanAttach` (~151) uses `authorizeApiResourceRead`; `projectTaskAdapter` (~215) same; `assetAdapter` (~245) uses `assertAssetRecordAccess` (read). `ApiDocumentController.attach` runs the adapter before `resolveSource`. |

## Decisions

- (2026-11-12) One shared locked mutation primitive plus a candidate authorizer in `packages/authorization/src/ticketRecordAuthorization.ts`, rather than per-surface fixes: the same defect (coarse RBAC, wrong action, unlocked row) recurs in 12 surfaces, and the card suggested fixes for F003, F006, F011, F012 all name the same primitive.
- (2026-11-12) Keep `authorizeTicketRecordAccess(Concealed)` as thin wrappers so read-only callers do not change.
- (2026-11-12) Kept every finding as its own feature (F001-F015); infra features F016-F020 added for the primitives, shared context builder, MSP guard and contract docs.
- (2026-11-12) F010 default fix is a `FOR SHARE` contact lock inside the insert transaction (no migration); composite FK is the alternative and would need a Citus-safe migration.

## Discoveries / Constraints

- Authorization state locking precedent: `resolveBundleNarrowingRulesForEvaluation(..., { lock: true })` uses `forShare()` on assignments and rules and requires a transaction; used by `packages/co-managed`. `loadAuthorizationEvaluationSnapshot` (single-query snapshot used by `createTicketAuthorizationContext`) has no lock option yet.
- `runAuthorizedTicketWatcherWrite` (`ticketRecordAuthorization.ts`) is the existing example of lock + authorize + write and accepts a `{ user }` or `{ subject, kernel }` principal; model the new primitive on it.
- Kernel supports `jointSubject` (`kernel/engine.ts` `authorizeJointly`) but nothing in the ticket paths passes it; F001's "effective user and acting service principal" requirement should use it with `context.viaPrincipalUserId`.
- `ACTION_ALIASES` in `kernel/actionAliases.ts`: `delete` falls back to `update` rules when no exact delete rule exists.
- Duplicated authorization-context builders: `ticketRecordAuthorization.ts`, `optimizedTicketActions.ts` (~289), `ticketActions.ts` (`authorizeTicketRead`, ~343), `portal/ticketAccess.server.ts`. A `LEVERAGE: pattern ticket-authorization-context` marker already exists.
- Callers of the update core to keep working: `TicketDetails.tsx` (description attributes, client change with contact/location reset, status, priority, etc.), `QuickAddTicket.tsx`, `ticketDescriptionUpdate.ts`, `TicketDetailsContainer.tsx`, bulk wrappers, `autoCloseTicketsHandler` (system admission via `AUTO_CLOSE_TICKET_AUTHORIZATION`), `server/src/lib/actions/coManagedTicketEditActions.ts` (collaboration context, restricted field set).
- Out of scope but noted: `TicketModel.updateTicket` (`shared/models/ticketModel.ts` ~1355) is used by workflow runtime and inbound email paths without user authorization; not attacker-reachable through these findings.
- `server/src/test/unit/api/ticketAuthorizationParity.contract.test.ts` already pins which REST ticket routes use `alsoRequireRead`; extend it rather than adding a parallel contract test.
- `simpleAdapter` (client, contact) in `entityAdapters.ts` checks coarse RBAC only; not in this plan's findings, mention to the captain if verified.

## Commands / Runbooks

- Find consumers: `grep -rn "authorizeTicketRecordAccess" packages server/src shared`.
- Coverage of this plan: `python3 <scratchpad>/coverage.py 2026-11-12-security-ticket-create-update-and-association-authz @ticket-create-update-and-association-authz` (workflow harness script).
- Concurrency tests need two real connections against a migrated database (see the `integration-testing` and `alga-test-env-setup` skills); mocked knex cannot prove lock behavior.

## Links / References

- Source cards: see the table at the end of `PRD.md`; findings verbatim in `source-findings.md`.
- Key files: `packages/authorization/src/ticketRecordAuthorization.ts`, `packages/authorization/src/portal/ticketAccess.server.ts`, `packages/authorization/src/bundles/service.ts`, `packages/tickets/src/actions/{ticketActions,optimizedTicketActions,teamAssignmentActions,ticketImportActions}.ts`, `packages/tickets/src/schemas/ticket.schema.ts`, `server/src/lib/api/services/TicketService.ts`, `server/src/lib/api/controllers/ApiTicketController.ts`, `server/src/lib/api/services/documents/entityAdapters.ts`, `packages/integrations/src/actions/integrations/telephonyActions.ts`, `shared/services/tickets/teamAssignmentCore.ts`, `shared/models/ticketModel.ts`.
- Sibling security plans touching nearby code (coordinate, do not duplicate): ticket asset links, authz kernel fail-closed, API key principal scope propagation.

## Open Questions

- Evaluate the post-image record on update (moving a ticket out of the caller's own scope)?
- Strict-reject versus strip for unknown fields in `ticketUpdateSchema` on legacy `updateTicket`.
- Is `FOR SHARE` on authorization rows acceptable contention on hot tickets, or should the retained state be limited to bundle rules and role/team membership?
- F010: `FOR SHARE` contact lock versus composite FK.

## Test-coverage notes (reviewer follow-up, 2026-11-12)

- F011: `updateTicketInTransaction` already has an unlocked update check on main, so an out-of-scope denial test (T008) would pass before the fix. The tests that fail without the fix are T019 (two-connection scope change on `updateTicketWithCache` and a bulk wrapper; also asserts the row is locked on every update) and T020 (update allowed but read denied).
- F012: T021 proves legacy `updateTicket` uses the locked primitive and serializes with a concurrent scope change; T007 stays the denial/watch_list/client-principal case.
- F013: T006 is the schema unit test; T022 is the behavioral test through every update path (legacy, cached, bulk, REST) so an unstrict or different schema on the optimized path cannot slip through.
- F003: T003 covers server-action concurrency, T023 the REST `TicketService` team assign/remove path.
- F005: client-principal rejection is part of F005 (and F004); T012 includes the client-principal case.
- F016: T024 pins the retained `ticket:delete` RBAC check and concealment on server-action delete/update paths (T016 covers REST routes).

## Seattle implementation on ecd1fe7b1a

The attached findings reflect older revisions. The following dispositions use the first draft's base checkout and distinguish prior fixes from risks addressed here.

| Feature | Checkout evidence and disposition | Regression evidence |
|---|---|---|
| F001 | Partial prior fix. `TicketService.ts:2029` evaluated a candidate via `subjectFromServiceContext`. That helper carried the effective user and key ID only. The create transaction now evaluates separate locked contexts for the effective and acting service principals. | T004 |
| F002 | Confirmed attachment gap at `portal/ticketAccess.server.ts:64,93`. `authorizeResource(update)` skipped the prerequisite that `kernel/engine.ts:261–275` already evaluated on the mutation path. The write predicate now reuses the locked mutation authorizer, and upload commits recheck eligibility. | T015 |
| F003 | Confirmed. Native team commands checked an unlocked ticket. REST team methods relied on controller preflight before calling the team core. Both now pass the authorized locked row into the assignment and removal cores. | T003, T023 |
| F004 | Partial refutation for captain review. `telephonyActions.ts:1501–1518` already used `access.call` and applied `access.ticket` to the query. `callAccess.ts` already rejected non-internal users during scope resolution. The two action entry points now reject client sessions before availability or business-data access, and the picker uses the shared ticket read-scope helper as well. | T011 |
| F005 | Partial prior fix. `telephonyActions.ts:1559,1577–1580` already authorized the call record and selected the target using read and update query filters. It lacked the interaction mutation permission and retained ticket authorization state. The link now checks both before the client comparison and updates both records in one transaction. | T012 |
| F006 | Confirmed. `ticketActions.ts:2469–2485` and `TicketService.ts:623–665` used an unlocked authorization read before cleanup. Delete now locks and authorizes before dependency validation, reuses that row, and publishes after commit. | T002, T024 |
| F007 | Confirmed. `ticketImportActions.ts:106–119` gated the tenant reference-data result on `ticket:read` without an internal session check. | T010 |
| F008 | Moved. Commit `a73de503c8` removed the synchronous `importTickets` action. `ticketRowImporter.ts:59–69` resolved or created the client before candidate authorization and resolved the contact afterward. The Records Import request and worker share the MSP guard, and row claims are checked before reference writes with a final candidate check on the resolved contact. | T010 |
| F009 | Confirmed. `TicketService.ts:2476–2507` overrode raw closure fields only during genuine transitions, leaving spread inputs on no-op and non-crossing writes. The status command now owns closure attribution. | T005 |
| F010 | Confirmed. `ticketActions.ts:1192–1235` reused a batch contact snapshot. `TicketModel.createTicket` now locks and verifies contact/client ownership in the insert transaction. | T013 |
| F011 | Partial refutation for captain review. `optimizedTicketActions.ts:3134–3151` already checked record update and always locked the row afterward. `ticketRecordAuthorization.ts:309–314` called `authorizeMutation`, which already required read. The remaining race was the gap between the unlocked decision and the eventual row lock. Cached and bulk updates now authorize from the locked row. | T008, T019, T020 |
| F012 | Confirmed with a partial co-managed exception. `ticketActions.ts:1551–1569` locked the row and evaluated governed seat placement via `assertTicketUpdateAllowed`. Ordinary MSPs could skip the record decision. Legacy now uses the shared primitive and carries forward the watcher mirror. | T007, T021, T022 |
| F013 | Confirmed. The stored-ticket-derived partial schema accepted closure, team, escalation, and provenance keys. Native and REST update schemas now share an explicit editable-field contract. | T006, T022 |
| F014 | Partial prior fix. `ticketActions.ts:796` already called candidate authorization after parsing FormData. The general entry at line 583 lacked an MSP gate, and the old create helper treated a client principal as already scoped. | T009 |
| F015 | Confirmed. `entityAdapters.ts:184–207,282–299` used coarse write RBAC and record read checks. The adapters now require record-level mutation authority and recheck in the association transaction. | T014 |
| F016–F020 | Shared mutation and candidate authorizers, consolidated ticket context, shared MSP guard and adjacent authorization contract are in `packages/authorization/src`. | T001, T004, T017, T018, T024 |

### Implementation decisions for captain review

- The pre-image must satisfy record read and update. Changing client, board or primary assignee also requires post-image read/update and candidate create scope. Candidate create inherits client narrowing in the kernel and enforces read-bundle board fencing at the ticket boundary. A change to the resulting client/contact must preserve their relationship.
- Legacy and cached saves accept the fields used by TicketDetails and TicketDetailsContainer. QuickAddTicket's description finalization and ticketDescriptionUpdate send `attributes.description` and may send an existing watcher mirror. Save preserves the stored `watch_list` even when the input sends a different list. Dedicated UI team handlers already own set/remove. A one-person bulk reassignment now clears the previous team within the same authorized transaction.
- Generic REST PUT now refuses `entered_at`, `assigned_team_id`, and other server-owned fields. Historical create and comment import remain supported. The status command accepts MSP close attribution only on an open-to-closed crossing. The service validates the status rows, chronology, and closer's tenant membership while the ticket is locked.
- Effective and acting principals are loaded under share locks in user ID order and evaluated independently. API-key rules are included. A service principal cannot borrow the effective user's wider record scope.
- PostgreSQL rechecks joined tuples if an assignment moves while a locking SELECT waits. The locked snapshot therefore retains assignment rows before resolving bundle IDs. Share locks retain existing rows. They do not predicate-lock absent rows. Native seat facts and bundle-derived fan-out remain areas for captain review alongside the established shared-edit authority.
- Document upload preflight runs before URL resolution or storage. The association transaction authorizes again, and a refusal after upload goes through the existing unclaimed-file cleanup. Native comment attachments use the same ticket decision when creating draft records.
- Auto-close presents the trusted symbol. Co-managed shared edits present their write authority and retain the command's separate field restrictions. Review the increased statement count against the existing ticket-update query budget.

### Test and release notes

- The parity test from the supplied plan was deleted in `2cdcb445ad` when REST switched to projections. The draft restores the requested file path with contracts for current routes and adds behavioral tests using a migrated PostgreSQL database.
- Concurrency tests observe blocking via `pg_blocking_pids` and use `FOR UPDATE NOWAIT` as an independent retained-lock probe. The application server was not started.
- The standard tickets and integrations package build scripts call `tsup` without an entry point. Running the same CLI in archives of their unchanged base directories independently reproduced the failure. This is a baseline build limitation.

### Verification

| Coverage | Evidence |
|---|---|
| T001–T005 | The migrated PostgreSQL suite exercises the shared primitive, native and REST deletion, native team changes, effective API-key and acting service principals, and the status command. It probes retained locks for ticket rows, memberships, assignments, published rules and portal visibility. |
| T006–T010 | Schema and persisted-row tests cover the editable payloads, watcher preservation, legacy and cached updates, mixed-scope bulk results, MSP-only boundaries, and scoped silent Records Import. |
| T011–T015 | Database tests cover independent call authorization, picker scope, link authorization and rollback, contact movement and duplicate notification suppression, document attachment denial before URL resolution or storage, and the comment attachment gate. |
| T016–T018 | REST route requests with test API keys, the parity and registry contracts, trusted auto-close and shared-edit regressions, and overlapping bulk status requests. |
| T019–T024 | Two connections reproduce scope changes during cached, bulk, legacy, and REST team writes. Persisted state and event assertions cover read prerequisites, protected fields, delete RBAC, and concealment. |

- The CE+EE migrated run passed 103 tests across ticket mutation, asset document authorization and co-managed ticket regressions. The 43 ticket mutation tests also passed on the staged implementation. The historical and import run passed 48 tests across five suites, including eight auto-close cases. The targeted unit run passed 807 tests across 27 files. The separate duplicate, portal and recurring regression suites passed 105 tests, including both description-association tests after their fixtures adopted the shared context.
- All six hot-path budget tests passed. Ticket list and detail used four and three fewer statements respectively. Ticket update used one additional statement. Update and board move each used three additional lock statements. The neutrality gate stayed at its previous values.
- The standard builds passed for DB, authorization, core, documents, and jobs. The server project and authorization, tickets, documents, integrations, and jobs package typechecks passed. The standard tickets and integrations builds hit the base-checkout entry-point failures documented above. The touched native entry points passed direct transpilation.
- Regenerated the CE and EE OpenAPI and chat registry artifacts and verified their create, generic update, and status contracts. Generic update no longer advertises server-owned fields. Team assignment, historical create, and closure attribution remain documented on their dedicated endpoints.
- PostgreSQL verification used separate real connections to the migrated schema. No Citus cluster, application server, or browser session was used. Captain review should focus on retained lock order, policy insertions that lack an existing row to lock, joint service-principal attribution, bundle propagation, strict payload compatibility, and typed system admission.

## Recovery verification on revision 1

The implementation at `687a34069bc99fa5ef74af68d4bd5ca7e4c241ba` remains the baseline for the per-finding dispositions above. F001–F020 and T001–T024 retain their implementation tracking. F004 and F011 keep their pinned partial refutations. The Records Import and projection-based REST routes remain the verification entry points for the current checkout.

- F003, F016, T003 and T023. Native and REST team assignment reuse the locked ticket and evaluate the resulting primary assignee and team under read and update scope. Removing a team evaluates the result before deleting resources. Team commands require update authority and work with an update-only role. A denied team change preserves the ticket, resources and events. The team row is held while the transaction uses its manager.
- F001, F014, F017, T004 and T009. Asset-originated creation resolves the contact, billing profile, assignee and team in the model. Both entry points authorize the resulting candidate before numbering, insertion, association and analytics. The REST entry points enforce both authenticated identities and asset creation records the acting service principal. A server-inherited billing profile preserves the existing defaulting behavior for a seat technician. A profile chosen by that technician still requires billing authority. A selected profile is retained under a share lock when the model checks its ownership and active state.
- Team preparation uses the same validation and write code for an existing ticket and a draft. The draft still initializes seat responsibility before applying the prepared team. Board defaults that no longer resolve continue to fall back. An authorization denial propagates.
- Regenerating CE and EE OpenAPI and the two MCP registries produced identical artifacts. The compatibility check against `ecd1fe7b1aa18183c29be6270870e53da6ee5051` now passes with explicit entries for the intended removal of `entered_at` and `assigned_team_id` from generic update and for the four nullable request fields. Those entries apply to the exact schema properties in both editions.

### Fresh verification

| Run | Result |
|---|---|
| Migrated CE+EE PostgreSQL | 122 passed. The ticket mutation suite ran all 49 cases, including six recovery cases. The run also passed 70 co-managed regressions and three shared-model sequencing cases. The database included `20261018090000_widen_users_user_type_check_for_service.cjs`. |
| Additional PostgreSQL regressions | 101 passed across single and batch duplication, historical REST and Records Import creation, asset documents and board-default routing. The routing fixture now grants the actor real ticket permissions and uses the dedicated team command for team writes. |
| Native, REST and shared tests | The native lane passed 151 tests. The REST and model lane passed 265 tests, including projection parity and the updated transaction callback contract. The shared routing, model normalization and asset helper lane passed 24 tests. |
| Query budget | All six checks passed on a dedicated CE database using the committed budget. An earlier combined EE run had edition-dependent statement counts and is not comparable to the CE snapshot. |
| API compatibility | Regenerated artifacts matched the committed files. The compatibility check passed against the draft base with the exact exceptions above. The drift checker passed all 16 of its unit tests. |
| Typechecks | Server, authorization, tickets, integrations and shared passed. The server check used an 18 GiB Node heap after the 8 GiB attempt ran out of heap. |
| Builds | The authorization and shared package builds passed. The scoped EE Next.js compile covered `src/app/api/v1/tickets/**/route.ts`. The tickets and integrations scripts reproduced the baseline `tsup` entry-point error. Direct compilation passed for the native ticket actions, telephony actions and the REST service. |

The database tests use independent connections to observe blocking on the ticket, retained authorization rows and a concurrent change of a default team's manager. They verify per-ticket bulk results and the absence of ticket, association and resource statements on the denied asset-create path. The PostgreSQL suite and source contracts supplement the inherited evidence above. The recovery did not run against Citus or through a browser.

## Assignment review follow-up

- Bulk assignment requires an active internal MSP session before either branch loads a ticket or checks update permission. The portal regression uses a principal with a persisted `ticket:update` grant and checks both branches.
- The bulk single-user command proposes a null team because it removes team resources as part of the assignment. Legacy native, cached and REST updates derive a null team from the locked row when the command unassigns its existing primary assignee. The shared authorizer checks that placement before the command writes. A legacy row with no primary assignee does not trigger the unassignment cleanup.
- The same-team regressions check both refusal and success. Refusal preserves the ticket, team resources and events. When the policy allows the resulting placement, the commands complete the reassignment or unassignment and remove the team resources.
- The review run passed 110 CE+EE PostgreSQL checks, including all 54 ticket mutation tests, 53 co-managed ticket checks and three shared assignment concurrency checks. It also passed 149 targeted assignment, bundle, and REST contract tests.
- All six CE query-budget checks passed. Authorization, tickets and full server typechecks passed.

## Automatic seat-release review follow-up

- Native, cached and REST updates now pass the locked ticket authorization check into automatic seat release. If a board or client move strands the primary technician, the check evaluates the pending destination with a null primary assignee and team before the helper removes resources, clears the assignment, or publishes responsibility changes. A denial rolls back the provisional move in the same transaction. The REST check carries the effective and acting identities.
- The co-managed lifecycle fixture checks both board and client moves through all three updates. A same-team MSP can authorize the provisional move with the old assignment. The resolved release is denied, preserving the full ticket row, resources, responsibility row and events. With the restriction disabled, the same move clears the assignment, team and resources and returns responsibility to the MSP.
- The review passed 143 CE+EE PostgreSQL cases across the lifecycle, responsibility SLA, ticket mutation and co-managed ticket suites. It also passed 181 targeted assignment, bundle and REST tests.
- All six CE query-budget checks passed. TypeScript checks passed for DB, authorization, tickets, shared and the full server.

## Repair against current main

The merge base was `ecd1fe7b1aa18183c29be6270870e53da6ee5051`. The repair integrates `6673599a80d16fc1cd8204c1e2a0e6b3fa5ad0f8` into the reviewed branch. The source findings remain verbatim.

- Native, cached and REST updates use the shared locked ticket record and pass the effective placement through the same destination decision. Client changes clear omitted links that belong to the previous client. Group ownership and asset restrictions are checked in the same transaction.
- Portal reads retain request-local visibility caching. Locked mutations reread contact membership, group rules and boards in the transaction. The test fixture uses the current many-to-many membership table.
- Native and REST deletes register stored-object removal with the root transaction. A rolled-back delete keeps its file metadata and stored bytes. The maintenance job can retry a removal recorded by a committed delete.
- Records Import authorizes the resolved insert candidate, including board defaults. The merge-base comparison also identified the Teams message creator, ordered quote ticket creation and material attachment, native quick assignment, ticket asset attachment and external-link mutations. These use the shared candidate or mutation gate. Existing bundle commands and inbound state propagation retain their domain workflows.
- Review the dedicated team and status contracts and clear-team behavior when a primary assignee is removed. The generic REST update rejects `entered_at` and `assigned_team_id` by field. [API changes](../../../../docs/plans/2026-11-12-ticket-update-release-notes.md)
- Plan T003 is the two-connection team-assignment case in `ticketMutationAuthorization.db.test.ts`. PR #5306 tracks an independent unit failure.

The CE canonical query scenario was recorded from three matching runs. It uses 502 statements and 26 lock statements, compared with main's 506 and 20. Ticket list and detail use 13 and 27 statements. Update uses 17 statements and four lock statements. Board move uses 31 statements and four lock statements. The six additional lock statements retain the ticket and authorization state during the two writes. The unserved-seat neutrality comparison still passes.

The Records Import worker stops without settling the interrupted row if a transaction observes revoked requester permissions. Earlier committed rows remain available. An unrestricted importer still clears a visible contact from another client and reports the warning before authorizing the resolved ticket candidate.

The additional EE conversation down-migration test fails because `email_conversation_inbound_receipts` references `conversation_message_publications`. Its test and migrations match main. The ticket-deletion regressions separately verify the denial, rollback and successful commit paths with stored objects.

Main advanced to `dd5ed810cce91197bd2146b9aa6385a5a47b8029` during verification. Its co-managed routing delivery code consumes the read decision and the ticket row. The repair exports that decision through the same context builder and preserves the row-returning wrapper. A three-way preview confirmed compatibility without a second merge.
