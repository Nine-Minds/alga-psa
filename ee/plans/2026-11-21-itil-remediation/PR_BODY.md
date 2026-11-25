# ITIL boards: one set of rules for priorities, categories, board setup and SLA

A ticket board is either ITIL or it is not. Before this branch the board/priority check ran on a
few write paths and was missing on most, ITIL categories only worked on a tenant's first ITIL
board, the standard set was matched by name, board create/update/delete differed between the web
and the REST API, and the automatic SLA policy for a new ITIL board depended on a page render.

This branch puts the rules in one shared module (`shared/lib/tickets/boardFieldRules.ts`), routes
every picker and every ticket write through it, gives every ITIL board its own copy of the standard
categories, makes board create/update/delete identical on web and REST, adds a supported board type
switch, fixes the SLA hook so a server action reaches it, and adds a second-ITIL-board surface
suite and a build guard.

Plan, decisions (D1–D10), rules (R1–R9), the category migration order, the commit groups and the
acceptance criteria are in `ee/plans/2026-11-21-itil-remediation/`. Items whose implementation or
test differs from the plan as written are listed under "Deviations for the operator" in the PRD.

## What changes

- One rules module for a board's priorities and categories, used by every picker, every create and
  every update; a guard script fails the build on a new direct read or write that goes around it.
- Every ITIL board owns its own copy of the standard categories. One Citus-safe migration adds the
  link, maps the flagged rows, gives each ITIL board its set, re-points every reference (tickets,
  templates, recurring definitions and overrides, inbound defaults, saved views, integration and
  checklist settings), clears the old flags last and adds the partial unique index. It keeps a
  remap table and has a working `down()`.
- Where a category list spans boards, a standard category appears once and matches every board's
  copy — in the ticket-list filters, saved views, checklist rules, the knowledge-base picker and
  the inventory review filter, project ticket selectors, checklist options and global search.
- Impact × Urgency decides the priority on an ITIL board; a direct priority change clears the
  assessment; a patch that empties both halves clears it too. A ticket's ITIL level is read from
  its priority, never stored.
- One board create for every runtime: the core lives in `shared/lib/tickets/boardCreateCore.ts`,
  below the packages that call it, so the settings screen, the REST API, onboarding, the
  reference-data import (through a creator registered at startup) and the Temporal worker's
  co-managed provisioning all produce the same board. `TicketModel.findOrCreateBoard` and the
  `createBoardFromEmail` chain had no callers and are gone. Update and delete are shared by the web
  and the REST API as before.
- A board type switch behind `ticket_settings`, with a summary that counts what will no longer fit
  and states the board's SLA after the switch. No ticket, default, template or schedule is
  rewritten, and no SLA policy is assigned or removed.
- The SLA hooks live on `globalThis` and are registered from `initializeApp`, so creating an ITIL
  board through a server action or the REST API assigns the ITIL Standard policy with no page
  having rendered. The policy is found by a flag, not by its name.

No migration in this branch changes a ticket's priority, Impact or Urgency, and none assigns an SLA
policy to an existing board.

## Testing

Latest scoped repair on mc15 (REST category filters, SLA entry delivery and the help-button id):

- **48 tests passed across 8 files** in one final focused run:
  `ticketService.standardCategories` (11), `ticketListTenantScopedAuth.contract` (1),
  `slaSubscriber` (14), `ticketSlaStageEvents` (5), event-bus `index.pending` (1) and
  `index.poison` (2), `BoardsSettings.boardTypeSwitch` (5), and `itilSlaContract` (9).
- The REST tests call `TicketService.list`, executing both result and count SQL with two boards,
  standard parents/children, retained migration identities, custom and foreign-tenant selections,
  board constraints, field-read authorization and pagination. They use in-memory SQL fixtures;
  no live API/database check is claimed.
- The SLA subscriber tests use the real after-commit hook queue when checking publication
  rejection, so a mock cannot hide its swallow-on-error behavior. They verify publication after
  commit, propagated failure, retry with the same payload/key, and no publication on commit
  failure. The existing event-bus cases verify failed delivery recovery.
- The board editor render test checks `board-type-help-button` and opens its ITIL explanation.
  Existing confirmation, legacy-board, refusal and form-rebaseline cases still pass.
- `npm run guard:ticket-board-field-rules` and `npm run lint:migrations` pass (zero violations,
  22 annotations honored, none stale). `git diff --check` passes. No schema, shared-module or
  locale changes require artifact regeneration, a shared build or repeated i18n checks here.

**Not passed: main integration remains blocked.** Fetch succeeded and the final read-only remote
check still reports `2472a1b74b`, with 49 commits absent from HEAD. `git merge --no-commit
origin/main` failed before changing files: `ORIG_HEAD.lock: Operation not permitted` in the parent
checkout's worktree metadata. Per operator instruction, no Git-write retry or permission change
was attempted. Mission Control must merge main and create the repair commit from the host.
The three card migrations still follow fetched main's last migration; that is not verification
of a merged branch. Dependent install/build/migrate/restart and affected post-merge checks remain
outstanding.

Code review preceded the acceptance decision. No browser was driven against the unmerged slot;
no full suite, production build, shared-infrastructure operation or external PR edit was performed.
The missing-SLA-clock observation remains unisolated and is not claimed fixed. Earlier build,
database and browser evidence below is historical and reused only for unchanged behavior.

Suites run in earlier accepted rounds (before this round’s newest main check):

- `ticketQuerySchema.test.ts`: 36 passed. R9's "any board's copy of this standard category"
  subquery now builds its tenant scope the way every other computed resolver does, so with a tenant
  bound it is pinned by value and Citus can route it; main's per-attribute pin assertion covers
  `category`, `category_id` and `subcategory_id` again.
- `itilCategoryFilters.integration.test.ts`: 11 passed against Postgres. Its helpers now compile in
  the form production compiles — with the tenant bound — and assert the correlated-only form gives
  the same rows, so every R9 case proves both.
- Every ITIL integration suite after the merge: 15 files, 215 passed, including
  `itilSecondBoardSurfaces` (44, no expected-fail rows); the two migration suites, 36 passed.
- The ITIL unit contracts: 14 files, 104 passed. The guard's own fixtures: 17 passed, and
  `npm run guard:ticket-board-field-rules` passes on the repository.
- `optimizedTicketActions.tenantScopedAuth.contract.test.ts` (11) and
  `ticketPeripheralTenantScoped.contract.test.ts` (4): both follow the code again — the alias scan
  accepts a scope built by `tenantScope(...)`, and the board-schema pins read the shared status
  seeder the one board create now calls.
- `packages/onboarding`: 10 files, 19 passed. Onboarding's board insert goes through the one
  create, which reaches the ticket list-view schema, so its `@alga-psa/types` mock is partial now.
- `packages/tickets` `src/lib` and `src/actions` together: 173 files, 1,502 passed.
- `npm run test:i18n` (81 passed), `npm run lint:migrations` (0 violations, 21 annotations
  honoured), `node scripts/ci/artifact-drift.mjs --no-generate` (clean), and the pinned permission
  and read-authorization coverage contracts (9 passed).
- The slot was brought in line with the merged branch: migrations run on its database (one batch)
  and its dev server restarted; the ticket list then loads with its ITIL boards, categories and
  priorities and no console or server error.

Suites run in earlier rounds, unchanged by this one:

- Converted picker tests, each driven with an ITIL board and a custom board: both workflow designer
  picker copies (7 render cases), the service request editor (2), the create-from-asset dialog (3),
  the CSV import dialog driven from upload to the resolve step (2), the client profile ticket tab
  (3, including the negative control without the alias map) and the co-managed ticket editor
  against real Postgres (3: the picklist for each board kind, a refused patch of the other family,
  and an accepted one).
- `BoardsSettings.boardTypeSwitch.test.tsx`: 3 passed, including the new case that a successful
  switch leaves no section marked unsaved. It fails on the previous commit.
- Co-managed provisioning (`vitest.co-managed.config.ts`): 28 passed, including the new case that a
  provisioned workspace's board comes out of the one create — standard statuses with a default, a
  default priority of the board's family, and the same columns as a board made the way settings
  makes one.
- Category migration suite: 31 passed, including the new reversal case that `down()` restores
  exactly the flags `up()` changed. It fails on the previous migration.
- `itilBoardLifecycle.integration.test.ts`: 13 passed after the create core moved to `shared`.
- Contracts that had to follow the moved code: the ITIL board lifecycle contract (now reads the
  shared core and pins the worker's call and the absence of the deleted creates), the search event
  publishing contract, the priority picker contract (9 passed, reduced to what a render cannot
  see), the pinned permission coverage and read-authorization coverage contracts.
- `npm run guard:ticket-board-field-rules` and `npm run lint:migrations` (0 violations, 21
  annotations honoured) pass.

Earlier rounds, unchanged by this one: the theme contract (74 passed) and
`npm run generate:artifacts` reproducing the artifacts byte for byte.

Production build: `npm run build`, then the built server started and
`scripts/check-itil-sla-on-production-build.mjs` run against it. Without rendering any MSP page it
creates an ITIL board through the `createBoard` server action and through `POST /api/v1/boards`;
both came out with the tenant's ITIL Standard policy, their own categories and their statuses.

Browser checks on the review slot: a custom board switched to ITIL and an ITIL board switched back
to custom through the board type switch dialog, with both summaries matched against the database
before the confirm; after each switch the board opens and lists, the tickets keep the priority they
had, and no SLA assignment moved. An earlier round added a screenshot pass over the board editor's
"Appearance & defaults" section in the light and the dark theme: the pin row, the preview card and
the saved-view row share one container shape, one border token and the same label and help
typography, and in dark the pin row sits a step above the page exactly as its sibling row in the
General section does. Nothing in the section stands out. Three earlier attempts failed while the
shared development Postgres was refusing new connections ("sorry, too many clients already").
