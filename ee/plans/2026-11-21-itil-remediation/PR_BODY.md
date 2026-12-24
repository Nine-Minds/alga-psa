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

## Deploy notes

- **The two board display columns are dropped in a later release, not this one.**
  `boards.display_itil_impact` and `display_itil_urgency` are no longer read or written by this
  version, but the version in production still selects and inserts them. Migrations run before
  traffic moves, so dropping them here would break ticket forms and board create between the
  migration and the cutover, and again after a rollback. The drop ships on its own once this
  version has taken traffic.
- **Inbound email keeps its fall-back, and now says so on the ticket.** An inbound-defaults row
  holding a priority of the other family produces tickets with the board's default priority instead
  of refusing the email, the defaults row is badged in settings until an admin picks a fitting
  priority, and the ticket's activity carries one entry naming what was configured and what was
  used. One shared module decides what counts as an adjustment and writes that entry, so the same
  line appears whether the ticket came through the create funnel (inbound email, the webhook,
  telephony, renewals, workflow create, a service request, the migration applier) or through a
  writer that inserts its own row (RMM alerts, Huntress incidents).
- **A tenant that renamed a standard category gets the stock copy beside its renamed one** on an
  ITIL board. That is accepted as it is: the renamed row keeps its board, its children and its
  tickets, and the board also owns the standard row it was missing.
- **Rollback is forward-fix.** The category migration's `down()` is for use before this version has
  taken traffic; once tickets hold the new per-board category copies, recover by rolling forward.

## Testing

Current round: current `main` merged in, and the four checks that broke on what it added.

- **The merge.** A merge commit, no rebase. Three files conflicted, all in `packages/tickets` and
  all from main's co-managed seat authorization: `board-actions/boardActions.ts`,
  `optimizedTicketActions.ts` and `ticketCategoryActions.ts`. Each was resolved to keep both sides:
  main's board-read narrowing and its new per-operation board listing stand as main wrote them, and
  every priority, category and board write in those files still goes through the shared rules — the
  ticket form's category list is narrowed to the readable boards first and de-duplicated per
  standard category afterwards, and the category create keeps the board-ownership and parent-board
  checks behind main's policy. Files that merged clean were read too; main added no new read or
  write of `priorities`/`categories` beyond the label lookups the guard already allows.
- **Three fixtures learned main's new seams.** The connectionless SQLite fixtures of the category
  suites have no `user_roles` table and their user had no `user_type`, so main's read narrowing
  threw inside the loaders and its board policy refused every create. They now mock the
  board-option-access seam and present an internal user, the way main's own status-action test
  does.
- **One static contract saw no check where there is a stronger one.** The merge replaced the
  branch's direct permission call on category create with main's board policy, which takes its
  checker as a value; the permission-coverage contract reads calls by name and reported the action.
  The policy call now goes through a named wrapper, the same pattern this branch already uses for
  the board actions. No behaviour change and no new pinned entry.
- **Generated artifacts regenerated, not hand-merged.** OpenAPI (CE 1262 / EE 1306 routes), the
  chat/MCP registries and the pseudo-locales come out identical to what is committed, and the
  tenant table manifest goldens still hold — main added no tenant table. The branch's two
  migrations still sort after everything that existed when they were written, and `lint:migrations`
  reports 0 violations with every annotation honoured.

Checks run this round: `guard:ticket-board-field-rules` OK, `npm run lint:migrations` **0
violations**, `npm run artifacts:check` **clean**, `npm run test:i18n` OK, `packages/tickets` and
`shared` typechecks clean; `server` ITIL unit suites **200/200** (25 files),
`itilSecondBoardSurfaces` **44/44** with no expected-fail rows, `itilCreateWriters` **28/28**,
`itilUpdateWriters` **24/24**, `itilImpactUrgency` **12/12**, `itilBoardTypeSwitch` **12/12**,
`itilSlaPolicy` **9/9**, `itilCategoriesPerBoardMigration` **36/36**, the three conflicted files'
own suites **150/150** (16 files, `optimizedTicketActions`' included), the permission- and
read-coverage contracts **13/13**, and the tenant table manifest goldens **29/29** + **10/10**.

Previous round: a retried swap in the category migration that could move references without
journalling them, the three automated create paths the fall-back's trace did not reach, and a
translation that was reported as a repair.

- **A swap the retry had to redo is journalled.** Each row swap of the category migration runs in
  its own short transaction under a 2s `lock_timeout` and is retried on that error, but the set that
  remembers which pairs had already been journalled was shared by every attempt. An attempt that
  wrote the journal row and then lost the row to the lock bound rolled the journal row back while
  still remembering it, so the retry skipped the insert and committed a swap `down()` could not see.
  The set now belongs to one attempt, for the column sites and the JSON sites alike. Two new cases
  fail the first attempt with that exact error after its journal insert — a trigger counted by a
  sequence, so the counter survives the rollback — and assert that exactly one journal row exists
  for the pair and that `down()` puts the reference back; both fail on the code without the fix.
- **The fall-back's trace reaches the writers that insert their own row.** The entry naming a
  configured priority or category that did not fit the board was written by the create funnel from
  what it had changed, so an RMM alert or a Huntress incident whose configured priority is of the
  other family left no trace at all, and a service request's swapped priority was hidden because the
  provider resolved it before the funnel saw it. One shared module now decides what counts and
  writes the entry; the funnel and both direct writers call it, and the service request hands the
  funnel its configured priority while keeping its own "no priority available" failure. The other
  automated paths were checked caller by caller and already reach the funnel with what they were
  configured with.
- **A translation is not a repair.** A standard category held for another ITIL board is moved to
  this board's own copy of the same standard row; comparing ids reported that as an adjustment and
  the line read "category: Hardware → Hardware". A configured category is now recorded only when
  the ticket was saved without one. A dropped category and a swapped priority read as before.
- **Two manifest counts.** Registering the migration's journal table adds one name to the tenant
  table manifest; main had meanwhile moved both hard-coded counts for a table of its own, so the
  branch's own entry was missing from them after the merge. Counts bumped, no product code touched.

Suites run that round: `itilCategoriesPerBoardMigration` **36/36** (34 existing plus the two retry
cases), `itilCreateWriters` **28/28** (24 existing plus the four new trace cases),
`itilSecondBoardSurfaces` **44/44**, `ticketCreatedEventCoverage` **20/20**,
`ticketOnlyProviderSavepoint` **3/3**, `serviceRequestTicketOnlyProviderValidation` **7/7**, the
enterprise `huntressIncidentProcessor` + `rmmAlertPipeline` **34/34**, `shared` `lib/tickets` +
`models` + `rmm` **243/243**, `itilCreateWritersContract` + `itilBoardFieldRulesGuard` **50/50**,
`tenantTableManifest` goldens **10/10** in both packages, `guard:ticket-board-field-rules` OK,
`npm run lint:migrations` **0 violations, 0 stale annotations**, `shared` typecheck clean. Each new
case was also run against the code without its fix and fails there.

Previous round: two suites that the lanes of the rounds before could not see, both this branch's own
breakage, both fixed where the breakage belongs. No product behaviour changed.

- **The connectionless migration fixture speaks the lock clauses.** Wrapping the category
  migration's writes in a short transaction gave it two statements with no SQLite equivalent
  (`SET LOCAL lock_timeout`, and the re-read's `FOR UPDATE`), and the compatibility suite runs the
  real migration functions through that fixture. A migration must not know a test's engine, so the
  fixture answers a `SET` as a no-op and drops a trailing row-lock clause from the read it
  decorates, which still returns the same row; what those clauses guarantee stays covered by the
  migration's PostgreSQL suite, including its concurrent-save trigger.
- **The enterprise SLA recovery suite asserts the current publish contract.** When a post-commit
  stage publish fails, the committed SLA now gets its timer and the failure is raised afterwards;
  the community suites were updated with that change, the enterprise one is outside their config
  and was not. It now requires the failing delivery to start the clock and signal the pause, and
  pins what the redelivery adds: the same workflow id, no recovery timing on the first start
  because it starts the clock it just created, the committed snapshot on the second, and a replay
  that leaves the stored row and its single start/pause audit pair untouched.

Suites run that round: `itilCategoryCompatibility` **6/6**, every other consumer of the fixture
(**22** server files / **259** tests, including all of `server/src/test/unit/sla`, plus the `shared`,
`documents`, `inventory` and `co-managed` cases) and `ee/server` `src/__tests__/unit/sla` **10/10**.

Earlier round: how the category migration writes, a board left without its standard set, the
published board API text, and half an assessment on a template.

- **The category migration writes row by row.** Every change runs in its own short transaction
  under a 2s `lock_timeout` (retried), which is the convention this repository already follows for
  `categories` and `tickets`, and now also for this migration's DDL. A stored JSON site is scanned
  without locks, then each candidate row is locked and read again so the swap applies to what was
  just read — a save that lands in the gap is kept, proved with a trigger that edits the second
  saved view while the first is being written. The journal row goes in ahead of the change it
  describes and commits with it: a hand-written journal row whose swap never happened is completed
  by a re-run without being journalled twice, and a run stopped mid-re-point is completed by a
  re-run whose `down()` then reverts the swaps of both runs.
- **An ITIL board can no longer be left without its standard set with no way back.** The migration
  seeds every existing ITIL board and every board created afterwards is seeded, but a board the
  previous version creates between the migration and the cutover was missed and nothing would ever
  repair it. The board update now runs the same idempotent ensure, so saving the board gives it its
  own copies, children under its own parents, matching the other ITIL board's standard rows, and
  saving again writes nothing further. The AMP workspace import cannot produce such a board — no
  import field maps to a board's kind — and a test pins that, together with no imported category
  carrying a standard link and no imported priority carrying the standard flag.
- **The guard sees one more call form.** The AMP ticket projection writes `board_id`, `priority_id`
  and `category_id` with the table name and the row in variables, which the guard could not read.
  It now resolves one hop by name; across the whole repository that found exactly that writer and
  no false positive, and it is allow-listed with its reason (routing it through the rules would
  drop every imported category under the fall-back policy). Four fixtures cover the new forms.
- **The published board API says what the code does.** Delete named one of eight blockers and
  promised an ITIL cleanup the API deliberately never performs, update omitted everything a type
  switch does beyond moving two columns, create's registry entry still told callers to create a
  status afterwards, and the 409 every delete blocker returns was undocumented. Corrected in the
  route file and in the registry override file and regenerated; `artifacts:check` is clean.
- **A ticket template may not keep half an assessment.** On a board that prices its priorities from
  Impact × Urgency, saving a template with only one half is refused where the admin reads it,
  instead of every occurrence failing later; both halves or neither saves, a stored pair survives a
  refused update, and a board with the tenant's own priorities is unaffected.

Suites run that round: `itilCategoriesPerBoardMigration` **34/34** (31 existing plus the three new
cases), `itilBoardLifecycle` **15/15**, `priorityBoardType` **13/13**, `itilBoardFieldRulesGuard`
**38/38**, and `guard:ticket-board-field-rules` OK. `npm run lint:migrations` reports **0
violations, 0 stale annotations**; `npm run artifacts:check` reports **clean (0 drifted files)**.
Each new case was also run against the code without its fix and fails there. `ampWorkspace.db.test`
holds the new AMP board assertion but needs an isolated `amp_*_test` database, which this round did
not provision; it is named in the round summary.

Earlier rounds: the deferred column drop, four defects and the Redis/SLA behaviour of an outage.

- **The column drop is out of this release** (deploy note above). `itilCleanupContract` T232 now
  asserts that no migration on the branch touches the columns and that no code reads or writes
  them; `itilBoardLifecycle` T232 proves on a live database that a payload still carrying them
  saves with the values ignored.
- **A category change no longer refuses because of the stored subcategory.** A patch that names a
  category and no subcategory clears a stored subcategory that no longer fits, under every policy;
  a patch that names both and they do not fit is refused as before. Proved at the rule level,
  through `TicketModel.updateTicket` (the workflow `tickets.update_fields` and inbound-webhook
  path) and through the real REST `TicketService.update` in a new suite.
- **Impact and Urgency can be set from the drawers.** Every host of the ticket screen now writes
  the pair in one statement, so an unassessed ITIL ticket can be assessed from a drawer; a single
  half from an interactive picker is still refused, which is correct.
- **An inbound webhook update falls back like its create.** A webhook update carrying a priority of
  the wrong family or a category of another board saves its title and status with the field
  repaired or dropped, and a refused board-owned field in a workflow action now reads as a
  validation error naming the field instead of an internal error.
- **A board whose stored default priority is of the other family saves again.** The default is
  checked when the write changes it or changes the board's priority kind; the editor badges the
  mismatch, and an ordinary save of an existing board no longer carries the board's kinds, so the
  type switch stays the only path that changes them.
- **While Redis is down**: a failed connect attempt is answered from a short cool-down instead of
  every caller starting its own cycle, a subscriber registered during the outage ends up fully
  registered once Redis returns, and a failed post-commit SLA stage publish no longer skips the
  SLA backend actions — the clock is told and the publish failure still reaches delivery recovery.
- Suites run this round: `itilUpdateWriters` **24/24**, the new `itilRestTicketUpdate` **1/1**
  (reverting only the shared rule fails it), `itilCreateWriters` **24/24**,
  `itilSecondBoardSurfaces` **44/44**, `itilImpactUrgency` and `itilBoardLifecycle` (**94/94** for
  the four together), `TicketDetails.itilAssessmentSave` **5/5** and the whole
  `packages/tickets/src/components/ticket/__tests__` lane **36 files / 235 tests**,
  `BoardsSettings.boardTypeSwitch` **8/8**, `boardService.writable` **10/10**,
  `ticketInboundActions` **6/6**, the new `shared.boardFieldRefusal` **2/2**, the whole
  `packages/event-bus` lane **17 files / 44 tests** (including the new `connectionCooldown` suite),
  `server/src/test/unit/sla` **119/119**, the ITIL contract suites (`itilCreateWritersContract`,
  `itilUpdateWritersContract`, `itilImpactUrgencyContract`, `itilInboundDefaultsPriority`,
  `itilBoardFieldRulesGuard`, `itilSlaContract`, `itilCleanupContract`) and
  `guard:ticket-board-field-rules`. `npm run lint:migrations` **0 violations**, the i18n checks
  (missing keys, glossary audit for 8 locales, template parity for 8 locales) pass, and `shared`
  and `packages/tickets` typecheck clean.
- Browser coverage, plainly: the REST-created ticket's SLA clocks were proven in an implementation
  round on an isolated event bus, not by a browser check.

Earlier round: a REST board refusal keeps its own status.

- **A board refusal is no longer a 500.** `updateBoardCore` reported a board the tenant does not
  have, and the two co-managed deactivation refusals, as plain `Error`s, and the REST board service
  recognised only its own refusal type — so `PUT /api/v1/boards/{id}` answered 500 "An unexpected
  error occurred" where the route's contract promises 404, and hid the co-managed reason the
  settings screen shows. The lifecycle now reports every one of them as a coded refusal and the
  REST service maps a not-found to 404 and the rest, including a payload its writable projection
  rejects, to 400. No message text changed.
- Suites: `boardService.writable` **9/9** (the two refusal kinds through create and update, and a
  fault that stays a fault), `itilReviewBoardLifecycle` **6/6** (the real `updateBoardCore` and
  `summariseBoardTypeSwitch` against an unknown id and another tenant's board), the five
  `board-actions` suites **49/49** (the real update core with a live co-managed count),
  `boardService.itilDelete`, `itilBoardLifecycleContract`, `itilBoardTypeSwitchContract`,
  `itilBoardFieldRulesGuard` and `itilCleanupContract` — 75 server tests and 49 package tests, all
  green. `guard:ticket-board-field-rules` OK. Typechecks clean: `shared`, `packages/tickets`,
  `server`.
- On the running slot, with a short-lived API key that was removed afterwards:
  `PUT /api/v1/boards/<unknown id>` → **404** `{"code":"NOT_FOUND","message":"Board not found"}`,
  and a mixed-kind update of a custom board → **400** `VALIDATION_ERROR` with the rule's own
  message. The board was unchanged afterwards, so the refusal still precedes the write.

Earlier round: the card's new test fixtures put where the workspace's layering allows.

- **Two graph gates from main were red and are green again.** `circular-deps` reported 6 new
  cycles against its 3-cycle baseline, and `tools/nx-tests/nxWorkspace.test.ts` (run on pull
  requests) failed "plans dependency builds without prematurely building the server". Both came
  from four test-only imports: five tests imported the SQLite fixture out of the `server` app, two
  imported a locale pack as a module, one event-bus test imported the shared publisher, and one
  `server` test imported the EE worker's SLA workflow, which put the separately deployed worker
  into `nx build-deps server`. The fixture now lives in `shared/test-utils/`, the locale pack is
  read with `readFileSync` the way other packages' locale tests read it, the transport test sits
  beside the publisher in `shared/services/tickets/`, and the enterprise-only SLA recovery test
  sits in `ee/server/src/__tests__/unit/sla/`. The known-cycles baseline is unchanged, and every
  moved suite keeps a pull-request lane.
- After the moves: `check-circular-deps` reports **3 cycles, 3 known, none new**;
  `guard-keyboard-shortcuts-boundary` OK; `nxWorkspace.test.ts` **9/9**;
  `guard:ticket-board-field-rules` OK.
- The moved and touched suites, at their previous counts: the SLA recovery test **10/10** in
  `ee/server`, the transport test **3/3** under both the `shared` and the server lane configs, the
  three `tickets` suites **44/44**, 18 server ITIL suites **140/140**, `shared` **5/5**, and the
  `documents`, `inventory` and `co-managed` suites **3/3** each.
- Typechecks clean: `shared`, `packages/tickets`, `packages/co-managed`, `packages/documents`,
  `packages/inventory`, `packages/event-bus`, `ee/server` and `server`.

Round before that (second merge of current main, and the SLA clocks proven on a bus of this
slot's own):

- **Current `origin/main` merged** (merge, not rebase; 26 commits). Both conflicts were
  modify/delete and took main's deletion: main removed the co-managed portable export/restore
  surface and replaced it with AMP, so the card's two edits there (carry the standard-category
  link; drop the two board display columns) had nothing left to apply to. The two feature/test
  entries that only described that surface are removed from the plan lists, and the PRD says so.
- **Main's replacement surface audited against this card.** The AMP package dictionary and its
  dictionary→column mapping carry no ITIL column at all, so a restored board takes the custom
  column defaults and its restored categories and priorities are plain custom rows: a restore
  cannot produce an ITIL board, a flagged category or a mixed board. AMP's ticket apply already
  goes through the shared model with the fall-back board-field policy. The cleanup contract now
  pins those two files in the place of the deleted catalogue. The card's new journal table is
  registered in main's tenant table manifest, in the enterprise deletion-order literal and in the
  table metadata, deleted just before the categories it remembers; the golden counts move by one
  in each list, and the ordering engine reports no violation.
- **Migration order**: main's two new migrations share no table with the card's three and nothing
  in the card's depends on them, and `npm run lint:migrations` is clean on the merged tree (0
  violations, 22 annotations honoured, none stale), so the card's migrations were **not renamed**.
- **Artifacts regenerated, not hand-merged**: `npm run artifacts:check` rebuilt the CE/EE OpenAPI
  documents, the MCP and chat registries and the pseudo-locales and reported clean (0 drifted
  files, OpenAPI additive); the drift allow-list needed no new entry.
- **Checks re-run after the merge**: board-field guard OK; `npm run test:i18n` 81/81; the pinned
  permission and read-coverage lists 9/9; the manifest suites 29/29 and 10/10; five typechecks
  clean (`co-managed`, `db`, `tickets`, `temporal-workflows`, `server`). One consequence of
  registering the journal in the manifest had to be settled: the coverage analyzer takes its
  tenant-table set from that manifest, so the unguarded category picker's read of the journal
  became visible; the action never had a permission check and is pinned with that reason beside its
  sibling.
- **Every ITIL suite re-run**: 30 unit suites / 256 tests, and 15 integration suites / 216 tests
  against a slot-local PostgreSQL, the second-ITIL-board surface suite at 44/44 with no
  expected-fail rows.
- **SLA clocks proven on an isolated event bus.** The earlier check's REST ticket had no clocks
  because every checkout on this host shares one event-bus namespace and consumer group, so a
  created-event can be delivered to a server that cannot see the ticket. With a slot-local prefix
  set in the slot's own (git-ignored) environment file and the dev server restarted, a new ITIL
  board created through the server action came out with the ITIL Standard policy, and a ticket
  created through the web action path and a ticket created through `POST /api/v1/tickets` both got
  that policy, a start time and both due times, with the slot's own log handling both events and no
  "ticket not found" redelivery. The board, both tickets and the temporary API key were removed
  afterwards. That is host setup, not a product change: no branch code was changed for it.
- Feature and test accounting is now **147 features and 307 tests** implemented, each with its
  `commitGroup`: the two entries that described the surface main deleted are gone, and no test
  points at a removed feature.
- The Next production build on this host still runs out of its 8 GB heap; every dependency package
  built. No browser tour, no CI monitoring and no broad suite was repeated.

Previous round on mc15 (the fourth category delete now keeps the standard identity):

- **The generic reference-data delete was the one category delete without retention.** The
  `categories` branch of `deleteReferenceDataItem` — the delete behind the onboarding wizard's
  category table — dropped a standard copy without journalling its identity, so a saved cross-board
  selection or a boardless checklist apply rule holding that copy's id silently stopped matching
  the surviving boards' copies. It now calls the same shared rule inside the same transaction as
  the delete. `itilCategoryDeleteIdentity` 7/7 (the two new cases cover this path and its ITIL
  refusal), `onboardingCategoryRules` 13/13, `boardService.itilDelete` 10/10,
  `itilBoardLifecycleContract` 6/6, `searchEventPublishing.contract` 14/14, the board-field guard
  OK and `tsc --noEmit` clean on `packages/reference-data`. Feature and test accounting is
  unchanged at 148 features and 308 tests implemented, each with its `commitGroup`; F148, T308, the
  PRD and the SCRATCHPAD now name all four deletes. No broad suite, browser tour or CI job was
  repeated for this scoped repair.

Round before that on mc15 (two stale test expectations this card left behind; no product code
changed):

- **`boardService.writable`'s delete expectation named two of the three delete options.**
  `confirmLastItilBoard: true` reached `BoardService.delete` after the assertion was written. REST
  confirming the last-ITIL-board prompt itself, without touching the tenant's ITIL priorities, is
  the intended behaviour; the expectation now names all three. `boardService.writable` 6/6 and
  `boardService.itilDelete` 10/10.
- **`recurringTicketTemplates.integration` case #9 asserted the pre-R4 generator.** The case
  belongs to the recurring-templates card and assumed a template's Impact and Urgency always reach
  the generated ticket; its template sits on a board with the tenant's own priorities, where R4
  stores neither. It now generates on an ITIL board, where the pair decides the priority and is
  stored, and from the same assessment on the non-ITIL board, where the pair is empty and the
  template's priority stands. 16/16 in that file, #9 and T081 among them. R4 in the PRD and the
  SCRATCHPAD record the reconciliation.
- Feature and test accounting is unchanged: 148 features and 308 tests implemented, each with its
  `commitGroup`. No broad suite, browser tour or CI job was repeated for that scoped repair.

Earlier round on mc15 (after-merge checks, workflow create echo, single-category delete
identity):

- **Branch is level with `origin/main`** (0 commits behind; the merge of current main was made
  from outside this round). The three card migrations still sort after everything main added, and
  `npm run lint:migrations` reports 0 violations with 22 annotations honoured and none stale.
- **Artifacts regenerated, not hand-merged**: `npm run artifacts:check` rebuilt the CE/EE OpenAPI
  documents, the MCP and chat registries and the pseudo-locales, and reported clean with 0 drifted
  files; the drift allow-list still matches.
- **Checks re-run after the merge**: board-field guard OK; `npm run test:i18n` 81/81; the pinned
  permission and read-coverage lists 9/9.
- **Every ITIL suite re-run**: 27 unit suites / 213 tests, and 15 integration suites / 216 tests
  against a slot-local PostgreSQL — including the second-ITIL-board surface suite at 44/44 with no
  expected-fail rows. The merge broke nothing.
- **Two new behavioural suites for this round's fixes**: the workflow runtime harness now calls the
  registered `tickets.create` handler with a priority of the family the board does not use and
  asserts the action reports the stored priority (6/6 in that file); a new
  `itilCategoryDeleteIdentity` suite (7/7) deletes a standard copy through the settings action,
  through its forced cascade, through REST and through the generic reference-data delete behind the
  onboarding wizard's category table, then checks a saved cross-board selection still matches the
  surviving board's copy through the real option, alias and predicate layer, that a copy on a board
  still using the standard set is refused, and that the shared rule is idempotent and
  tenant-scoped.
- **Slot brought in line before anything was judged on it**: install, package rebuild, CE+EE
  migrations (batch of 5) and a dev-server restart. One piece of slot bookkeeping was needed: the
  slot's migration log still named the card's three migrations by their pre-restamp timestamps, so
  those rows were renamed to the current, byte-identical file names rather than re-run.
- **One ITIL board and one ticket created through the REST API on the slot**: the board came out of
  the single create path with its ITIL Standard SLA policy, an ITIL default priority and its own
  copy of the standard categories, with no MSP page rendered. The ticket's SLA fields stayed null,
  and the cause was isolated to this host rather than the branch: every worktree's dev server joins
  the same event-bus consumer group, and the new ticket's created-event was delivered to another
  checkout's server, which cannot see the ticket and makes the bus redeliver. The slot's own SLA
  subscriber is registered and connected. Nothing was changed for it.
- The Next production build on this host ran out of its 8 GB heap; every dependency package built.
  The production-build proof for the SLA-on-create acceptance is the earlier recorded run plus the
  REST create above. No browser tour, no CI monitoring and no broad suite was repeated.

Previous scoped repair on mc15 (MSP saved standard-category selections):

- **88 tests passed across six focused files**: `TicketingDashboardContainer.savedCategories`
  (9), `ticketListViewAdapter` (9), `ticketViewSettings` (46),
  `optimizedTicketActions.tenantScopedAuth.contract` (11), `boardService.itilDelete` (10)
  and `itilLiveCategoryMembership` (3). No skipped cases.
- The new render suite runs the real `getTicketFormOptions`, grouping, dashboard container,
  `useListViews`, named-view adapter and category SQL. It covers scalar/inclusion/exclusion
  aliases, runtime board deletion followed by named/personal and board/tenant defaults,
  retained custom exact-or-standard matching, unchanged labels, and rejected foreign/dead ids.
  Auth identity, unrelated people loading and network/presentation boundaries are stubbed;
  portable SQL runs in memory. No PostgreSQL/Citus or live app result is claimed.
- The repository board-field guard and whitespace check pass. No schema, shared entry point,
  API artifact or translation changed; no full build, migration, browser tour or CI monitoring
  was repeated. Previously accepted SLA recovery and timing work is untouched.
- **Not passed: main integration remains outstanding.** Read-only checks still show
  `origin/main` at `b2d0021b9e`, with 42 commits absent from HEAD. The recorded parent-worktree
  `ORIG_HEAD.lock: Operation not permitted` is host-owned. Per instruction no metadata write
  was retried; Mission Control must commit this repair and merge main, preserving both sides,
  then perform the dependent regeneration and merged-state/slot verification. Historical
  production and browser evidence below does not verify that pending merged state.

Previous scoped repair on mc15 (category deletion identity, completion retries and callable writes):

- **124 tests passed across eight focused suites**: `boardService.itilDelete.test.ts` (10),
  `slaSubscriber.completionRecovery.test.ts` (4), `slaSubscriber.test.ts` (17),
  `slaService.test.ts` (29), `itilBoardFieldRulesGuard.test.ts` (34),
  `itilLiveCategoryMembership.test.ts` (3), `itilCategoryOwnership.test.ts` (16), and
  `ticketService.standardCategories.test.ts` (11). No skipped cases. The deletion fixture's
  initial non-UUID predicate selection was corrected before its passing run.
- The deletion regression executes the REST service, retained identity loading, the SQL predicate
  shared by views/checklist rules, and workflow category translation before/after deletion.
  SLA recovery executes the real service and audit SQL across commit, transport failure,
  reopening, policy/deadline changes, another close, redelivery and rollback. In-memory SQLite
  executes portable SQL; Postgres locks and live transports are outside these focused tests.
- The repository guard passes with syntax-tree write scanning and callable-root failing fixtures.
  Shared `npx tsup` build passed; `npm run build:shared` was attempted but Nx's parent-checkout
  cache lock was denied. No dependency or API artifact changed.
- Main integration remains pending: `git fetch origin main` succeeded for `d4bbf6a82c`, but
  `git merge --no-edit origin/main` failed creating the parent worktree's `ORIG_HEAD.lock`
  (Operation not permitted). No metadata retry, staging, commit or push followed. Mission Control
  must merge and commit from the host. No merged-state validation is claimed.
- Prior production-build, browser/theme/switch, concurrency and locale evidence below is
  historical. No browser, slot mutation, production build, broad suite or CI monitoring was
  repeated. The unisolated missing-clock observation remains outside this repair.

Previous category Settings refusal verification (not all suites rerun this round):

- Both import branches handle returned permission/action errors before reporting success or
  clearing the dialog. Selected categories, target board and conflict resolutions survive a
  refusal and are reused on retry.
- Web category preflight and deletion return existing translation keys; Categories settings
  translates them before passing them to its deletion dialog. Spanish render tests cover
  standard-row refusals and permission revoked after a successful preflight.
- **65 tests passed across six focused files**: `itilCategorySettingsErrors.test.tsx` (7),
  `itilCategoryOwnership.test.ts` (14), `itilCategoryStrings.contract.test.ts` (3),
  `ticketingConfigStepImportDialogs.test.tsx` (15), `referenceDataImport.test.ts` (19), and
  `CategoriesSettings.contract.test.ts` (7). No skipped cases.
- The board-field guard and translation validator passed (10 locales, 0 errors/warnings).
  Plan accounting covers 146 features and 300 tests, all implemented with commit groups.
- Read-only remote inspection confirms main is still `7ead18eb06`, already included in HEAD.
  Prior merge, production-build, browser and concurrency evidence is retained below; no broad
  suite, browser tour, infrastructure operation or CI monitoring was repeated. The unisolated
  missing-clock observation remains outside this repair.

The single staging attempt was denied on the parent checkout's `index.lock`. Mission Control
will commit the nine completed repair files from the host; no metadata retry or push was made.

Prior concurrent ITIL board creation verification (not rerun this round):

- **57 tests passed across four focused suites**: `itilCategoryBoardRules.integration.test.ts`
  (29), `itilSlaPolicy.integration.test.ts` (9), `itilSlaContract.test.ts` (9), and
  `slaSubscriber.pauseRecovery.test.ts` (10). No skipped cases. Integration tests ran against
  an isolated PostgreSQL 16 container with the merged branch's migrations.
- T085 now calls the real shared board-create path on two concurrent transactions with existing
  priorities. Both the absent-policy and missing-target cases commit two complete boards sharing
  one flagged policy and one target/threshold set; edited targets and existing boards stay intact.
  Temporarily removing the lock makes the absent-policy case fail with PostgreSQL **23505** on
  `sla_policies_tenant_itil_standard_unique`. The lock was restored before the passing run.
- The Temporal recovery timing suite passes unchanged. Review confirms the prior REST standard
  category filters and board-type help ID remain. The unisolated missing-clock observation has
  no speculative product change.
- The board-field guard, plan accounting (146 features, 298 tests) and whitespace checks passed.
  No migration, schema, shared module, locale or UI change required regenerated artifacts or
  new browser/build checks. This run does not establish Citus routing behavior.
- **Main integration is resolved**: host merge `7b9f64c80a` includes `7ead18eb06`, and
  `git rev-list --count HEAD..origin/main` is **0**. Historical main-blocker statements below
  predate that merge and are superseded. No broad suites or CI monitoring were repeated.
- The disposable `repro-pg-mc15` container and database were removed. Git staging was denied
  on the parent checkout’s `index.lock`; Mission Control will commit the completed repair from
  the host. No retry, permission change, push or remote PR edit was attempted.
- Earlier accepted production-build server-action/REST creation, board-switch and light/dark
  editor checks are retained below as historical evidence, not claimed as new runs. No browser
  was driven for this server-only concurrency repair.

Prior category entry-point verification (not rerun in this scoped repair):

- Category entry-point repair: reference-data category import now requires
  `ticket_settings:update`; onboarding manual categories check that permission, the tenant's
  destination board kind and parent ownership in the transaction. Standard-category deletion
  carries a translation key rendered in Spanish by the wizard's real deletion dialog.
  **107 tests passed across 11 focused files**: category import (19), board import authorization
  (4), onboarding category rules (12), onboarding priority order (1), setup access (37),
  onboarding tenant-query contract (1), category ownership (11), wizard/dialog rendering (10),
  category locale keys (3), read coverage (5), and permission coverage (4). The board-field guard
  and whitespace check passed. Existing keys are reused in all ten locales. No schema or
  artifact changed. Browser and production-build evidence below is retained, not rerun.
- Main remains at `7ead18eb06`, with **20 commits absent from HEAD**. The recorded
  `ORIG_HEAD.lock: Operation not permitted` blocker is host-owned. Mission Control must commit
  this category repair and merge main, preserving existing work. No Git metadata operation was
  retried and nothing was pushed. Merged-slot acceptance remains blocked.

Prior verification retained below (not rerun in this category repair):

- D8 response repair: REST list/detail and the ticket-detail server action now derive
  `itil_priority_level` from the tenant-scoped priority. **65 tests passed in nine files**:
  `ticketItilLevel.responses` (21), REST standard-category filters (11), avatar enrichment (3),
  Impact/Urgency contracts (9), ticket-origin actions (4), action authorization narrowing (10),
  REST detail tenant scope (1), REST list tenant authorization (1), and pinned read coverage (5).
  The new SQL tests serialize stale/non-null and null legacy values, custom/missing/foreign
  priorities and redaction, and verify that reads leave the stored assessment unchanged.
  Removing the three projection fixes makes all six selected stale/null P5 cases fail; the fixes
  were restored. The board-field guard and `git diff --check` pass.
- Read-only main verification still reports `7ead18eb06`, **20 commits absent from HEAD**.
  The previously recorded `ORIG_HEAD.lock: Operation not permitted` remains host-owned.
  No Git metadata write or permission operation was retried. The reader repair was subsequently committed; main integration still requires the host. No push was attempted.
- No UI changed; no browser repetition, production build, database migration or slot restart
  was performed for this scoped response fix. Earlier accepted evidence is historical; full-card
  acceptance remains pending main integration. The missing-clock observation remains unisolated.

Previous handoff verification (Temporal recovery, unchanged by the reader repair):

- Reviewed the existing Temporal recovery patch and preserved it. The focused SLA service,
  subscriber, pause and backend checks passed again: **109 tests in seven files**. The actual
  Temporal worker also passed its legacy-history replay (one selected case, 15 excluded).
  REST standard-category filters passed all 11 cases and the board-help render check passed
  its selected case (six unrelated cases excluded): **122 tests in ten files** in this run.
- Main moved after the host merge below. Local `origin/main` and a read-only remote lookup now
  agree at `7ead18eb06`; **20 commits remain outside this branch**. The requested merge failed
  before applying changes: Git could not create the parent checkout's `ORIG_HEAD.lock`
  (`Operation not permitted`). No Git write was retried. Mission Control must commit the
  reviewed patch and merge the new main commits from the host; no push was attempted.
- No UI change or browser repetition. The unisolated missing-clock observation remains
  unresolved. This is focused code verification, not full-card or merged-runtime acceptance.

Earlier verification of this Temporal recovery patch and the host main integration:

- **145 focused tests passed across 11 files**: subscriber (17), recovery through the actual
  worker (10), SLA service (29), backend signals (12), pause service (36), backend integration
  (4), CE lifecycle (1), board-field guard (26), permission coverage (4), read coverage (5), and
  the worker's legacy-history replay (1). The replay command selected one case; 15 unrelated
  worker cases were excluded. No full-suite or hosted-CI result is claimed.
- The recovery test executes the real subscriber, database services, dispatcher, Temporal adapter
  and workflow with in-memory SQL and mocked Temporal primitives/network. It checks both worker
  deadlines, notification and escalation times (including over 100%), delayed pause/resume,
  continue-as-new, already-responded tickets, absent response deadlines and a business-hours
  weekend. Disabling only the worker's recovery input makes the active case fail with a response
  deadline ten minutes later than the persisted deadline; the implementation was restored.
- Host merge `7a051b631e` includes current `origin/main` (`3812dd10f6`), including #4523.
  Read-only remote verification agrees; no main commits remain absent. Both escalation replay
  markers and the accepted REST filters, stage delivery and board-help ID remain intact.
- `npm run generate:artifacts` regenerated OpenAPI, MCP/chat registries and pseudo-locales with
  no diff; artifact drift check passes. Migration order remains after main's newest migrations;
  `npm run lint:migrations` reports zero violations. Guard and pinned coverage checks pass.
- No UI changed, so no browser check was repeated. Historical production-build and browser
  evidence below is reused; it is not fresh verification of the merged runtime. The unisolated
  missing-clock observation is unchanged. Following the latest scoped-repair instruction,
  no install, full rebuild, slot migration/restart, live database test or full i18n/ITIL suite
  was run. Dependencies and the lockfile did not change in the host merge. Runtime acceptance
  remains with the pipeline; this report does not declare the entire card passed.

Earlier scoped repair on mc15 (SLA provenance, deadline recovery and guard CI):

- **152 focused tests passed across 12 files**: subscriber (17), real-service recovery (6), SLA
  service (29), backend signals (12), guard/CI wiring (26), stage transport (3), stage builders
  (5), pause service (36), SLA locks (10), backend integration (4), CE lifecycle (1), and workflow
  lineage guard (3). The worker command selected the lineage group; its other 51 cases were not
  run. The six recovery cases ran in both focused commands and are counted only once.
- Stage entry preserves the creating workflow's run id and full lineage through subscriber
  validation, payload construction and actual publisher serialization. Failed publication still
  rejects after commit; retries retain provenance and the stage idempotency key.
- The actual start/pause/resume services preserve the committed response/resolution deadlines,
  matching due_date, pause totals and audit history across redelivery. Tests cover a ten-minute
  resume extension, then active, paused-again or resolved states, with changed defaults/targets.
  Resolved tickets restart no timer; paused timers still receive start then pause.
- The CI job sets up Node 22 and installs locked dependencies with `npm ci --ignore-scripts`
  before invoking the TypeScript scanner. A structural workflow test checks that prerequisite
  and the existing scanner behavior tests pass. Hosted CI and a fresh dependency installation
  were not run locally; this is not a claim of a hosted CI result.
- Code review completed before deciding no browser check was needed: no screen changed. The
  earlier missing-clock observation remains unisolated. SQLite substitutes for database DML,
  and the Temporal network and Redis are mocked; no live PostgreSQL/Citus or Temporal run is
  claimed. No full suite, production build or UI checks were repeated.
- Main remains **blocked**: read-only remote checks at the start and end returned `2472a1b74b`,
  still 49 commits absent from HEAD `cbd270eaf6`. The recorded `ORIG_HEAD.lock: Operation not
  permitted` requires host integration. Per operator instruction, no Git write or permission
  change was retried. Mission Control must commit this repair, merge main preserving existing
  work, regenerate artifacts and synchronize/verify the slot. The card is **not passed**.

Previous scoped repair on mc15 (committed SLA pause recovery):

- **71 focused tests passed across 5 files**: subscriber (16), publication/redelivery with real
  services and the Temporal adapter (3), pause service (36), backend signals (12), and pause
  reevaluation (4). The board-field guard and `git diff --check` also pass.
- A failed stage publication commits the ticket's pause but dispatches no timer. Redelivery now
  reconstructs that pause alongside the start action, for status, awaiting-client and contributed
  co-managed pauses. The regression executes real start/pause services, the dispatcher and Temporal
  adapter, asserting start then pause on its mocked network client, unchanged ticket timestamps,
  one pause audit entry and the same published event. Disabling replay fails all three cases.
- Ordinary pause synchronization remains a no-op when already paused. A failed creation pause
  rejects the transaction and publishes/dispatches nothing. The existing active, closed and
  no-policy subscriber cases also pass.
- This is connectionless SQL coverage, not PostgreSQL locking or a running Temporal worker.
  Code review traced the pause signal into the workflow's existing pause handler. No UI changed;
  no browser or broad suite was repeated, and the earlier missing-clock observation remains
  unisolated. Prior production/browser evidence is historical.
- Main integration remains blocked: remote/local `origin/main` is `2472a1b74b`, with 49 commits
  absent from HEAD. The prior `ORIG_HEAD.lock: Operation not permitted` is host-owned; no Git
  metadata write or permission change was retried. Mission Control must commit this repair and
  merge main, then perform dependent artifact regeneration and slot synchronization/verification.
  The card is **not passed** until that gate is complete.

Earlier scoped repair (retained category filters, last-ITIL-board deletion and localization):

- **92 focused tests passed across 12 files**: migration/category compatibility (6), REST board
  deletion (8), board editor rendering (7), project selectors (14), portal filtering and structural
  contracts (4), category action/reference regressions (4), lifecycle wiring (6), REST category
  results/counts (11), board mutation guards (28) and co-managed board protection (4).
- The compatibility fixture runs the migration's data phase and compares the real SQL predicate
  with the client matcher for original, live and foreign identities. The authenticated category
  loader excludes foreign-tenant journal entries. Portal inclusion/exclusion and both project
  selectors render retained parent/child selections. Original custom rows are not relinked.
- REST service tests execute the lifecycle: the last unused ITIL board can be deleted without
  removing shared priorities, other tenants are untouched, and dependencies still block. Web
  rendering proves "Delete only" confirms independently of cleanup. The Spanish toast renders
  translated category retention counts and optional priority cleanup details.
- The tickets-package test configuration could not resolve `@alga-psa/auth/localizeActionError`
  for the mutation-guard file; rerunning that same file with the server configuration passed all
  28 tests. No cases were skipped or removed.
- Locale validation and audits pass; glossary/template checks pass **38 tests**. All locale packs
  include the success strings and pseudo-locales are regenerated. The board-field guard and
  current-worktree `git diff --check` pass. Direct shared build
  (`cd shared && ../node_modules/.bin/tsup --silent`) succeeds; the previously denied Nx metadata
  lock was not retried.
- Two existing Postgres deletion assertions now check returned cleanup metadata instead of
  English text; that database suite was not rerun. Connectionless fixtures do not establish
  PostgreSQL/Citus behavior. No API schema or migration changed.

**Not passed: required main integration is outstanding.** Read-only remote verification still
shows `2472a1b74b`, with 49 main-only commits. The recorded `ORIG_HEAD.lock: Operation not permitted`
requires Mission Control to merge from the host, preserving both sides' work, and commit this
repair. No Git metadata write or permission change was retried. Post-merge artifact regeneration,
install/build/migrate/restart and verification remain outstanding. A two-dot diff check against
unmerged main also reports whitespace in untouched `ClientDetailsSettings.tsx`; this round's
worktree diff is clean and the reviewed email-workflow trailing blank line is removed.

Code review checked tenant scope, directional retained-identity matching, all deletion blockers,
and localization through the rendered toast. No browser, live infrastructure, full test suite,
production build, external PR edit or push was performed. Prior REST filtering, strict SLA
transport, mobile freshness, CSV localization and the help-button ID are preserved. The missing
SLA clock observation remains unisolated and has no new product fix. Historical database, build
and browser evidence below is reused, not claimed as fresh or as verification of merged main.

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
