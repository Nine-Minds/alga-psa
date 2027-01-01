# PRD — ITIL boards: one set of rules

- Slug: `itil-remediation`
- Date: `2026-11-21`
- Status: Draft (revised after review, 2026-11-21; all decisions made, 2026-11-22)

## Summary

A ticket board is either ITIL or not. An ITIL board uses the five ITIL priorities (chosen through Impact × Urgency) and the standard ITIL category set; every other board uses the tenant's own priorities and categories. Today that rule is enforced in a few places and ignored in most, the standard categories only work on the first ITIL board of a tenant, and board setup behaves differently depending on which entry point created the board.

This plan puts the rules in one shared place, makes every screen that offers a priority or category and every path that writes one use them, gives each ITIL board its own categories, makes board setup identical on the web and the REST API, and adds tests and a build guard so the rules stay applied.

## Problem

1. **Tickets get a priority that does not belong to their board.** The priority/board check from PR #3880 (`packages/tickets/src/lib/ticketFieldReferences.ts`) runs on MSP create and update, REST create and update, and templates and recurring tickets. It does not run on client portal create, inbound email, CSV import, service requests, workflow actions, Teams, inbound webhooks, bundle sync, RMM and Huntress alert tickets, telephony, renewal tickets, or the Activities inline priority picker. Several settings screens that feed those paths (inbound email defaults, workflow designer, Huntress, inbound webhooks, service requests) offer priorities of both kinds.
2. **ITIL categories only work on the first ITIL board.** `ItilStandardsService.copyItilCategoriesToTenant` creates one set per tenant, stamped with the `board_id` of the first board that enabled ITIL. The main ticket form lists them by flag, but nine other pickers filter by `board_id` alone and come back empty on any other ITIL board, and the validator at `ticketFieldReferences.ts:211` rejects the category the picker just offered, so templates and recurring tickets cannot save one there.
3. **The standard set is matched by name.** The copy step looks up existing rows by name across the whole tenant and flags whatever it finds, so a tenant's own "Hardware" category on another board becomes an ITIL row with ITIL children hung under it. The Impact × Urgency result is turned into a priority with `priority_name LIKE 'P{n} -%'`; if nothing matches, whatever priority the client sent is kept.
4. **Board setup depends on the entry point.** The REST board API writes a raw row: no statuses, no default priority, no ITIL rows, and delete skips every check the web runs. On the web, the default priority is chosen before the ITIL priorities exist. The server accepts a board whose categories and priorities are of different kinds although the settings screen offers one switch. A board's kind cannot be changed from the UI at all.
5. **The automatic SLA policy for a new ITIL board depends on a page render.** The hook that creates it is a module-level variable registered from an MSP layout component, not at server startup, and is skipped silently when unset. Board creation runs as a server action called from a client component, which Next bundles separately from the layout, so the action may never see the registration. The policy is found by its name. Workflow `TICKET_SLA_STAGE_*` events are computed from a hard-coded table of hours instead of the ticket's SLA.
6. **Category and priority writes have holes.** `updateTicketCategory` accepts arbitrary fields including the ITIL flag and `board_id`; web `deleteCategory` has no permission check; the reference-data delete used by onboarding has neither a permission check nor an ITIL guard; the priority model spreads its input into the insert (`packages/reference-data/src/models/priority.ts:60`), so a crafted call can set the ITIL flag and level; the Activities inline priority picker writes a ticket's priority with no check.

## Decisions

Decided by Natallia (2026-11-21):

- D1. **No SLA is added where it was never configured.** No migration, backfill or edit assigns an SLA policy to an existing board.
- D2. **New ITIL boards keep getting the "ITIL Standard" SLA policy automatically.**
- D3. **Tickets that already break the rules stay editable, and nothing rewrites them silently.** Checks look only at what a change touches. No migration changes a ticket's priority, Impact or Urgency.
- D4. **No new mixed boards.** A board's categories and priorities must be of the same kind. Existing mixed boards are left as they are and keep working.

Settled in review (2026-11-21):

- D5. **A direct priority change on an assessed ITIL ticket clears Impact and Urgency** to "Not assessed". No values are stored that nobody chose. It follows that Impact and Urgency may be empty on an ITIL ticket.
- D6. **Changing an existing board to ITIL does not give it the ITIL SLA policy** (D1). The switch summary tells the admin what SLA the board will have.
- D7. **Workflow `tickets.create` and inbound webhook create fall back** rather than refuse, so an automation never loses a ticket.
- D8. **The ITIL level of a ticket is read from its priority**, not stored on the ticket.

Decided by Natallia (2026-11-22):

- D9. **Every ITIL board owns its own copy of the standard categories**, the way non-ITIL boards own theirs. Categories already attached to an ITIL board that are not standard rows are listed. Priorities stay shared across the tenant.
- D10. **Where a category list spans boards, a standard category is shown once** and matches every board's copy, in filters and in reports.

## Goals

- One shared module holds the rules: which priorities and categories a board offers, whether a priority or category is valid for a board, the ITIL priority for an Impact × Urgency pair, and the default priority of a board.
- Every picker lists through that module. Every ticket create and update is checked through it.
- Every ITIL board has its own standard categories, identified by a link to the standard row, never by name.
- Web and REST board create, update and delete run the same code. A board's kind can be changed through a supported action.
- The SLA hook is registered at startup; the ITIL policy is identified by a flag; SLA stage events use the ticket's real SLA.
- Only ITIL seeding can mark a priority or category as ITIL.
- A test suite runs every surface against a second ITIL board, and a build guard catches new code that bypasses the rules.

## Non-goals

- Repairing existing tickets, or a bulk "map old priority to new" tool.
- Assigning SLA policies to existing boards (D1).
- Per-board priorities. Priorities stay tenant-wide in two families.
- Supporting mixed boards as a feature (D4).
- Adding Impact and Urgency inputs to REST v1 or mobile ticket create. API callers keep setting a priority directly.
- Changing how an SLA policy is resolved (client, then board, then tenant default), including the case where the resolved policy has no target for the ticket's priority.
- Dropping `tickets.itil_priority_level`, `categories.is_from_itil_standard`, or the ten legacy `boards.display_*` columns.
- Merging the two Priority models (`packages/tickets/src/models/priority.ts`, `packages/reference-data/src/models/priority.ts`) or the duplicated SLA policy resolver.
- Deleting categories left without a board by the migration or by a board delete.

## Rules

**R1. Board kind.** `category_type` and `priority_type` must be equal on create, and on any change of either. An existing mixed board can still be edited in every other respect.

**R2. Categories belong to a board.** A category is valid for a ticket when `category.board_id` equals the ticket's board; a subcategory must belong to that same board and be a child of the ticket's category. This is the same rule for ITIL and non-ITIL boards.

- Each ITIL board owns a copy of the standard set. Each standard row carries `standard_category_id`.
- While its board is ITIL, a standard row cannot be renamed, re-parented, moved or deleted, and no other category can be added to that board (settings, REST, CSV import, copy between boards).
- Categories already attached to an ITIL board that are not standard rows stay attached, are listed and remain editable. Re-submitting their existing board id is an edit, not an addition to the board; moving another category into the board is still refused.
- A write that supplies a standard category belonging to another board is translated to the ticket's board's copy of the same standard category before it is checked. Integrations, workflows and API callers that hold one board's id keep working on every ITIL board.
- A category with no board is offered by no picker and is not accepted as a new selection. A ticket that already holds one keeps it and stays editable (R5).

**R3. Priorities come in two families.** A ticket priority is valid for a board when its family (`is_from_itil_standard`) matches the board's `priority_type`. The flag and `itil_priority_level` are set only by ITIL seeding.

**R4. Impact × Urgency.** Applies only on a board with ITIL priorities.

| The write supplies | Result |
|---|---|
| Impact and Urgency | Priority is the matrix result, found by `itil_priority_level`. A supplied `priority_id` is ignored. |
| Only one of them | Refused on interactive paths; both dropped on automated paths. |
| A priority only, ticket has no Impact/Urgency | Accepted if it is an ITIL priority. Impact and Urgency stay empty ("Not assessed"). |
| A priority only, ticket already has Impact/Urgency | Accepted if it is an ITIL priority. Impact and Urgency are cleared to "Not assessed" (D5). |

On a board with the tenant's own priorities, Impact and Urgency are not stored. That includes a
ticket template's stored pair: `recurringTicketTemplates.integration.test.ts` case #9 predates this
card and asserted that a template's Impact and Urgency always reach the generated ticket, which was
true only because the generator stored them unconditionally. The case now generates on an ITIL
board, where the pair decides the priority and is stored, and on a board with the tenant's own
priorities, where the pair is dropped and the template's priority stands on its own.

**R5. Only what a change touches.** An update checks the priority when it changes the priority or the board, and the category when it changes the category, subcategory or board. A ticket that already breaks R2 or R3 can still be edited in every other field.

**R6. Refuse or fall back.** A path with a person or API caller who sees the error refuses an invalid value. A path with nobody to see it never drops the ticket.

| Refuse with a field error | Fall back |
|---|---|
| MSP create and update, create from asset | Inbound email |
| Client portal create | RMM and Huntress alert tickets |
| REST v1 create, update, create from asset (and mobile, MCP and chat through it) | Telephony auto-ticket |
| CSV import (per row) | Contract renewal ticket |
| Teams message action and guest intake, manual telephony ticket | Workflow `tickets.create` (D7) |
| Workflow `tickets.update_fields`, `assets.create_maintenance_ticket` | Inbound webhook create (D7) |
| Inbound webhook update | Service request provider |
| Templates, recurring schedules (already) | Data-migration import |
| Bundle sync (the child keeps its own priority), Activities inline picker, co-managed edit | |

Fall back means: the configured priority if it fits the board; otherwise the board's default priority (R7); otherwise the configured priority unchanged. A category that does not belong to the board and cannot be translated (R2) is dropped.

**R7. Default priority of a board.** `boards.default_priority_id` if it fits the board; otherwise the level-3 ITIL priority on an ITIL board, or the lowest-order ticket priority of the tenant's own on other boards; otherwise none.

**R8. SLA.** Creating a board with ITIL priorities on a PSA tenant creates the "ITIL Standard" policy if the tenant has none, adds any missing targets for the ITIL priorities, and assigns it to the new board unless the board already has a policy. Nothing else assigns a policy, including a change of board kind (D6). AlgaDesk tenants are skipped as today.

Concurrent board creation serializes ITIL SLA initialization per tenant until transaction completion, including the initial absence of a policy and missing-target top-up. T085 exercises the shared create path on two PostgreSQL connections with existing priorities, rather than category seeding on pre-created boards. Both boards must commit with one policy, one target per priority and their own categories and statuses; existing targets and existing boards remain unchanged.

**R9. Matching tickets by category across boards.** The ticket list filter lists every category of the tenant on every tab, and so does the client portal filter. There, a standard category appears once, and choosing it matches that standard category on every board in scope. The match lives in the predicate engine, so it applies equally to ticket list filters, saved view filters and checklist apply rules, and a stored value that holds one board's copy is treated the same way: existing links, views and rules keep matching the same tickets. Non-standard categories are listed and matched as today. REST ticket stats already group by category name.

MSP view loading carries both live-copy aliases and retained filter identities from the tenant-scoped
option loader. Named views use the same alias information as board/tenant defaults before validating
`categoryId`, `categoryIds` and `excludeCategoryIds`. Deleted standard copies remain valid selections
while a live standard copy exists. Retained ids stay separate from label aliases: a historical custom
selection still matches its exact category plus the standard copies, without relabeling the custom row.

## Users and Primary Flows

1. **Admin sets inbound email defaults.** Picks a board; the priority list shows only priorities that fit it. A row saved earlier with a priority that does not fit shows a warning that emails use the board's default priority until it is changed.
2. **Technician works on a second ITIL board.** The category picker lists the standard categories; templates and recurring schedules for that board save with a category; a saved view on that board keeps its category filter.
3. **Admin creates an ITIL board** from settings, onboarding or the REST API: it has statuses, its own standard categories, a default priority of the right family and, on PSA, the ITIL SLA policy.
4. **Admin changes a board's kind.** Opens the board, chooses "Change board type", sees how many open tickets and settings will no longer fit and what SLA the board will have, confirms. Tickets, settings and the SLA assignment are not changed.
5. **Technician opens a ticket created by email on an ITIL board.** It shows its priority and "Not assessed" for Impact and Urgency; choosing both recomputes the priority.
6. **Technician edits an old ticket whose priority does not fit its board.** Changing the title or status saves. Changing the priority offers only fitting priorities.
7. **Dispatcher filters all boards by "Hardware".** One entry; tickets from every ITIL board come back.

## UX / UI Notes

All new strings go through `t()` in every locale; every new interactive element has a kebab-case `id`.

- **Inbound ticket defaults** (`packages/integrations/src/components/email/forms/InboundTicketDefaultsForm.tsx`): priority select filtered by the selected board; changing the board clears a priority that no longer fits; inline warning on a stored value that does not fit or no longer exists; the same warning as a badge in the defaults list.
- **Boards settings** (`packages/tickets/src/components/settings/BoardsSettings.tsx`): the single ITIL switch on create stays. The edit dialog gains "Change board type" (`board-change-type-button`) opening a confirmation. A legacy mixed board shows both kinds read-only.
- **Change board type confirmation** lists: open tickets on the board whose priority will not fit; inbound defaults, templates and schedules for the board whose priority will not fit; and the board's SLA after the switch — "no SLA policy", or "policy X has no targets for the priorities this board will use, so new tickets get no due dates".
- **Categories settings** (`CategoriesSettings.tsx`): standard identities show a "Standard" badge; edit/delete are disabled for standard rows on ITIL boards, including inactive boards in All. Retained custom rows remain editable, and add is disabled on ITIL boards; the copy dialog offers only non-ITIL boards as targets.
- **Ticket detail and quick add** (`TicketInfo.tsx`, `bento/BentoHero.tsx`, `QuickAddTicket.tsx`): on an ITIL board with empty Impact and Urgency, show the stored priority and "Not assessed".
- **CSV import dialog** (`TicketImportDialog.tsx`): priority mapping uses each row's board; on an ITIL board unmatched categories are reported per row, with no "create new".
- **Priority pickers elsewhere** show only priorities that fit the selected or the ticket's board: workflow designer (both copies), Huntress settings, co-managed ticket edit, service request editor, create ticket from asset, Activities inline picker, mobile ticket detail.
- **All-boards and client portal category filters**: one entry per standard category (R9).

## Data Model and API

- `categories.standard_category_id uuid NULL`: the `standard_categories.id` a row was copied from. Partial unique index on `(tenant, board_id, standard_category_id)` where not null. `is_from_itil_standard` stays and is kept equal to "has a standard link".
- `itil_category_remap (tenant, remap_id, kind, board_id, standard_category_id, old_category_id, new_category_id, old_parent_category, created_at)`: the migration's journal. `kind = 'replace'` is the row the plan asks for — one per category id the migration replaced on a board, looked up by `(board_id, old_category_id)`. An `identity` row retains the original category-to-standard mapping for runtime translation and matching, even when no board-scoped reference was replaced. The other four kinds are what `down()` needs and nothing else can derive: `'insert'` (a copy the migration created), `'reparent'` (a standard child whose parent moved, with the parent it had), `'unflag'` (a row that lost `is_from_itil_standard`) and `'flag'` (a row whose flag was set). Kept after the migration.
- `sla_policies.is_itil_standard boolean NOT NULL DEFAULT false`, at most one per tenant.
- `boards.display_itil_impact` and `boards.display_itil_urgency` are no longer read or written by this version; the columns themselves are dropped in a follow-up release (see "Deviations for the operator").
- `tickets.itil_priority_level` stays but is no longer written or accepted from clients; readers take the level from the priority row (D8).
- The SLA hooks in `packages/tickets` (ITIL policy setup, SLA cancellation) are held on `globalThis`, the way `ticketListViews.ts` and `ticketResponsibility.ts` hold their providers, because Next builds separate module instances for startup code and server actions.
- Shared module `shared/lib/tickets/boardFieldRules.ts`: plain functions taking a knex connection or transaction and a tenant, so server actions, REST services, co-managed and `shared/workflow` can all call it. The Impact × Urgency matrix moves to `shared/lib/itil/priorityMatrix.ts`.
- REST: `GET /api/v1/tickets/priorities` accepts `board_id` and returns `itil_priority_level`. Board create, update and delete behave like the web. Board `PUT` with a changed kind runs the type switch. Category create, update and delete enforce R2. The priority API stays read-only. OpenAPI is regenerated.

### Board lifecycle: one create

The create itself is `createBoardRecord` in `shared/lib/tickets/boardCreateCore.ts` — below every
package that needs it. It owns the kind check (R1), the default-priority family check (R3), the
row, the default priority (R7), the standard statuses and `BOARD_CREATED`. Two things are injected,
because they live above it: the ITIL standards setup, and a status list the caller brings (an
explicit list, or a copy of another board's). A caller that asks for an ITIL board without the ITIL
setup hook is refused, so no runtime can produce an ITIL board with no standard categories.

`updateBoardCore` and `deleteBoardCore` stay in
`packages/tickets/src/services/boardLifecycle.ts`, beside the thin `createBoardCore` that wraps the
shared create with the ITIL setup and the status helpers. Who calls what:

- the board server actions, the REST `BoardService` and the onboarding wizard call
  `createBoardCore`;
- the reference-data board import calls the creator the tickets package registers at startup
  (`packages/reference-data/src/lib/boardCreator.ts`), because `packages/tickets` depends on
  `packages/reference-data` and a direct import would be a cycle;
- the Temporal worker's co-managed provisioning calls `createBoardRecord` directly: it can import
  neither package (`@alga-psa/tickets` has no build, and the worker compiles the sources it
  imports), and `shared` it already compiles in. A provisioned "Service Desk" therefore has the
  statuses and the default priority a board made in settings has — the direct insert it replaced
  had no default priority at all.

`TicketModel.findOrCreateBoard` and the `createBoardFromEmail` chain (the server action, the
`EmailService` method and the workflow action) had no callers — by name or by import — and are
deleted.

One exception, by design: the AMP workspace import creates boards of its own
(`AmpWorkspaceImportService`'s "Imported workspace", and the generic `work_boards` projection in
`workspaceAppliers.ts`). It is a create-only projection of a package that brings its own statuses,
priorities and categories, so going through the one create would fabricate catalog rows the package
owns. It cannot produce an ITIL board: no AMP field maps to `category_type` or `priority_type`
(neither the spec's `work_boards` fields nor `WORKSPACE_MAPPING`), so both boards take the column
default `custom`, imported priorities carry no standard flag and imported categories arrive without
a board. T322 pins that, so an AMP field that changed it would fail there — and would then have to
go through the one create, which seeds the set.

**An ITIL board that is missing its standard set** (F158). The migration gives every ITIL board its
set and every board created afterwards is seeded, but the migration runs before the new image serves
traffic: a board the previous version creates in that window gets no per-board set, and until now
nothing would ever give it one. The seeding is therefore reached from a third place in the same
module — `updateBoardCore` runs the same idempotent ensure for a board that is and stays ITIL — so
saving the board repairs it. The residual gap is honest: a board nobody saves or switches keeps an
empty category list, which is exactly the symptom that makes an admin open it.

### Category migration

One migration, idempotent, run per tenant, Citus-safe (self-contained `tenantDb` shim, values selected then updated by parameter, `transaction: false`). The order matters: the mapping is built and used before any flag is cleared.

1. **Add** `standard_category_id` and create `itil_category_remap`.
2. **Map.** For every flagged category, wherever it sits — on an ITIL board, on a non-ITIL board, or with no board — find the standard row it corresponds to by name and parent name. This is the only name match, and it runs once. Persist every mapped identity in the journal before clearing links, including rows used only by settings without a board. Children hung under a flagged parent are mapped through that parent, including a tenant's own category that the old name match flagged.
3. **Give every ITIL board its own set.** Rows already on that board are linked in place and keep their ids. Missing standard rows are inserted, parents first. A standard child on the board whose parent sits on another board, or on none, is re-parented to the board's own parent.
4. **Re-point.** Every reference held by an ITIL board to a mapped category that is not that board's own is moved to the board's copy of the same standard category, and the pair is written to `itil_category_remap`:
   - `tickets.category_id` and `subcategory_id`
   - `ticket_templates`, recurring definitions, their overrides and client overrides
   - `inbound_ticket_defaults`
   - saved views: `categoryId`, `categoryIds` and `excludeCategoryIds` in `boards.list_view_settings`, and in `list_views.settings` when the view's filters name a single ITIL board
   - settings that hold a board and a category together: Huntress settings, workflow `tickets.create` inputs with a fixed board, inbound webhook `handler_config` with a static board, checklist rules that name a board (both legacy columns and executable version-1 `where` predicates, with singleton board scope propagated through nested branches)

   Settings that hold a category without a board (workflow `tickets.update_fields`, a checklist rule with no board, a view spanning all boards) are not re-pointed. They keep working through translation at write time (R2) and standard-aware matching (R9), both consulting the retained identity when the original row no longer has a standard link.
5. **Clear** the flag and link on every mapped row that is not on an ITIL board. They become ordinary categories: of their board if they have one, boardless otherwise. No row is deleted.
6. **Add** the unique index.

Outcomes worth stating:

- **The set sits on a board that is no longer ITIL** while other boards are: each ITIL board gets a full copy and its tickets move to it; the original rows stay on the non-ITIL board as that board's own categories.
- **A tenant's own category was flagged by name** and ITIL children were hung under it: the ITIL board gets its own parent, the ITIL children move under it, and the tenant's category keeps its board, its own children and its tickets, without the flag.
- **Flagged categories with no board** (left by deleting the last ITIL board while tickets still used them): references from ITIL boards move to the board's copy. Tickets on other boards keep pointing at them; the rows stay, without the flag or a board, and R2 applies to them.
- Step 4 keeps every ticket on the same category by meaning; only the id changes. No ticket on a non-ITIL board is touched.

#### How it writes while the previous version is still serving

The migration runs before the new image serves traffic, so the version it runs beside still saves
these rows. Three rules follow from that (F157):

- **One short transaction per change, under a 2s `lock_timeout`, retried.** This is the
  repository's convention for a busy table (`categories`, `tickets`) — `SET LOCAL lock_timeout`
  inside the transaction that writes, as `20261118120000` does. With `transaction: false` each
  statement holds its lock for its own length, so a save in flight delays one statement rather than
  the migration, and a statement that cannot take the lock in 2s is tried again. The DDL on
  `categories` (add column, and the drop in `down()`) follows the same bound.
- **A stored JSON site is re-read under lock before it is written.** The scan that finds candidates
  reads the whole tenant without locks and may be stale by the time a row's turn comes, so the row
  is locked, read again, and the swap applied to *what was just read*; the condition that decides
  whether the row belongs to this board (the view's `boardId`, the RMM settings' board, the
  webhook's board literal, a recurring override's effective board, a workflow step's fixed board)
  is part of the document and is re-checked there. An admin who saved that row in the gap keeps the
  change and still gets the swap.
- **The journal row goes in before the change it describes, in the same transaction.** A stop in
  the middle can therefore leave neither a change `down()` cannot see nor a journal row for a
  change that never happened. `replace` pairs already journalled are loaded per tenant, so a re-run
  of a half-finished step records nothing twice; the `insert` id is minted before the insert for the
  same reason. The memory of a pair journalled by **this** attempt belongs to that attempt alone: an
  attempt the lock bound cuts short rolls its journal row back, so the attempt that replaces it
  writes the row again.

### Reversal

`down()` reads `itil_category_remap` newest first and undoes each kind: `'replace'` moves every reference in step 4 back to its old id, `'reparent'` restores the parent, `'unflag'` restores the flag, `'insert'` deletes the copy, and `'identity'` needs no reversal because it changes no category. Links need no restoring: the column is dropped with the table at the end. The table is otherwise kept, so a setting found later that still holds an old id for a board can be corrected by looking up `(board_id, old_category_id)`.

One limit, by construction: if a board referenced both its existing copy and another mapped row
for the same standard category, `up()` combines those references onto the board's copy. The journal
records category pairs, not individual record/field provenance. `down()` cannot distinguish those
references and reverses the pair in journal order, including references that already used the
correct copy before `up()`. This is not exact restoration of the original reference ids.

## Rollout

Each phase is shippable on its own, in this order:

1. **Shared rules and the email fix.** Smallest change that stops new tickets being created with a priority that does not fit, for every tenant whose board has a fitting default.
2. **Second-ITIL-board test suite**, with each surface marked expected-fail until its phase lands.
3. **Categories.** The migration, the switch of the three flag-based listers to `board_id`, and the cross-board filter grouping (R9) ship in the same release. With only some of them deployed, ITIL boards list either nothing new or every board's copy, and cross-board filters show one entry per board.
4. **Writers**, creates first (one funnel exists), then updates.
5. **Priority pickers.**
6. **Board lifecycle and type switch.**
7. **SLA.**
8. **Cleanup, guard, docs.**

## Commit groups

The work lands as 16 commits, one per group, in this order. Every feature and test in `features.json` and `tests.json` carries its `commitGroup`, and both files are ordered by group. A group is committed only when all of its features and tests are implemented; a test lives in the group of the feature it covers.

| # | Commit group | What the commit delivers | Features | Tests | Needs |
|---|---|---|---|---|---|
| 1 | `core-rules` | The shared rules module, the matrix, ITIL priority seeding by level, priority write whitelist | F001–F013 | T001–T031 | — |
| 2 | `email-hotfix` | Inbound defaults form, save check, warning; email falls back | F014–F019 | T032–T042 | 1 |
| 3 | `test-harness` | Fixture with two ITIL boards and the surface suite, all rows expected-fail | F020–F021 | T043–T044 | 1 |
| 4 | `category-schema` | The category migration, remap table, reversal, dev seeds | F022–F037 | T045–T074 | — |
| 5 | `category-rules` | Listing and validity by board, per-board seeding, translation between boards' copies, locks, permission and whitelist fixes | F038–F056 | T075–T106 | 1, 4 |
| 6 | `category-filters` | One entry per standard category in filters; standard-aware matching in the predicate engine; view loader translation | F057–F060 | T107–T118 | 4, 5 |
| 7 | `impact-urgency` | Impact × Urgency rule on MSP paths, service requests, templates; level derived; "Not assessed" | F061–F068 | T119–T133 | 1 |
| 8 | `writers-create` | The rule inside `TicketModel.createTicket` and every create path | F069–F081 | T134–T154 | 1, 5, 7 |
| 9 | `writers-update` | Patch preparation at every update site, board moves, bundle sync | F082–F091 | T155–T170 | 1, 5, 7 |
| 10 | `priority-pickers` | Every priority picker lists by board | F092–F102 | T171–T183 | 1 |
| 11 | `board-lifecycle` | Shared create, update and delete for web and REST; no mixed boards | F103–F112 | T184–T196 | 1, 5 |
| 12 | `board-type-switch` | The switch action, its summary and the settings dialog | F113–F121 | T197–T212 | 11 |
| 13 | `sla` | Hooks on `globalThis` and registered at startup, policy flag, target top-up, single defaults, real-SLA stage events | F122–F129 | T213–T227 | 7, 11 |
| 14 | `cleanup` | Dead code and the two unread board columns | F130–F134 | T228–T232 | 7, 13 |
| 15 | `guard` | Build guard and writer contract test | F135–F136 | T233–T235 | 8, 9, 10 |
| 16 | `docs` | Rewritten ITIL doc, report script, OpenAPI | F137–F140 | T236–T239 | all |

Releases: commits 1–2 can ship alone as the hotfix. Commits 4, 5 and 6 must reach production together (see Rollout). Everything else can ship as it lands.

## Risks

- **Paths that start refusing.** Client portal create, CSV import, Teams, workflow `update_fields`, inbound webhook update and REST category writes did not validate before. Callers that relied on that get a field error. The messages name the field, the value and the board.
- **Categories that become visible.** Categories attached to an ITIL board that are not standard rows are hidden by the main picker today and will be listed after phase 3.
- **Ids stored where the migration cannot see them.** A setting that stores a category id without a board cannot be re-pointed. Writes translate it (R2), the predicate engine matches it by standard category (R9), and the view loader translates it instead of dropping it. A free-form workflow expression that compares a ticket's category to a literal id is not covered: it keeps matching on the board that holds the original row and stops matching on other ITIL boards.
- **Cross-board grouping changes filter semantics.** A link that today returns one board's "Hardware" tickets from an all-boards view returns every ITIL board's after R9.
- **SLA stage events.** Building them from the ticket's SLA means tickets without an SLA emit none. Workflows keyed on those events for such tickets stop firing.
- **A board switched away from ITIL keeps an ITIL-only SLA policy.** New tickets there get no due dates until the admin changes the policy. This follows from D1; the confirmation says so.
- **Hook at startup.** `registerSlaIntegration` pulls server-only dependencies; it must be imported the way `initializeApp` imports its other registrations. The registration only reaches server actions because the hooks are held on `globalThis`; a test loads the module twice to prove it, and one runs against a production build.

## Open Questions

None. Items still to verify in code before implementation are listed in `SCRATCHPAD.md`.

## Deviations for the operator

Where the built thing differs from this plan as written, or goes beyond it. Everything else in
`features.json` and `tests.json` is implemented as described.

### Items implemented differently from their description

- **F134 / T232: the column drop is deferred to a follow-up release.** The drop of
  `boards.display_itil_impact` and `boards.display_itil_urgency` cannot ship with this PR.
  Migrations run before traffic moves to the new version, and the version in production still
  selects both columns (`packages/tickets/src/actions/ticketCategoryActions.ts`) and inserts them
  on board create (`packages/tickets/src/actions/board-actions/boardActions.ts`), with readers in
  QuickAddTicket, TicketInfo, BentoHero and `useTicketFieldReferenceData`. Between the migration
  and the cutover — and after any rollback — ticket forms and board create would fail for every
  tenant on the running version. The migration is removed from the branch;
  `20261124120200_drop_board_itil_display_columns.cjs` is not part of this release. Both columns
  are `boolean DEFAULT false`, so this branch's create, which names neither, inserts cleanly while
  they are still there. What stays: no code reads or writes them, both keys are still accepted and
  stripped on the way in, and the REST response no longer describes them. A later release drops
  the columns on their own.

- **T214 ("the same holds in a production build, for the server action and for `POST
  /api/v1/boards`").** Now proven on a real production build, not only by the double-bundle unit
  test: `scripts/check-itil-sla-on-production-build.mjs` signs in through the auth routes, finds
  the `createBoard` action id in the built client chunks, posts it to a client-portal route the
  server reference manifest allows, and also calls the REST create. Both boards came out with the
  ITIL Standard policy. The script is not in CI — it needs a built, started server and a seeded
  user — so the double-bundle test remains the gate and this stays a hand-run check. The run is
  recorded in the SCRATCHPAD.

- **F111 ("reference-data board import and the onboarding board insert go through the shared
  create"), and beyond it.** The import could not import `@alga-psa/tickets` (the dependency runs
  the other way) and so had a second insert of its own. It now calls a creator the tickets package
  registers at startup through `packages/reference-data/src/lib/boardCreator.ts`, the way the SLA
  hooks are registered. Two bugs went with that second path: the standard board's kind was never
  mapped (an imported ITIL board came out custom), and `BOARD_CREATED` was published twice.

  Three more creates were found afterwards, beyond F111 as written. The create core moved to
  `shared/lib/tickets/boardCreateCore.ts` (see "Board lifecycle: one create") so the Temporal
  worker, which can import neither package, could call it for a co-managed workspace's "Service
  Desk" — that board had no default priority at all before (R7). `TicketModel.findOrCreateBoard`
  and the `createBoardFromEmail` chain had no callers by import or by name and are deleted. There
  is one board create.

  Board import also shares its transaction outcome: any lifecycle failure rejects the whole
  import and rolls back earlier items, partial setup and queued creation events. Explicit user
  skips and preflight duplicates still produce skipped results. An application-level setup
  refusal must never be caught as a skipped row after the board insert (F105/F111, T294).

- **`findTicketPatchBoardFieldProblems` (F005) has no direct product caller, and stays.** It is
  R5 stated at the patch level — "check the priority only when the patch changes the priority or
  the board, the category only when it changes the category, the subcategory or the board" — and
  it is what PR #3880's public `findTicketUpdatePriorityBoardTypeProblem` in
  `packages/tickets/src/lib/ticketFieldReferences.ts` delegates to (F004). That helper is the one
  this plan's non-goals keep rather than merge away, and its own suite
  (`priorityBoardType.integration.test.ts`, T136's "existing tests pass") drives it. The writers
  go through `prepareTicketFieldPatch`, which decides what a patch touches for itself because it
  also rewrites the patch; the two are not interchangeable. Deleting F005 would leave F004's
  helper with a second copy of the rule, which is the drift this plan exists to remove.

- **T227 ("closing a ticket through the server action cancels its SLA timer").** The hook hangs
  off the delete, not the close — there is no close path that cancels — so the test drives
  `deleteTicket` with a cancellation hook registered from outside the action's module. The
  description's point (a server action reaches what startup registered, with no page rendered) is
  what the test checks.

- **F099 ("CSV import dialog maps priorities using each row's board, not the default board").**
  The dialog has no per-row board to map against: it drops a `board` column on purpose (step 2
  says "All tickets will be imported to this board", and the mapping step does not offer the
  field), so every row of one import goes to the board chosen there. The first round's per-row
  machinery could therefore never fire — it always fell back to the selected board — and has been
  replaced by the rule applied once for that board: its family is offered, and "Create new" is
  refused when it uses ITIL priorities. A row that *does* name its own board is honoured by
  `validateTicketImportData` and `processTicketRows`, which the API and data-migration paths use;
  that per-row rule is covered in `packages/tickets/src/lib/ticketImportUtils.test.ts` and
  `server/src/test/integration/itilCategoryBoardRules.integration.test.ts`. T179 is driven through
  the dialog for both board kinds.

- **The explicit clear of an assessment, and workflow `tickets.update_fields`.** The defect was
  real and is fixed in the shared rule. The shape cannot arrive from `tickets.update_fields`
  itself: that action's patch schema carries no `itil_impact`/`itil_urgency`, and neither does the
  REST ticket update schema. It arrives through `TicketModel.updateTicket`, the funnel both of
  those paths use, which is what T240 drives.

### Added beyond the feature list

- **F157, T319–T321: how the category migration writes.** Short transactions under a 2s
  `lock_timeout`, a locked re-read of every stored JSON site before it is written, and the journal
  row ahead of the change it describes. Described under "Category migration"; it changes nothing
  about what the migration produces.

- **F158, T322–T324: the per-board seeding reaches a board the deploy window missed**, the AMP
  import's boards are pinned as non-ITIL, and the guard now sees a ticket write whose table name
  and payload reach the call through variables (the AMP ticket projection, which stays a projection
  and is allow-listed with that reason). Described under "Board lifecycle: one create".

- **F159, T325: half an Impact/Urgency pair is refused when a ticket template is saved**, on a
  board that prices its priorities from the pair, with the shared rule's own message. Before this,
  such a template saved cleanly and every occurrence it generated failed later.

- **The published API text for board create, update and delete** described behaviour the code does
  not have (one of eight delete blockers; an ITIL cleanup the API deliberately never performs; a
  type switch reduced to "both columns move together"; and, in the registry override file, an
  instruction to create a status after creating a board, which the one create has done since F109).
  The 409 every delete blocker returns was undocumented. Corrected in the two sources the artifacts
  are generated from — `server/src/lib/api/openapi/routes/boards.ts` and
  `ee/docs/api-registry/lookups.json` — and regenerated.

- **Event connection recovery (F145, T255).** The slot log also records exhausted Redis
  connection attempts followed by repeated consumer-loop failures. `getClient()` cached the
  rejected connection promise, so the existing loop's backoff never attempted another connection.
  A failed setup now releases that promise and clears its connection state, allowing the next
  caller or consumer iteration to try again. Concurrent callers still share one pending attempt.
  Mocked-Redis tests cover setup failure, concurrent retry, and delivery of `TICKET_CREATED`
  after a disconnected client and a failed replacement connection. No Redis namespace, retry
  timing, policy resolution or board assignment changes.

  This repairs a reproduced delivery failure, but does not prove why the browser's two tickets
  were untracked. The slot also uses unscoped shared streams; the outstanding isolated delivery
  and browser acceptance checks below remain required.

- **SLA start failure delivery (F144, T253–T254).** Investigation of the browser's untracked
  tickets found a separate failure path: `startSlaForTicket` returns `success: false` on errors,
  but the ticket-created subscriber logged the failure and resolved. The event bus could then
  acknowledge delivery permanently. It now rejects inside the transaction, rolling back partial
  writes and allowing existing delivery recovery to retry, as the resolution handler already
  does. A successful lookup with no policy still resolves normally. Subscriber tests also drive
  post-commit stage publication using the actual deadline returned by the SLA service.

  This does **not** establish the cause of the reported browser failure. The slot log records
  successful event publication, unscoped Redis streams, and later ticket-not-found deliveries.
  Shared-infrastructure inspection or changes are outside this session's scope; delivery
  isolation and a fresh browser acceptance run remain outstanding. No policy resolution order,
  board assignment, backfill or migration is changed.

- **Final category consumer audit (F141–F142, T246–T249, T251).** Reference-data category import now
  checks the target board in its transaction; onboarding excludes ITIL targets. Project ticket
  linking/prefill filters and checklist options de-duplicate standard categories and translate
  other boards' ids. Global search indexes a standard category once, uses a deterministic link,
  removes old per-board index keys during its existing reconciliation, and refreshes the link when
  the representative is deleted. These extend R2/D9/R9 to consumers outside the original named
  surfaces; they change no settled decision.
  Co-managed and webhook priority lookups also share the server family predicate, including legacy
  null flags in the custom family. Their existing database tests now cover that case.

  Onboarding checks the category import's returned error envelope and displays it through the
  existing error handler. Thrown failures show a localized fallback. Both preserve the dialog,
  selected categories and target board for retry; a new attempt clears the prior success result
  (F141, T295). This closes the refusal presentation gap without changing category permissions.

- **Onboarding Current Categories (F142, T252).** The cross-board table also follows D10:
  standard parents and children appear once through the shared category grouping helper, and its
  total counts those displayed categories. Same-named custom rows remain separate. Only the display
  is grouped; the wizard retains every board-owned row for its board-specific write paths. The
  render tests cover full and partial standard sets, legacy flags and preservation of source rows.

- **Guard audit follow-up.** The read scanner parses TypeScript calls and raw SQL instead of
  guessing the callee from adjacent characters. Generic helpers, structural type arguments,
  arbitrary helper names, object aliases and Temporal workers are included. Every newly found
  read has a reason on the allow-list. The current inventory is in the SCRATCHPAD.

- **Migration timestamps after the latest main merge.** The branch's two migrations are now
  `20261124120000_itil_categories_per_board.cjs` and
  `20261124120100_flag_itil_standard_sla_policy.cjs`, after main's portal-notices migration.
  (A third, `20261124120200_drop_board_itil_display_columns.cjs`, was removed again — see the
  deferred column drop below.) Their bodies and relative order are unchanged. The review clone has applied the old filenames;
  its migration history must be reconciled with these names before the next migration run. This
  is slot maintenance, not a production repair or a new migration.

- **Two R9 surfaces the wider guard scan found.** `kbArticleActions.getKnowledgeBaseCategories`
  (the knowledge-base category picker) and `ghostUsage` (the inventory review filter) list every
  category of the tenant, so after the migration they would have shown one entry per ITIL board.
  Both de-duplicate through `dedupeStandardCategoriesForFilter`. Their consuming queries also
  use the shared standard-category predicate, including the Ghost Usage counts/classification
  query and both KB article-list actions (F146). Custom selections keep exact-id matching.

- **The onboarding wizard's default status.** Making the wizard go through the board create (F111,
  earlier round) left its own status loop clearing the default the create had just written. Fixed
  with the F111 work.

### Review corrections to the implemented rules

- **A retried swap is journalled, and the fall-back's trace reaches every create path
  (2026-11-30 review, F036/F037/F156, T326–T331).** The category migration's per-attempt journal
  memory is described in "How it writes" above. The fall-back's activity entry is now decided and
  written by one module (`shared/lib/tickets/boardFieldFallbackTrace.ts`) that the create funnel and
  the two writers inserting their own ticket row (RMM alerts, Huntress incidents) all call; the
  ticket-only service-request provider hands the funnel the configured priority instead of a
  pre-resolved one and keeps its own "no priority available" failure. The other automated paths
  (inbound email, the inbound webhook, telephony, renewals, workflow `tickets.create`, the AMP
  applier) already reach the funnel with the values they were configured with. A category R2
  translates to this board's copy of the same standard row is not an adjustment — the ticket holds
  the category that was configured — so only a configured category the ticket was saved **without**
  is recorded, beside a swapped priority.

- **Saved priority reported, single-category delete keeps its identity (2026-11-28 review,
  F147/F148, T307/T308).** Workflow `tickets.create` runs with the fall-back policy, so the
  priority it stored can differ from the one the step asked for; it now returns the reloaded row's
  priority, as it already did for the status, and the inbound-email create's activity entry records
  the resolved priority rather than the defaults row's. No other echoed field of those handlers is
  subject to the fall-back, and the other fall-back writers return no priority at all. Deleting a
  single standard category — in settings, including its cascaded children, over REST, or through
  the generic reference-data delete behind the onboarding wizard's category table — now keeps the
  standard identity that cross-board filters match on, through one shared rule
  (`retainStandardCategoryIdentities`) that the board delete also calls instead of its own copy of
  the loop. Nothing is re-pointed, no unused row is retained, and a copy whose board still uses the
  standard set is refused as before. (The reference-data path was added by the 2026-11-28 review;
  it was the fourth delete and the only one still dropping the identity.)

- **Deletion identity and completion recovery (2026-11-25 review, T304–T305).** Runtime board
  deletion preserves each removed standard copy's identity in `itil_category_remap`, including
  categories seeded after deployment. The same transaction deletes unused rows; it re-points no
  references. Translation now consults the retained identity even when the source row is gone.
  Existing SQL predicates and client aliases therefore keep all-board views and boardless rules
  compatible. This extends the retained journal's runtime use; migration order/down are unchanged.
  SLA completion stores the source close-event id and full result (completion event/key, recorded
  time, met status and backend action) in its existing resolution audit row, atomically with the
  resolution. Redelivery recovers that event's snapshot before examining mutable ticket state.
  Reopening, policy/deadline edits and a later distinct close cannot rewrite an earlier delivery.
  No schema or migration is added. The guard's write half uses the syntax tree, covering callable
  Knex/transaction roots as well as table/from/helpers; T234 covers each supported call shape.


- **Retained category edits and inactive boards (F046/F049/F051, T301–T303).** Web and REST
  updates compare the destination with the stored board before applying the no-new-category
  rule. Settings retains all board metadata for labels and locks, keeps active destinations for
  new categories, and includes the edited category's current board in its selector. Standard
  identity controls the badge; current ITIL board kind controls mutability. Permission refusals
  carry the existing settings update key through the real auth/localization boundary into Quick
  Add and Settings. These correct the reviewed R2 disagreements without changing decisions.

- **Categories settings refusal boundaries (F045/F054/F141, T299–T300).** Both ordinary
  and conflict-resolution imports check returned action/permission errors before success or
  state reset. A refusal keeps the dialog, selected rows, board and conflict choices for retry.
  Web category preflight and delete return the existing standard-lock and permission keys;
  settings translates them before rendering the deletion dialog. Rendered Spanish tests cover
  both standard refusals and permission revoked after preflight. This completes the existing
  authorization/localization contract without changing permissions or introducing new strings.

- **KB selection identity and REST parity (F146, T296–T297).** Grouped KB category options
  retain aliases for other boards' copies. The editor resolves its displayed selection through
  those aliases while preserving the original article category id on load and unrelated saves.
  REST article results and counts use the same tenant-scoped standard-category predicate as the
  web actions, within the existing authorization scope. Parent/child copies, retained identities,
  pagination, custom ids and foreign tenants are exercised with SQL and rendered-select tests.
  This completes the existing D10 behavior; no article metadata migration is introduced.
- **Revoked category deletion permission (F045, T298).** The reference-data deletion refusal
  carries a category-specific permission translation key as well as the standard-row refusal's
  existing key. The onboarding dialog translates it even when permission changes after a
  successful preflight. Every locale includes the new key; the action and Spanish dialog are tested.

- **Category mutation entry points (F045/F046/F048/F141, T291–T293).** Reference-data
  category import checks `ticket_settings:update` before opening persistence, matching ordinary
  category creation. Onboarding retains its workspace-setup gate and adds this category permission
  for manual rows. Inside the transaction it locks and checks the tenant's destination board,
  refuses ITIL destinations, and validates parent ownership through the shared rules. Rejections
  roll back earlier writes; already imported categories remain unchanged. The reference-data
  standard-category deletion refusal carries the existing `standardLocked` translation key;
  onboarding loads the ticket namespace and translates the message before giving it to the deletion
  dialog. Action/SQL tests cover authorization, board/parent ownership and rollback; a rendered
  wizard and real dialog cover the Spanish refusal. These close missed entry points under R2;
  they do not alter decisions or require another migration.

- **Ticket response levels (D8/F066, T290).** REST `TicketService.list` and `getById`, and the
  `getTicketById` server action, replace the legacy ticket level with the tenant-scoped joined
  priority's level. A stale or null stored ticket level never overrides the priority; a custom,
  missing or absent priority returns null. Behavioral SQL tests serialize the responses through
  field projection and verify tenant isolation and unchanged stored assessments. This closes a
  reader gap in D8; it changes no write rule or stored data.

- **Retained identities in client filters (F057/F058/F142, T283).** The authenticated category
  loader attaches tenant-scoped migration identities as filter-only metadata on live standard
  copies. Original custom/boardless rows keep their links, flags, labels and visibility unchanged.
  `standardCategoryFilterOptions` exposes retained selections separately from live-copy aliases.
  Portal and project comparisons mirror SQL: selecting an original matches that id plus migrated
  copies; selecting a live copy does not absorb tickets still holding the original custom row.
  The migration fixture compares actual SQL results with the client matcher; the action and all
  three rendered surfaces exercise the loaded metadata and parent/child selection.
- **Last ITIL board deletion (F112, T284).** Confirmation is separate from `cleanupItil`.
  REST's DELETE is confirmed and preserves tenant-wide priorities; it still runs all dependency
  checks. The web's "Delete only" choice confirms without opting into priority cleanup. No new
  route or query parameter is needed.
- **Localized deletion success (F112, T285).** The lifecycle returns a message key, category
  deletion/retention counts and optional priority cleanup metadata. BoardsSettings translates
  the complete success toast, including cleanup, in every locale. Existing blocking errors keep
  their prior response contract. Spanish rendering and the real lifecycle's counts are tested.


- **SLA transport failures (F129/T280).** Stage entry and completion request strict publication
  through the real publisher. Redis stream-write failures must reject at the subscriber boundary;
  awaiting a best-effort publish is insufficient. The transport regression mocks Redis only,
  exercising the real helper, publisher and EventBus for entered, met and breached events.
- **Mobile option freshness (F102/T281).** Local priority options belong to the tenant/board cache
  key. A refreshed board change clears them and invalidates pending requests. An old response
  cannot replace the current options, error, loading state or cache.
- **CSV localization (F071/T282).** Board-field row refusals translate each shared rule's message
  key and parameters before composing the translated row message. The no-fitting-priority row
  has its own locale key. The existing string-array result contract and dialog rendering remain.

- **REST category filters (F058/T277).** `TicketService.list` uses the shared tenant-scoped
  standard-category predicate for both `category_id` and `subcategory_id`, in both its results
  and count queries. Selections from either board or a retained migration identity match every
  board's copy. Custom categories, board constraints and field-read authorization keep their
  existing semantics. The regression executes the service with pagination and foreign-tenant
  fixtures; it does not replace PostgreSQL/Citus execution.
- **SLA entry delivery (F129/T278).** The ticket-created subscriber awaits stage-entry publication
  after its transaction resolves, as completion already does. It cannot use the best-effort
  after-commit hook queue for this effect: that queue swallows failures. Publication rejection now
  reaches event-bus retry or the inbound-outbox failure ledger, and retry keeps the builder's
  idempotency key. When creation starts a backend timer, pause synchronization also reconstructs
  an already-committed pause action. A publication failure before dispatch therefore cannot lose
  the pause on redelivery. This opt-in replay keeps the pause timestamp and audit history intact;
  other synchronization callers retain their no-op behavior for an already-paused ticket. Failed
  pause synchronization rejects the creation transaction rather than starting an active timer.
  Creation recovery first reads the committed SLA snapshot under the ticket lock, without
  recalculating deadlines, resolving a new policy or adding another start audit row. A pause and
  resume between attempts therefore retains its deadline extension and matching `due_date`;
  an already-resolved ticket gets no new timer or pause. Backend recovery uses the ticket's
  current policy and priority. Stage entry carries the source event's `workflowRunId` and full
  `workflowLineage`, preserving the launcher's loop guard. Its idempotency key stays fixed;
  if the SLA changed between attempts, its target is the current committed deadline.
  The regression runs the real start/pause services, dispatcher and Temporal adapter with
  connectionless SQL and a mocked Temporal network client for all three pause reasons, and for
  intervening resumes followed by active, paused-again and resolved states (T286–T287).
  Recovery now carries that snapshot through the backend action and Temporal adapter into the
  actual worker (T289), not only the database. The worker inherits the committed start, deadlines,
  pause timestamp/total and response completion. Recovery derives business-minute durations from
  the committed deadlines after removing their accumulated pause extension, so edited target
  durations cannot restart the clock. Breach wakes use the exact committed deadlines plus only
  subsequent pauses. Continue-as-new preserves its carried progress; completed or absent response
  clocks produce no response notifications. Existing workflows without recovery input retain
  their command sequence, checked by replaying the legacy history. Current policy schedules and
  escalation/notification settings are still used; this adds no historical policy reconstruction.
  This repairs the reviewed delivery gap without attributing the separate,
  unisolated missing-clock observation to it.
- **Board type help (F121/T279).** The editor's help button carries
  `id="board-type-help-button"`; its render test opens the existing ITIL explanation through it.
- **Guard CI dependency (F135/T288).** The clean-checkout job sets up Node 22 and runs
  `npm ci --ignore-scripts` before the guard. The TypeScript AST scanner requires its locked
  dependency; the local installation is not evidence that checkout alone suffices in CI.

- **Category hierarchy ownership (F040/F048/F049, T274).** Web create/reparent and REST
  create/update/move validate the effective parent's board through the shared rules. Board-only
  moves cannot leave a child attached across boards. The web parent move retains its existing
  same-board child cascade, but refuses malformed foreign children or locked standard children.
  Ticket validation checks the child's board as well as its parent, including boardless children.
  Unrelated edits to legacy invalid tickets remain valid (R5). Both web create actions check
  `ticket_settings` before mutation. The REST cycle check no longer rejects every new child merely
  because a new category has no id yet; same-board creation is covered alongside refusals.
- **Activities option freshness (F098, T178/T275).** The picker reloads on each opening and board
  change, and ignores superseded requests. It retains no module cache that could outlive a board
  type switch. The component render suite replaces the former source-text cache-key assertion.
- **Shared SLA completion (F129, T224/T276).** `recordResolution` builds the stage completion
  from the ticket's locked SLA snapshot, alongside its recorded result and timer action. The
  close subscriber publishes that completion after commit using its stable idempotency key;
  delivery errors remain retryable. MSP and bundle writers publish the normal close event only.
  Service and subscriber tests cover met/breached deadlines, no-policy/no-deadline results,
  rollback/failure, publication order and retries. This fixes surface-dependent publication; it
  does not establish the cause of the separate browser observation of unstarted SLA clocks.

- **Portal and live category filters (F057/F058).** Portal inclusion and exclusion compare
  live-copy aliases plus retained selection identities through the shared client matcher. Live category comparisons return
  unknown locally and trigger the existing counts-only list query, which resolves standard copies
  and retained migration identities. The query response owns the indicator; raw ids never decide
  category membership. No live-change route payload or authorization boundary changes.
- **Bundle priority propagation (F087/T162).** Both mirror and close/reopen propagation prepare
  each child's full patch through `prepareTicketFieldPatch`. Accepted direct priority changes clear
  the assessment; refused copies retain the child's priority and assessment. Identical prepared
  patches are grouped by values, and published fields reflect each child's actual patch.
- **Board validation (F011/F106).** Priority-name collisions are keyed `BoardLifecycleError`s;
  the create/switch actions return their translation parameters. Default-priority missing,
  non-ticket and wrong-family errors carry locale keys too. Behavioral tests execute the actions,
  transaction rollback and Spanish localization.
- **Migration workflow scope (F028).** Only `action.call` nodes whose `actionId` is `tickets.create`
  have fixed board/category inputs repointed. Other actions and control-node inputs are preserved
  in drafts and published definitions, including nested branches.
- **F036 rollback limitation.** Reversal is pair-based, not record/field-based. The documented
  many-to-one ambiguity above includes previously correct references to an existing destination
  copy. The acceptance criterion and guide now state that limit rather than promising exact
  restoration. No additional migration or customer-data repair is introduced.

- **Stored category identity (F028/F037/F056/F058).** The prior implementation cleared the old
  live link while deliberately leaving boardless settings unchanged. The journal now records all
  mapped identities, not just replaced references. Translation and the query predicate consult
  it, tenant-scoped, so old fixed workflow selections, all-board views and checklist rules survive.
  Checklist migration also rewrites executable `where` JSON, including separately scoped OR
  branches, and reverses those values through the existing replacement journal. Unscoped branches
  and other boards remain unchanged. This is the promised compatibility, not a new decision.
- **Normalization order (F077/F081/F085/F091).** TicketModel create normalizes before business
  validation; update relies on the shared category check instead of a preceding duplicate. The
  co-managed admission check translates before locking/checking the destination row and passes
  that normalized patch to its canonical callback. The request hash still describes the original
  request, preserving retry idempotency.
- **Onboarding (F111/T194).** Manual priorities are inserted before calling the shared board
  create, as in Temporal provisioning. A fresh workspace's board and its created event therefore
  carry the available default immediately. The new behavioral test calls the wizard and compares
  its default with a subsequent settings create.
- **Localized switch refusal (F121/T205).** The lifecycle error carries a translation key through
  the board action into the existing localization boundary. Every locale has the no-custom-priority
  message; the action test translates it to Spanish and the rendered dialog displays it.

- **Review corrections: category and recurring boundaries (F027/F048/F056/F081).** Both public
  category update actions project caller input onto their editable fields. Template/schedule
  reference validation translates standard parent/child identities before checking ownership;
  persistence still normalizes through TicketModel. T081 now also saves a template and schedule
  and generates an occurrence on the second board in `recurringTicketTemplates.integration.test.ts`.
  The migration resolves modern schedule boards from template → definition override → client
  override before repointing grouped category fields; the same phases reverse those replacements.
- **Review corrections: board events and switch summary (F103/F110/F117).** Create/update events
  register with the existing after-commit hooks, retaining the final-row payload and emitting
  nothing on rollback. The Temporal provisioning transaction uses the hook-flushing wrapper too.
  The summary counts each schedule once if its default or any client override has a non-fitting
  effective board/priority. Its SLA-target query uses the shared family predicate, including NULL
  custom flags, and only ticket priorities.
- **Review corrections: localized refusals (F016/F019/R2).** Inbound-default create/update preserve
  message parameters; category-rule refusals carry locale keys and names. Behavioral tests pass
  real action-error envelopes through the localization boundary with the Spanish locale pack.
- **Review corrections: a REST board refusal keeps its own status (F104/F149, T309).** Moving the
  board update into the one lifecycle left three refusals as plain `Error`s — a board this tenant
  does not have, and the two co-managed deactivation refusals. The REST board service recognised
  only `BoardLifecycleError`, so an API caller got a 500 "An unexpected error occurred" where the
  published contract promises 404 or 400 and the settings screen shows the reason: web and REST
  disagreed on the same refusal, the drift F103/F104 exist to remove. The lifecycle now reports
  every one of them as a coded refusal — `boardNotFoundError()` carries `refusal: 'not_found'`, the
  co-managed ones a `BoardLifecycleError` — and `BoardService` maps `not_found` to 404 and every
  other refusal, including a payload its writable projection rejects, to 400. No message changed,
  so each `actionError` on the web reads exactly as before.

The focused connectionless SQL fixtures execute the real data/query functions using Node's
in-memory SQLite and Knex's PostgreSQL DML compiler. They cover selection, normalization,
idempotency and reversal, but do not claim to verify PostgreSQL DDL, Citus routing, row locks or
transaction isolation; the existing database suites remain required in the pipeline.

### Checks that came from main and had to change

Two pins written before this card describe behaviour the card deliberately changes. Both were
updated rather than worked around, and both now pin the new rule:

- **`shared/workflow/runtime/actions/__tests__/registerTicketActionPickerMetadata.test.ts`** held
  `tickets.create`'s `priority_id` to having no picker dependencies. R3 gives it `['board_id']`,
  the dependency its `status_id`, `category_id` and `subcategory_id` siblings already carry, so the
  assertion now expects `['board_id']`. `tickets.update_fields` is unchanged: its patch names a
  ticket, not a board.
- **`packages/integrations/src/actions/email-actions/emailTenantScoped.contract.test.ts`** required
  a `boards` query root in `emailActions.ts`. That root was `createBoardFromEmail`, which this card
  deleted as callerless; the file is now pinned to having no `table('boards')` at all, which is the
  stronger statement of "there is one board create".

- **`packages/co-managed/src/portableWorkCatalog.ts` and
  `server/src/test/unit/product/coManagedPortableSchemaContract.test.ts` are gone from main.** Main
  deleted the co-managed portable export/restore surface and replaced it with AMP, so F143 and
  T250 ("portable category exports keep `standard_category_id`") describe a surface that no longer
  exists; both entries are removed from the feature and test lists. The replacement surface was
  audited against this card instead: the AMP package dictionary
  (`packages/migration-spec/src/workspace.ts`, `server/src/lib/migrations/workspaceMapping.ts`)
  carries no ITIL column at all — no `display_itil_*`, no `is_from_itil_standard`, no
  `itil_priority_level`, no assessment pair — so a restored board is a custom board (the column
  defaults) with custom categories and priorities, and the board field rules hold by construction.
  AMP's own ticket apply already goes through `TicketModel.createTicket` with
  `boardFieldPolicy: 'fallback'`. T232 now pins the AMP dictionary in the place of the deleted
  catalogue. The card's new tenant table `itil_category_remap` is registered in main's new tenant
  table manifest (`packages/db/src/lib/tenantTableManifest.ts`), in the deletion-order literal
  (`ee/temporal-workflows/src/activities/tenant-deletion-activities.ts`) and in
  `tenantTableMetadata.ts`, deleted just before the categories it remembers.

One i18n hole of the card's own was found with them: the board-type-switch dialog's loading line
used `t('common.loading', …)` with an inline English default, a key that resolves in neither of
`BoardsSettings.tsx`'s namespaces. It is now `ticketing.boards.dialog.changeBoardTypeLoading` in
every locale, and `itilBoardTypeSwitchContract.test.ts` pins it with the dialog's other strings.

Main's co-managed seat authorization later added two reads and one gate to the category surface,
and the card's fixtures and one static contract had to follow them. None of it changes a rule:

- **The connectionless SQLite fixtures** (`itilCategoryOwnership`, `itilReviewCategoryMutations`,
  `itilCategorySettingsMutations`) now mock `@alga-psa/shared/lib/boardOptionAccess` to
  `null`/`true` and give their user `user_type: 'internal'`. Main narrows the category loaders to
  the boards a resolver-governed caller may read (a read of `user_roles` the fixture has no table
  for) and gates `createTicketCategory` on an MSP principal. Both are seams, mocked exactly as
  main's own `statusActions.portalSelectable.test.ts` mocks them — "a plain MSP caller is
  unrestricted", which is what these suites' admin is.
- **`checkCategoryBoardPermission` in `ticketCategoryActions.ts`.** Main's
  `evaluateBoardMutationPolicy(user, 'update', hasPermission, trx)` replaced the card's direct
  `hasPermission` call on category create. It is the stronger check — principal *and*
  `ticket_settings:update` — but it takes its checker as a value, so the permission-coverage
  contract could no longer see a check and reported the action. The policy call now goes through a
  named wrapper, the same one-line pattern and the same reason as `checkBoardMutationPermission`
  in `board-actions/boardActions.ts`; no pinned entry was added.

Two graph gates from main — `.github/workflows/circular-deps.yml` and
`tools/nx-tests/nxWorkspace.test.ts` — rejected where four of the card's new test files sat, not
what they assert. Nx reads test imports as project edges, so a fixture in the `server` app that a
library imports points a library at the application, and `server` depends on nearly every library:
five such imports of the SQLite fixture, plus two locale-pack module imports, produced six new
cycles, and a `server` test importing the EE worker's SLA workflow put the separately deployed
worker into `nx build-deps server`. No feature or test changed meaning; each fixture moved to the
layer that owns it, and every suite kept a pull-request lane:

- `server/test-utils/itilSqliteKnex.ts` → `shared/test-utils/itilSqliteKnex.ts`. It needs only
  Knex, and `shared` sits below `tickets`, `documents`, `inventory`, `co-managed` and the apps.
- The two `tickets` tests that imported `server/public/locales/es/msp/settings.json` as a module
  now read it with `readFileSync`, as the `packages/ui` and `packages/clients` locale tests do.
- The SLA-stage transport test moved from `packages/event-bus` to
  `shared/services/tickets/ticketSlaStageEvents.transport.test.ts`, beside the publisher it
  covers; `shared` → `event-bus` is the direction that exists.
- `slaSubscriber.pauseRecovery.test.ts` moved to `ee/server/src/__tests__/unit/sla/`. The recovery
  it proves is enterprise-only (EE Temporal backend, EE worker workflow), and `ee/server` may
  depend on the CE app and on the worker. `.github/known-cycles.json` was left at its three
  entries on purpose: baselining `server -> temporal-workflows` would still have failed main's
  build-plan gate, which forbids that edge however it is classified.

### Tests that pin source text rather than behaviour

Converted in the earlier round: T194 (the board import is driven end to end; only "reference-data
must not import the tickets package" and "startup registers the create" stay as text) and T227
(above).

Converted in this round, each driven with an ITIL board and with a custom board:

- **T095–T096, Categories settings** — the remaining badge/disabled-control and destination
  source pins are replaced by `itilCategorySettingsMutations.test.tsx`. It renders active/inactive
  ITIL and custom parents/children, retained custom rows and add/import/copy destinations. The
  same suite executes actual create/update actions and `withAuth` for Spanish refusals and a
  retained category save (T301–T303).

- **T173** — both copies of the workflow picker are rendered:
  `ee/server/src/components/workflow-designer/__tests__/WorkflowPriorityPicker.test.tsx` and
  `ee/packages/workflows/src/components/automation-hub/WorkflowActionInputFixedPicker.priority.test.tsx`
  (a fixed ITIL board offers only ITIL priorities, a fixed custom board only the tenant's own, and
  a board that is absent or bound to an expression keeps every priority).
- **T175** — `server/src/test/integration/itilCoManagedTicketEdit.db.test.ts` drives
  `searchCoManagedTicketEditOptions` for a ticket on each board kind against real Postgres, and
  then `editCoManagedTicket` with a priority of the other family (refused, ticket unchanged) and
  one of the board's own (applied).
- **T176** — `server/src/app/msp/service-requests/ServiceRequestDefinitionEditorPage.priorities.test.tsx`
  renders the editor and switches the routing board: a custom board lists its own priorities and no
  ITIL one, an ITIL board replaces the list with Impact and Urgency.
- **T177** — `packages/assets/src/components/CreateTicketFromAssetButton.priorities.test.tsx`
  renders the dialog and changes the board.
- **T179** — `packages/tickets/src/components/TicketImportDialog.priorities.test.tsx` drives the
  dialog from the upload step to the resolve step for both board kinds (see the F099 deviation).
- **T109, the client profile tab** — `packages/msp-composition/src/clients/MspClientTickets.standardCategories.test.tsx`
  renders the tab: the filter offers the standard category once, a ticket holding another ITIL
  board's copy shows the category's name, and without the alias map the same row reads "Unknown
  Category". Only the thread from the detail screen through the two providers stays as text.

- **T178/T275, Activities** — `InlinePriorityPicker.test.tsx` renders the actual component
  through board changes, reopen/remount after a type switch, and an out-of-order response.
- **F066/T290, response levels** — `ticketItilLevel.responses.test.ts` executes the three
  previously uncovered REST/action readers against in-memory SQL and checks serialized responses.
  The existing Impact/Urgency source pins remain structural checks, not evidence for these readers.
- **T224/T276, resolution completion** — `slaService.test.ts` executes resolution against the
  stored deadline; `slaSubscriber.test.ts` drives post-commit delivery, failure and retry.
  `optimizedTicketActions.liveUpdates.test.ts` asserts a close emits no duplicate stage event.

- **F059 / T114–T115 / T306, MSP saved views** —
  `TicketingDashboardContainer.savedCategories.test.tsx` executes the actual options action,
  grouping, container, named-view hook/adapter and category SQL. It also deletes the representative
  board through the shared lifecycle before loading named/personal and board/tenant defaults.
  These are behavioral checks; no source-text pin stands in for view sanitization.

Still pinned as text, with the reason:

- **T136, T172** — their description is "the existing <name> tests pass". The named suites are the
  behaviour; the contract only names them.
- **T133, T209** — "every new key exists in every locale and passes the glossary checks". The
  tests read the locale files, which is the data they are about, and `npm run test:i18n` is the
  gate. T133's *second* case is no longer a text pin: "the refusals the server composes carry
  those keys" now calls `resolveTicketPriorityFields` against an in-memory fixture and asserts the
  `messageKey` on the problem it hands back, for both refusals of the group. It had broken on the
  harmless extraction of the message into a constant — the fragility this list exists to remove.
- **T174, T180–T183** — what is left of them after the conversions above is structure: an
  option payload that must carry the family, a lookup that must stay keyed by board,
  a build-graph edge that must not exist. The lists themselves are driven by
  `itilPriorityPickers.integration.test.ts` (server listers), the two render suites above and
  `boardDefaultPriority.test.ts` (the shared client helper).
- **The remaining entries of `itilCreateWritersContract`, `itilUpdateWritersContract`,
  `itilImpactUrgencyContract`, `itilBoardLifecycleContract`, `itilBoardTypeSwitchContract` and
  `itilSlaContract`** — each names a writer that must reach the shared rules, or a lookup that
  must no longer exist (the P-number name pattern). The behaviour of every one of them is in the
  matching integration suite; these files are the wiring, and F136 asks for exactly that.
- **`MspClientTickets.standardCategories.contract.test.ts`, what is left of it (T109).** The tab
  itself is now rendered (above). This file keeps only the layers a render of a list cannot see:
  that the loader's alias map reaches both lists through `ClientDetails` →
  `ClientCrossFeatureContext` → the two providers. The resolution is also driven in
  `ticketListPresentation.test.ts` (`formatCategoryLabel`) and in
  `itilCategoryFilters.integration.test.ts` (T107, the de-duplication).
- **T109, the client portal half, is now rendered** in
  `TicketList.categoryFiltering.test.tsx`: parent and child selections, saved alias ids, inclusion,
  exclusion, custom categories and mixed empty/category selections all check the actual table rows.
  The existing contract retains the structural import/alias-threading checks.

## Acceptance Criteria

- On a tenant with one non-ITIL board and two ITIL boards, every picker in the surface suite lists the same priorities and categories for both ITIL boards, and none lists a value the server then refuses.
- Every writer in R6 either refuses a priority or category that does not fit the board or falls back as specified; no writer stores a newly chosen priority of the wrong family when a fitting one exists.
- A ticket that already breaks R2 or R3 saves a change to its title, status, assignee and description.
- Creating an ITIL board through the settings screen, onboarding and `POST /api/v1/boards` produces the same rows: statuses, 35 standard categories owned by the board, a default priority of the ITIL family and, on PSA, the ITIL SLA policy assigned.
- Creating a second ITIL board never changes a category on any other board.
- After the migration, every ticket, template, schedule, inbound default and saved view on an ITIL board that referenced a standard category references that board's own copy of it, whichever board or no board the original row sat on; `down()` reverses the recorded category pairs subject to the many-to-one limitation in Reversal; it does not guarantee original ids for individual references.
- A saved view on a second ITIL board keeps its category filter.
- The all-boards and client portal category filters list each standard category once and return its tickets from every ITIL board.
- A board with different category and priority kinds cannot be created or produced by an update; an existing one still saves other edits.
- Changing a board's kind changes no ticket, inbound default, template, schedule or SLA assignment, and the confirmation states the board's SLA after the switch.
- No call to a category or priority create or update can set the ITIL flag, level or standard link.
- A write that names another ITIL board's standard category stores the ticket's own board's copy.
- A checklist rule on a standard category with no board applies on every ITIL board.
- No migration in this plan changes a ticket's priority, Impact or Urgency, or assigns an SLA policy.
- The guard script fails on a new direct read of `priorities` or `categories` for a picker, or a new direct write of a ticket's priority, category or board, outside the allow-list.
- `docs/itil/itil-integration.md` describes the rules above and nothing that does not exist.
