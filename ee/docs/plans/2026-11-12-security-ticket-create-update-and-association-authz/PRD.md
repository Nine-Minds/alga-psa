# PRD — Ticket create, update, delete and association authorization

- Slug: `2026-11-12-security-ticket-create-update-and-association-authz`
- Date: `2026-11-12`
- Status: Draft
- Standards: `docs/AI_coding_standards.md`; reuse existing shared components and helpers, do not add near-duplicates.

## Summary

Ticket mutations enter the system through many doors: MSP server actions, the legacy and cached update actions, bulk wrappers, REST v1, CSV import, team assignment, document attachment, and telephony call linking. Each door was hardened separately, and the ones left behind either skip record-level authorization (coarse RBAC only), authorize with the wrong action (read instead of update), authorize against an unlocked row so the decision can go stale before the write, or accept server-owned fields from the caller. This plan consolidates 13 security follow-up cards (15 findings) into one project: introduce one locked, transaction-scoped ticket record authorizer, put the create/update/delete/association doors behind it, and close the schema and field-level mass-assignment holes.

Every finding in this plan is a reviewer judgment backed by evidence, not proof. The implementer confirms each by reading the code on current main, then either fixes it and adds a regression test that fails without the fix, or records why it is not real. Several findings were written against an earlier merge commit and main has moved; see `SCRATCHPAD.md` for the per-finding status on main (still present, moved, or apparently fixed). Findings that look fixed are kept and flagged `verifyFirst` in `features.json` so they are closed with evidence rather than dropped.

## Problem

1. REST ticket create (`TicketService.create`) performs no candidate-record authorization, so a principal restricted to a client portfolio can create tickets for any tenant client.
2. Legacy `updateTicket` and the cached/bulk update core authorize with coarse `ticket:update` RBAC and (on main, for the cached core) an unlocked per-record check; the legacy action has no record decision and can write `attributes.watch_list`, which ticket email delivery trusts.
3. `ticketUpdateSchema` is nearly the full stored ticket schema, so closure attribution, provenance, bundle membership, escalation and team fields are mass-assignable; the REST status endpoint also lets any ticket updater forge `closed_at`/`closed_by` through a no-op status write.
4. Delete, team assign/remove and the cached update core read the ticket and its authorization state without locks, then write; a concurrent scope change produces a time-of-check/time-of-use bypass.
5. `addTicket`, `importTickets` and `getTicketImportReferenceData` are reachable by client-portal principals that hold `ticket:create` / `ticket:read`, exposing other clients, the internal user directory, and silent historical imports.
6. Association writes (document attach for ticket, project task, asset; comment-attachment upload; telephony call-to-ticket link and picker) evaluate read scope or coarse RBAC where update scope is required.
7. Batch duplicate trusts a stale contact/client membership snapshot across per-copy transactions and can notify a contact that moved to another client.

## Goals

- One shared, transaction-scoped ticket record authorizer used by every ticket create/update/delete/association door in this plan, with a locked variant that serializes the decision with the write.
- Update and delete require record-level read and the requested action; create evaluates the candidate record for the effective user and any acting service principal.
- Server-owned ticket state (closure, provenance, bundle, escalation, notification metadata, watchers) is derived only inside domain commands; general update accepts an explicit allowlist.
- Client-portal principals cannot reach MSP-only ticket actions (add, import, import reference data, telephony picker/link).
- Contact/client coherence is enforced in the insert transaction, not by a preflight snapshot.
- Each fixed finding has a regression test that fails without the fix.

## Non-goals

- Redesigning the authorization kernel, bundle model, or RBAC catalog.
- Asset-link, API-key principal propagation, and kernel fail-closed work owned by sibling security plans (referenced where they intersect; do not duplicate).
- Changing client-portal ticket creation (`createClientTicket`), which already derives scope server-side.
- Observability, metrics, audit-log additions, or rollout flags beyond what the fixes require.
- Rewriting `TicketModel.updateTicket` workflow/inbound paths; they are not attacker-reachable through the findings here (noted in the scratchpad for a follow-up).

## Users and Primary Flows

- MSP technicians (including bundle-narrowed internal users) editing, bulk-updating, deleting, assigning teams to, duplicating, importing and attaching files to tickets: legitimate in-scope flows must keep working.
- Client-portal users: must keep using the portal creator and portal-scoped actions; MSP-only actions refuse them.
- API-key principals (including acting service principals): create/update/delete/attach through REST v1 within their effective scope.
- Trusted system jobs (auto-close, co-managed shared edits): keep their explicit admission paths.

## Shared mechanism

Extend `packages/authorization/src/ticketRecordAuthorization.ts` (already re-exported by `@alga-psa/tickets/lib/ticketRecordAuthorization`) rather than adding per-surface checks:

1. `authorizeTicketRecordMutation` (F016): in the caller's transaction, `SELECT ... FOR UPDATE` the ticket row, build the authorization context with retained locks on role/team memberships, bundle assignments, bundle rules and portal-visibility state (`FOR SHARE`, following the existing `resolveBundleNarrowingRulesForEvaluation(..., { lock: true })` precedent in `packages/co-managed`), evaluate record `read` plus the requested `update`/`delete`, and return the locked row so the mutation core reuses it instead of re-reading. Accepts the same principal union as `runAuthorizedTicketWatcherWrite` (a user, or a subject + kernel) and an explicit, typed system-admission variant (modeled on `AUTO_CLOSE_TICKET_AUTHORIZATION`) so trusted jobs are admitted deliberately, not by omission.
2. `authorizeTicketRecordCandidate` (F017): evaluates `create` against a not-yet-inserted record (client, board, contact, assignee) for the effective user and, when present, the acting service principal as a joint subject so both identities' scopes constrain the candidate.
3. Existing `authorizeTicketRecordAccess(Concealed)` stay as thin wrappers for read-only callers; concealment semantics (404 vs 403) and the `ticket:delete` RBAC check are preserved.
4. One authorization-context builder (F018) replaces the duplicated copies (authorization package, `optimizedTicketActions`, `ticketActions`, `ticketAccess.server`) in the files touched, so locked and unlocked callers cannot drift. Leave `// LEVERAGE:` markers on remaining copies.
5. `ticketUserEditableFieldsSchema` (F013): an explicit allowlist for general update; closure, provenance, bundle, escalation, team, notification-metadata and watcher fields are derived only inside their domain commands (status transition, bundle ops, escalation, TicketWatcherService).

## Per-area approach

- **REST create (F001):** call the candidate authorizer inside `TicketService.createTicket`'s transaction before `TicketModel.createTicketWithRetry`; pass the effective user and `viaPrincipalUserId`.
- **Locked mutations (F003, F006, F011, F012):** `assignTeamToTicket`/`removeTeamFromTicket`, `performTicketDelete`, `TicketService.delete`, team assign/remove in `TicketService`, `updateTicketInTransaction` (and through it `updateTicketWithCache` and the bulk wrappers) and the legacy `updateTicket` call the locked primitive and reuse its row. Pre-transaction checks remain only as fast-fail. Legacy `updateTicket` should delegate to the canonical core, or at minimum call the primitive and `preserveStoredWatchList`. Every general update path (legacy `updateTicket`, `updateTicketWithCache`, the bulk wrappers and `TicketService.update`) must preserve or reject `attributes.watch_list` so `TicketWatcherService` stays its only writer.
- **Server-owned state (F009, F013):** drop `closed_at`/`closed_by` from the generic update data in `TicketService.update`; honor them only through the status endpoint's `honorSuppliedClosure` on an open-to-closed transition for an MSP principal, with `entered_at <= closed_at <= now` and `closed_by` validated by the tenant-scoped user lookup; reject them for no-op, open-to-open and closed-to-closed updates. Make `ticketUpdateSchema` strict on the allowlist.
- **MSP create/import actions (F007, F008, F014):** reject non-internal principals before reading FormData or touching the database; for the importer additionally authorize every referenced client, contact and board before resolving rows; run the candidate authorizer for internal principals in `addTicket`. Use one small shared MSP guard (F019) if no equivalent exists.
- **Telephony (F004, F005):** reject client principals; authorize the call record; list candidate tickets through the kernel read scope (bundle, relationship and contact-visibility constraints); authorize the call record for both the picker and the link action (a caller who cannot read the call record is denied); require the interaction mutation permission (the one behind `canResolve`) and a locked record-level ticket update decision before the client-consistency check and writes.
- **Attachment and association writes (F002, F015):** `canWriteTicket` delegates to the canonical record authorizer (read plus update); entity adapters gain an action-aware mutation guard for ticket, project task and asset that runs before URL resolution or storage.
- **Contact/client invariant (F010):** `TicketModel` validates, inside the insert transaction, that the contact belongs to the ticket's client, locking the contact row `FOR SHARE`; the batch preflight set becomes a UX fast-fail only. A composite database foreign key is the alternative; if chosen it needs a Citus-safe migration (see the `citus-migration-gotchas` skill) and is not the default.

## Ordering and risk notes

- Land the shared primitives (F016, F017, F018) first; every other change is a call-site migration.
- Locks: the ticket row `FOR UPDATE` plus `FOR SHARE` on authorization state add contention on hot tickets and on role/bundle rows; keep lock scope to the authorization rows actually read, take locks in a consistent order (ticket row first, then authorization state) to avoid deadlocks, and keep the transaction short. Bulk operations hold one lock set per ticket.
- Strict update schema can break legitimate UI payloads that currently send extra keys. Enumerate callers (`TicketDetails.tsx`, `QuickAddTicket.tsx`, `ticketDescriptionUpdate.ts`, `TicketDetailsContainer.tsx`, `moveTicketsToBoard` and the bulk wrappers) before tightening, and decide strict-reject versus strip with a test per caller.
- Update now requires record read as well as update: bundles that grant update without read will start denying; that is the intended invariant but should be called out in release notes.
- System admissions (auto-close, co-managed shared edits) must keep working; they bypass the user primitive by explicit typed admission, not by skipping checks.
- Client-portal principals losing access to MSP-only actions should be invisible to supported UI; verify no portal screen imports these actions.
- No data migration is required unless the composite-FK option for F010 is chosen.

## Security / Permissions

All changes are authorization or validation tightening. Denials for out-of-scope tickets follow existing concealment: client principals and `conceal: 'all'` callers see not-found; internal callers see permission-denied. Nothing in this plan may widen access.

## Open Questions

- Should update also evaluate the post-image record (so a user cannot move a ticket to a board, client or assignee outside their own scope)? Default in this plan: current row plus candidate-field checks on client/board/assignee changes via the candidate authorizer; confirm with the captain.
- Strict-reject versus strip for unknown update fields on legacy `updateTicket`.
- Whether `getTicketImportReferenceData` should ever serve client principals (current decision: no).
- F010: `FOR SHARE` contact lock versus composite foreign key.

## Acceptance Criteria (Definition of Done)

1. Each of the 15 source findings is either fixed with a regression test that fails without the fix, or refuted with concrete code evidence recorded in `SCRATCHPAD.md` (findings marked `verifyFirst` are confirmed against main before either outcome).
2. REST create by a portfolio-restricted principal (and an acting service principal with a narrower scope) cannot create a ticket for an out-of-scope client; nothing is written.
3. A bundle-narrowed internal user cannot update, bulk-update, delete, assign a team to, link a call to, or attach a document to a ticket outside their record scope through any of the actions and REST routes in this plan, including when read and update scopes differ.
4. Two-connection concurrency tests show a scope change between preflight and write causes delete (server action and REST), team assignment (server action and REST), legacy `updateTicket`, `updateTicketWithCache` and a bulk wrapper to fail rather than commit (T002, T003, T019, T021, T023); cached update and bulk wrappers also deny a user whose update is allowed but read is denied (T020).
5. `closed_at`/`closed_by` and other server-owned fields cannot be persisted by generic update, no-op status writes, or `attributes.watch_list` writes through any update path. This is proven behaviorally through legacy `updateTicket`, `updateTicketWithCache`, the bulk wrappers and `TicketService.update`, not only by a schema unit test (T006, T022).
6. Client-portal principals are refused by `addTicket`, `importTickets`, `getTicketImportReferenceData`, and the telephony picker/link actions before any data is read or written. The telephony link action has its own client-principal test case (T012), alongside the picker (T011).
7. Batch duplicate cannot create a ticket whose contact no longer belongs to the ticket's client.
8. The locked primitive's delete variant retains the `ticket:delete` RBAC check, and concealment (404 versus 403) is preserved on server-action delete and update paths as well as REST (T016, T024).
9. Legitimate in-scope MSP flows, auto-close, and co-managed shared edits still pass their existing tests.

## Source cards

`source-findings.md` in this folder is a verbatim, lossless copy of every source card; do not edit it.

| Card id | Original title | Original PR | Features |
|---|---|---|---|
| `85ad702a-cb58-5c06-8ff0-fb68e6bd9f40` | Security: tenant-scoping in TicketService.create | #4300 | F001 |
| `9d9109e2-b87a-5917-8999-38a836ebc957` | Security: authz in canAccessTicket | #4283 | F002 |
| `5120452c-5758-5112-8fa7-6853f9cc74e3` | Security: authz in authorizeTeamAssignment | #4171 | F003 |
| `e1cac80a-11a6-55f6-9479-ba5fe76e689f` | Security: 2 findings in telephonyActions.ts | #4091 | F004, F005 |
| `a0c46cec-7d3d-58ae-b077-bd7b0f0a9947` | Security: authz in performTicketDelete | #4157 | F006 |
| `29a8636d-428b-535b-b908-423e13f20207` | Security: 2 findings in ticketImportActions.ts | #3688 | F007, F008 |
| `8ae86af7-f3c9-5407-9d96-547524b246e7` | Security: authz in TicketService.update | #3688 | F009 |
| `552920e2-24c9-54f9-9fda-5aa842d73baf` | Security: authz in duplicateTicketBatch | #3700 | F010 |
| `dba3324f-f939-54e0-a789-e97100f177f4` | Security: authz in updateTicketWithCache | #4229 | F011 |
| `a1db73e1-5f3a-582d-8b4a-293c87c6782f` | Security: authz in updateTicket | #4025 | F012 |
| `fc1c22f7-6fcf-57dc-872d-33ed04baaad3` | Security: authz in ticketUpdateSchema | #4025 | F013 |
| `26362e29-fac5-5d4f-b9dc-e89ed7938fa9` | Security: authz in addTicket | #3876 | F014 |
| `6a3280af-b26c-5a31-82e1-58a5a4e35894` | Security: authz in ticketAdapter.assertCanAttach | #3980 | F015 |
